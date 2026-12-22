import { randomUUID } from 'node:crypto';
import {
  DELIVERY_DAY_LABELS, SUPPLIER_DIRECTORY_CATEGORY_LABELS,
  isProvinceCode, isSupplierDirectoryCategory, provinceName,
  type DeliveryDay, type ProvinceCode, type SupplierDirectoryCategory,
  type SupplierSuggestionStatus,
} from '../shared/supplierDirectory.ts';
import { hasPermission, type TenantContext } from '../shared/tenancy.ts';
import type { FieldErrors, Supplier } from '../shared/types.ts';
import { isRecord } from '../shared/validation.ts';
import type {
  SupplierDirectoryEntryRecord, SupplierDirectoryStore,
} from '../supplier-directory/store.ts';
import { fail, ok, type ServiceResult } from './result.ts';

/**
 * Directorio de proveedores (Descubrir).
 *
 * - Solo se listan fichas `verified` (con permiso registrado del
 *   proveedor). La vista pública se construye campo a campo: taxId,
 *   consentimiento y verifiedBy nunca salen por la API.
 * - «Añadir a mis proveedores» COPIA la ficha a los proveedores de la
 *   empresa con `directoryEntryId` de origen: idempotente (segundo toque
 *   devuelve el ya añadido) y sin fusionar en silencio si ya existía un
 *   proveedor manual con el mismo nombre (409).
 * - Destacado: etiqueta visible «Destacado» y primero SOLO dentro de la
 *   categoría filtrada; sin filtro de categoría no salta por encima de
 *   todo el directorio. Fuera de vigencia no destaca. En esta fase el
 *   destacado es manual y gratuito: no se cobra a proveedores.
 * - Permisos: employee (business:read) descubre y ve fichas, pero no
 *   añade ni propone (business:write), igual que crear proveedores hoy.
 * - Entitlement `supplierDirectory`: incluido y disponible en los tres
 *   planes 49/79/99 (decisión de Mario, 22 dic 2026).
 */

export interface SupplierDirectoryPublicView {
  id: string;
  slug: string;
  name: string;
  description: string;
  contactName: string | null;
  phone: string | null;
  email: string | null;
  website: string | null;
  minOrderAmount: string | null;
  minOrderNote: string | null;
  deliveryDays: DeliveryDay[];
  deliveryWindow: string | null;
  categories: SupplierDirectoryCategory[];
  provinces: ProvinceCode[];
  /** Destacado vigente hoy (etiqueta «Destacado» en la UI). */
  featured: boolean;
  /** True solo en fichas ficticias de la demo. */
  isExample: boolean;
  /** La empresa activa ya añadió esta ficha a sus proveedores. */
  alreadyAdded: boolean;
  /** Proveedor propio creado desde esta ficha, si ya estaba añadida. */
  addedSupplierId: string | null;
}

export interface SupplierDirectoryList {
  entries: SupplierDirectoryPublicView[];
  filters: { province: ProvinceCode | null; category: SupplierDirectoryCategory | null; q: string };
}

export interface SupplierSuggestionView {
  id: string;
  name: string;
  category: SupplierDirectoryCategory;
  provinceCode: ProvinceCode;
  contact: string | null;
  notes: string;
  status: SupplierSuggestionStatus;
  createdAt: string;
  updatedAt: string;
}

export interface AddFromDirectoryResult {
  supplier: Supplier;
  /** True si este toque creó la copia; false si ya estaba añadida. */
  created: boolean;
}

export interface DirectorySuppliersStore {
  listSuppliers(): Promise<Supplier[]>;
  findSupplierByName(name: string): Promise<Supplier | null>;
  createSupplier(supplier: Supplier): Promise<void>;
  transaction?<T>(fn: () => Promise<T>): Promise<T>;
}

const Q_MAX = 80;
const SUGGESTION_NAME_MAX = 160;
const SUGGESTION_CONTACT_MAX = 200;
const SUGGESTION_NOTES_MAX = 500;

