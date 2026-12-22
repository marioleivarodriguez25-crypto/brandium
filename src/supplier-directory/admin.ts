import { randomUUID } from 'node:crypto';
import {
  isDeliveryDay, isProvinceCode, isSupplierDirectoryCategory,
  SUPPLIER_SUGGESTION_STATUSES,
  type DeliveryDay, type ProvinceCode, type SupplierDirectoryCategory,
  type SupplierSuggestionStatus,
} from '../shared/supplierDirectory.ts';
import { Decimal } from '../shared/engine/decimal.ts';
import { isValidDate } from '../shared/validationPurchasing.ts';
import type {
  SupplierDirectoryAdminStore, SupplierDirectoryEntryRecord,
} from './store.ts';

/**
 * Administración interna del directorio (única escritura global).
 *
 * Flujo de alta real: contacto con el proveedor → confirma datos y da
 * permiso → ficha `pending` con consentAt/consentNote → verificación →
 * `verified`. Sin permiso registrado no se publica, aunque los datos sean
 * públicos en otro sitio. Nada de copiar listados de terceros y ningún
 * contacto con proveedores lo hace este código: solo registra lo que una
 * persona ya confirmó fuera.
 *
 * El destacado se activa a mano con vigencia; en esta fase no se cobra.
 * `isExample` siempre false aquí: las fichas ficticias solo existen en la
 * demo en memoria y la BD de producción las rechaza.
 */

export class DirectoryAdminError extends Error {}

const fail: (msg: string) => never = (msg) => { throw new DirectoryAdminError(msg); };

const text = (v: unknown, label: string, max: number, required = false): string | null => {
  if (v === undefined || v === null || v === '') {
    if (required) fail(`${label} es obligatorio`);
    return null;
  }
  if (typeof v !== 'string') fail(`${label} no es válido`);
  const t = (v as string).trim();
  if (required && !t) fail(`${label} es obligatorio`);
  if (t.length > max) fail(`${label} no puede pasar de ${max} caracteres`);
  return t || null;
};

export const slugify = (name: string): string =>
  name.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'proveedor';

function parseCategories(raw: unknown): SupplierDirectoryCategory[] {
  if (!Array.isArray(raw) || raw.length === 0) fail('Indica al menos una categoría');
  const out: SupplierDirectoryCategory[] = [];
  for (const c of raw as unknown[]) {
    if (!isSupplierDirectoryCategory(c)) fail(`Categoría no válida: ${String(c)}`);
    if (!out.includes(c)) out.push(c);
  }
  return out;
}

function parseProvinces(raw: unknown): ProvinceCode[] {
  if (!Array.isArray(raw) || raw.length === 0) fail('Indica al menos una provincia de reparto');
  const out: ProvinceCode[] = [];
  for (const p of raw as unknown[]) {
    if (!isProvinceCode(p)) fail(`Provincia no válida (código INE 01-52): ${String(p)}`);
    if (!out.includes(p)) out.push(p);
  }
  return out;
}

function parseDeliveryDays(raw: unknown): DeliveryDay[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) fail('Los días de entrega no son válidos');
  const out: DeliveryDay[] = [];
  for (const d of raw as unknown[]) {
    if (!isDeliveryDay(d)) fail(`Día de entrega no válido: ${String(d)} (usa mon,tue,wed,thu,fri,sat,sun)`);
    if (!out.includes(d)) out.push(d);
  }
  return out;
}

function parseMinOrderAmount(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const d = Decimal.tryParse(raw as string);
  if (!d || d.lt(0)) fail('El pedido mínimo debe ser un importe mayor o igual que 0');
  return d.round(2).toString();
}

export interface DirectoryEntryInput {
  name: string;
  slug?: string;
  description?: string;
  contactName?: string | null;
  phone?: string | null;
  email?: string | null;
  website?: string | null;
  taxId?: string | null;
  minOrderAmount?: string | null;
  minOrderNote?: string | null;
  deliveryDays?: DeliveryDay[];
  deliveryWindow?: string | null;
  categories: SupplierDirectoryCategory[];
  provinces: ProvinceCode[];
}

export class SupplierDirectoryAdmin {
  private readonly store: SupplierDirectoryAdminStore;
  private readonly now: () => Date;
  private readonly newId: () => string;

  constructor(deps: { store: SupplierDirectoryAdminStore; now?: () => Date; newId?: () => string }) {
    this.store = deps.store;
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? randomUUID;
  }

  list(): Promise<SupplierDirectoryEntryRecord[]> {
    return this.store.listDirectoryEntriesAdmin();
  }

  private async mustGet(id: string): Promise<SupplierDirectoryEntryRecord> {
    const entry = await this.store.getDirectoryEntryAdmin(id);
    if (!entry) fail(`No existe la ficha ${id}`);
    return entry as SupplierDirectoryEntryRecord;
  }