/** Minúsculas sin acentos, para buscar «cordoba» y encontrar «Córdoba». */
const fold = (s: string): string =>
  s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

export class SupplierDirectoryService {
  private readonly store: SupplierDirectoryStore;
  private readonly suppliers: DirectorySuppliersStore;
  private readonly now: () => Date;
  private readonly newId: () => string;
  private readonly timeZone: string;

  constructor(deps: {
    store: SupplierDirectoryStore;
    suppliers: DirectorySuppliersStore;
    now?: () => Date;
    newId?: () => string;
    timeZone?: string;
  }) {
    this.store = deps.store;
    this.suppliers = deps.suppliers;
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? randomUUID;
    this.timeZone = deps.timeZone ?? 'Europe/Madrid';
  }

  /** Hoy (YYYY-MM-DD) en la zona horaria del negocio: manda en el destacado. */
  today(): string {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: this.timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(this.now());
  }

  private isFeatured(r: SupplierDirectoryEntryRecord, today: string): boolean {
    return r.featuredFrom !== null && r.featuredUntil !== null
      && r.featuredFrom <= today && today <= r.featuredUntil;
  }

  /** Vista pública recortada: campo a campo, sin datos internos jamás. */
  private view(
    r: SupplierDirectoryEntryRecord, today: string, added: Map<string, Supplier>,
  ): SupplierDirectoryPublicView {
    const mine = added.get(r.id);
    return {
      id: r.id,
      slug: r.slug,
      name: r.name,
      description: r.description,
      contactName: r.contactName,
      phone: r.phone,
      email: r.email,
      website: r.website,
      minOrderAmount: r.minOrderAmount,
      minOrderNote: r.minOrderNote,
      deliveryDays: [...r.deliveryDays],
      deliveryWindow: r.deliveryWindow,
      categories: [...r.categories],
      provinces: [...r.provinces],
      featured: this.isFeatured(r, today),
      isExample: r.isExample,
      alreadyAdded: mine !== undefined,
      addedSupplierId: mine?.id ?? null,
    };
  }

  private async addedByEntry(): Promise<Map<string, Supplier>> {
    const mine = await this.suppliers.listSuppliers();
    return new Map(
      mine.filter((s) => s.directoryEntryId).map((s) => [s.directoryEntryId as string, s]),
    );
  }

  async list(
    ctx: TenantContext,
    params: { province?: string; category?: string; q?: string } = {},
  ): Promise<ServiceResult<SupplierDirectoryList>> {
    if (!hasPermission(ctx.role, 'business:read')) {
      return fail(403, 'Tu rol no permite consultar el directorio de proveedores');
    }
    const errors: FieldErrors = {};
    let province: ProvinceCode | null = null;
    if (params.province !== undefined && params.province !== '') {
      if (isProvinceCode(params.province)) province = params.province;
      else errors.province = 'La provincia no es válida';
    }
    let category: SupplierDirectoryCategory | null = null;
    if (params.category !== undefined && params.category !== '') {
      if (isSupplierDirectoryCategory(params.category)) category = params.category;
      else errors.category = 'La categoría no es válida';
    }
    const q = (params.q ?? '').trim();
    if (q.length > Q_MAX) errors.q = `La búsqueda no puede pasar de ${Q_MAX} caracteres`;
    if (Object.keys(errors).length > 0) return fail(400, 'Revisa los filtros', { errors });

    const today = this.today();
    const [all, added] = await Promise.all([
      this.store.listVerifiedDirectoryEntries(),
      this.addedByEntry(),
    ]);
    const needle = fold(q);
    const entries = all
      // Defensa en profundidad: aunque un store devolviera otra cosa, solo
      // fichas verificadas con permiso registrado salen de aquí.
      .filter((r) => r.status === 'verified' && r.consentAt !== null)
      .filter((r) => !province || r.provinces.includes(province))
      .filter((r) => !category || r.categories.includes(category))
      .filter((r) => !needle || fold([
        r.name, r.description, r.contactName ?? '',
        ...r.categories.map((c) => SUPPLIER_DIRECTORY_CATEGORY_LABELS[c]),
        ...r.provinces.map((p) => provinceName(p)),
      ].join(' ')).includes(needle))
      .map((r) => this.view(r, today, added))
      .sort((a, b) => {
        // Destacado vigente primero SOLO dentro de la categoría filtrada;
        // sin categoría manda el orden alfabético para todo el directorio.
        if (category && a.featured !== b.featured) return a.featured ? -1 : 1;
        return a.name.localeCompare(b.name, 'es') || a.id.localeCompare(b.id);
      });
    return ok({ entries, filters: { province, category, q } });
  }

  async detail(ctx: TenantContext, id: string): Promise<ServiceResult<SupplierDirectoryPublicView>> {
    if (!hasPermission(ctx.role, 'business:read')) {
      return fail(403, 'Tu rol no permite consultar el directorio de proveedores');
    }
    const entry = await this.store.getVerifiedDirectoryEntry(id);
    if (!entry || entry.status !== 'verified' || entry.consentAt === null) {
      return fail(404, 'La ficha no existe o no está publicada');
    }
    return ok(this.view(entry, this.today(), await this.addedByEntry()));
  }

  /**
   * Copia la ficha a los proveedores de la empresa. Idempotente por
   * directoryEntryId; choque con un proveedor manual del mismo nombre
   * devuelve 409 sin duplicar ni fusionar datos en silencio.
   */
  async add(ctx: TenantContext, id: string): Promise<ServiceResult<AddFromDirectoryResult>> {
    if (!hasPermission(ctx.role, 'business:write')) {
      return fail(403, 'Tu rol es de solo lectura: no puedes añadir proveedores. Pídeselo a un gestor, administrador o al propietario.');
    }
    const entry = await this.store.getVerifiedDirectoryEntry(id);
    if (!entry || entry.status !== 'verified' || entry.consentAt === null) {
      return fail(404, 'La ficha no existe o no está publicada');
    }
    const run = async (): Promise<ServiceResult<AddFromDirectoryResult>> => {
      const added = await this.addedByEntry();
      const existing = added.get(entry.id);
      if (existing) return ok({ supplier: existing, created: false });
      const clash = await this.suppliers.findSupplierByName(entry.name);
      if (clash) {
        return fail(409,
          `Ya tienes un proveedor llamado «${clash.name}» en Mis proveedores, así que no se ha duplicado ni fusionado nada. Si es el mismo, ya lo tienes; si es otro, renombra el tuyo y vuelve a intentarlo.`,
          { code: 'supplier_name_conflict', errors: { name: 'Ya existe un proveedor con ese nombre' } });
      }
      const stamp = this.now().toISOString();
      const notes = [
        'Añadido desde Descubrir el ' + this.today() + '.',
        entry.categories.length
          ? 'Categorías: ' + entry.categories.map((c) => SUPPLIER_DIRECTORY_CATEGORY_LABELS[c]).join(', ') + '.'
          : '',
        entry.provinces.length
          ? 'Reparte en: ' + entry.provinces.map((p) => provinceName(p)).join(', ') + '.'
          : '',
        entry.minOrderAmount ? `Pedido mínimo: ${entry.minOrderAmount} €.` : '',
        entry.minOrderNote ? `Pedido mínimo: ${entry.minOrderNote}.` : '',
        entry.deliveryDays.length
          ? 'Días de entrega: ' + entry.deliveryDays.map((d) => DELIVERY_DAY_LABELS[d]).join(', ') + '.'
          : '',
        entry.deliveryWindow ? `Horario de reparto: ${entry.deliveryWindow}.` : '',
        entry.website ? `Web: ${entry.website}` : '',
      ].filter(Boolean).join(' ');
      const supplier: Supplier = {
        id: this.newId(),
        name: entry.name,
        // El CIF/NIF del directorio es interno de verificación: no se copia.
        taxId: null,
        contactName: entry.contactName,
        phone: entry.phone,
        email: entry.email,
        address: null,
        notes: notes.slice(0, 1000),
        active: true,
        directoryEntryId: entry.id,
        createdAt: stamp,
        updatedAt: stamp,
      };
      try {
        await this.suppliers.createSupplier(supplier);
      } catch (err) {
        // Carrera con otro toque simultáneo: el índice único por empresa
        // (tenant_id, directory_entry_id) o el de nombre han ganado.
        const again = (await this.addedByEntry()).get(entry.id);
        if (again) return ok({ supplier: again, created: false });
        if (err instanceof Error && /UNIQUE/i.test(err.message)) {
          return fail(409, 'Ya tienes un proveedor con ese nombre en Mis proveedores; no se ha duplicado nada.',
            { code: 'supplier_name_conflict' });
        }
        throw err;
      }
      return ok({ supplier, created: true });
    };
    return this.suppliers.transaction ? this.suppliers.transaction(run) : run();
  }