  /** Alta siempre en `pending`: publicar exige verificar con permiso. */
  async create(input: DirectoryEntryInput): Promise<SupplierDirectoryEntryRecord> {
    const name = text(input.name, 'El nombre', 160, true) as string;
    const slug = input.slug ? slugify(input.slug) : slugify(name);
    const email = text(input.email, 'El correo', 160);
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail('El correo no es válido');
    const website = text(input.website, 'La web', 240);
    if (website && !/^https?:\/\/[^\s]+$/i.test(website)) fail('La web debe empezar por http:// o https://');
    const stamp = this.now().toISOString();
    const record: SupplierDirectoryEntryRecord = {
      id: this.newId(),
      slug,
      name,
      description: text(input.description, 'La descripción', 1000) ?? '',
      contactName: text(input.contactName, 'La persona de contacto', 160),
      phone: text(input.phone, 'El teléfono', 40),
      email,
      website,
      taxId: text(input.taxId, 'El CIF/NIF interno', 40),
      minOrderAmount: parseMinOrderAmount(input.minOrderAmount),
      minOrderNote: text(input.minOrderNote, 'La nota de pedido mínimo', 160),
      deliveryDays: parseDeliveryDays(input.deliveryDays),
      deliveryWindow: text(input.deliveryWindow, 'El horario de reparto', 160),
      categories: parseCategories(input.categories),
      provinces: parseProvinces(input.provinces),
      status: 'pending',
      consentAt: null,
      consentNote: null,
      verifiedAt: null,
      verifiedBy: null,
      featuredFrom: null,
      featuredUntil: null,
      isExample: false,
      createdAt: stamp,
      updatedAt: stamp,
    };
    await this.store.createDirectoryEntryAdmin(record);
    return record;
  }

  /**
   * Publica la ficha. Exige permiso registrado (cuándo y cómo lo dio el
   * proveedor): sin consentimiento no hay `verified`, ni por CLI ni por BD
   * (CHECK en la migración 0018 / SQLite v19).
   */
  async verify(
    id: string,
    opts: { consentAt: string; consentNote: string; verifiedBy?: string | null },
  ): Promise<SupplierDirectoryEntryRecord> {
    const entry = await this.mustGet(id);
    const consentAtRaw = text(opts.consentAt, 'La fecha de permiso (--consent-at)', 40, true) as string;
    const consentDate = new Date(consentAtRaw);
    if (Number.isNaN(consentDate.getTime())) fail('La fecha de permiso no es válida (usa ISO 8601)');
    const consentNote = text(opts.consentNote, 'Cómo dio el permiso (--consent-note)', 500, true) as string;
    const stamp = this.now().toISOString();
    const next: SupplierDirectoryEntryRecord = {
      ...entry,
      status: 'verified',
      consentAt: consentDate.toISOString(),
      consentNote,
      verifiedAt: stamp,
      verifiedBy: opts.verifiedBy ?? entry.verifiedBy,
      updatedAt: stamp,
    };
    if (!(await this.store.updateDirectoryEntryAdmin(next))) fail(`No existe la ficha ${id}`);
    return next;
  }

  /** Destacado manual con vigencia (gratuito en esta fase; sin cobro). */
  async feature(id: string, from: string, until: string): Promise<SupplierDirectoryEntryRecord> {
    const entry = await this.mustGet(id);
    if (!isValidDate(from) || !isValidDate(until)) fail('Las fechas de destacado deben ser YYYY-MM-DD');
    if (until < from) fail('El fin del destacado no puede ser anterior al inicio');
    const next = { ...entry, featuredFrom: from, featuredUntil: until, updatedAt: this.now().toISOString() };
    if (!(await this.store.updateDirectoryEntryAdmin(next))) fail(`No existe la ficha ${id}`);
    return next;
  }

  async unfeature(id: string): Promise<SupplierDirectoryEntryRecord> {
    const entry = await this.mustGet(id);
    const next = { ...entry, featuredFrom: null, featuredUntil: null, updatedAt: this.now().toISOString() };
    if (!(await this.store.updateDirectoryEntryAdmin(next))) fail(`No existe la ficha ${id}`);
    return next;
  }

  /** Oculta temporalmente (datos en revisión, permiso en estudio). */
  async suspend(id: string): Promise<SupplierDirectoryEntryRecord> {
    const entry = await this.mustGet(id);
    const next = { ...entry, status: 'suspended' as const, updatedAt: this.now().toISOString() };
    if (!(await this.store.updateDirectoryEntryAdmin(next))) fail(`No existe la ficha ${id}`);
    return next;
  }

  /**
   * Retirada definitiva (cierre, permiso revocado). Deja de listarse; las
   * copias ya añadidas por locales no se tocan.
   */
  async retire(id: string): Promise<SupplierDirectoryEntryRecord> {
    const entry = await this.mustGet(id);
    const next = { ...entry, status: 'retired' as const, updatedAt: this.now().toISOString() };
    if (!(await this.store.updateDirectoryEntryAdmin(next))) fail(`No existe la ficha ${id}`);
    return next;
  }

  listSuggestions() {
    return this.store.listDirectorySuggestionsAdmin();
  }

  async setSuggestionStatus(id: string, status: string): Promise<void> {
    if (!(SUPPLIER_SUGGESTION_STATUSES as readonly string[]).includes(status)) {
      fail(`Estado de propuesta no válido: ${status} (usa ${SUPPLIER_SUGGESTION_STATUSES.join(', ')})`);
    }
    const done = await this.store.updateDirectorySuggestionStatusAdmin(
      id, status as SupplierSuggestionStatus, this.now().toISOString());
    if (!done) fail(`No existe la propuesta ${id}`);
  }
}