  async createSuggestion(
    ctx: TenantContext, raw: unknown,
  ): Promise<ServiceResult<SupplierSuggestionView>> {
    if (!hasPermission(ctx.role, 'business:write')) {
      return fail(403, 'Tu rol es de solo lectura: no puedes proponer proveedores. Pídeselo a un gestor, administrador o al propietario.');
    }
    if (!isRecord(raw)) return fail(400, 'Datos no válidos');
    const errors: FieldErrors = {};
    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    if (!name) errors.name = 'Escribe el nombre del proveedor';
    else if (name.length > SUGGESTION_NAME_MAX) {
      errors.name = `El nombre no puede pasar de ${SUGGESTION_NAME_MAX} caracteres`;
    }
    const category = isSupplierDirectoryCategory(raw.category) ? raw.category : null;
    if (!category) errors.category = 'Elige una categoría';
    const provinceCode = isProvinceCode(raw.provinceCode) ? raw.provinceCode : null;
    if (!provinceCode) errors.provinceCode = 'Elige la provincia de reparto';
    let contact: string | null = null;
    if (raw.contact !== undefined && raw.contact !== null && raw.contact !== '') {
      if (typeof raw.contact === 'string' && raw.contact.trim().length <= SUGGESTION_CONTACT_MAX) {
        contact = raw.contact.trim();
      } else {
        errors.contact = `El contacto no puede pasar de ${SUGGESTION_CONTACT_MAX} caracteres`;
      }
    }
    const notes = typeof raw.notes === 'string' ? raw.notes.trim() : '';
    if (notes.length > SUGGESTION_NOTES_MAX) {
      errors.notes = `Las notas no pueden pasar de ${SUGGESTION_NOTES_MAX} caracteres`;
    }
    if (Object.keys(errors).length > 0 || !category || !provinceCode) {
      return fail(400, 'Revisa los campos marcados', { errors });
    }
    const stamp = this.now().toISOString();
    const record = {
      id: this.newId(), tenantId: ctx.tenantId, name, category, provinceCode,
      contact, notes, status: 'pending' as const, createdBy: ctx.userId,
      createdAt: stamp, updatedAt: stamp,
    };
    await this.store.createDirectorySuggestion(record);
    const { tenantId: _t, createdBy: _c, ...view } = record;
    return ok(view);
  }

  async listSuggestions(ctx: TenantContext): Promise<ServiceResult<{ suggestions: SupplierSuggestionView[] }>> {
    if (!hasPermission(ctx.role, 'business:read')) {
      return fail(403, 'Tu rol no permite consultar las propuestas');
    }
    const rows = await this.store.listDirectorySuggestions();
    return ok({
      suggestions: rows.map((r) => ({
        id: r.id, name: r.name, category: r.category, provinceCode: r.provinceCode,
        contact: r.contact, notes: r.notes, status: r.status,
        createdAt: r.createdAt, updatedAt: r.updatedAt,
      })),
    });
  }
}
