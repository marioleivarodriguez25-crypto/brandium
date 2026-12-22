import type {
  DeliveryDay, ProvinceCode, SupplierDirectoryCategory, SupplierDirectoryStatus,
  SupplierSuggestionStatus,
} from '../shared/supplierDirectory.ts';

/**
 * Persistencia del directorio de proveedores (Descubrir).
 *
 * Es el primer dato GLOBAL de Brandium: una ficha es la misma para todas
 * las empresas y no lleva tenant_id. Reglas que no se pueden debilitar:
 *
 *  - La app (rol brandium_app en PostgreSQL) solo LEE fichas `verified`:
 *    RLS + FORCE con política de solo lectura y sin INSERT/UPDATE/DELETE.
 *    Por eso `SupplierDirectoryStore` no tiene ningún método de escritura
 *    global: la única escritura es la administración interna
 *    (`SupplierDirectoryAdminStore`, CLI con rol separado, ver
 *    docs/SUPPLIER_DIRECTORY.md), nunca una API pública.
 *  - Los campos internos (taxId, consentAt/consentNote, verifiedBy) viven
 *    en el registro pero jamás salen por la API: el servicio devuelve una
 *    vista pública recortada construida campo a campo.
 *  - Las propuestas sí son por empresa (tenant_id + RLS + FORCE).
 *  - `isExample` solo es true en las fichas ficticias de la demo en
 *    memoria; PostgreSQL y SQLite lo rechazan con CHECK (producción sin
 *    fichas inventadas).
 *
 * Implementaciones: PostgreSQL (migración 0018), SQLite (v19) y memoria
 * (demo, con fichas de ejemplo marcadas).
 */

/** Ficha completa del directorio (incluye campos internos: no exponer tal cual). */
export interface SupplierDirectoryEntryRecord {
  id: string;
  slug: string;
  name: string;
  description: string;
  contactName: string | null;
  phone: string | null;
  email: string | null;
  website: string | null;
  /** CIF/NIF de verificación interna. NUNCA se publica ni se copia al añadir. */
  taxId: string | null;
  /** Pedido mínimo como decimal exacto en texto, o null. Nunca float. */
  minOrderAmount: string | null;
  /** Alternativa textual al mínimo («sin mínimo», «1 caja»). */
  minOrderNote: string | null;
  deliveryDays: DeliveryDay[];
  deliveryWindow: string | null;
  categories: SupplierDirectoryCategory[];
  /** Provincias de REPARTO (códigos INE), no la sede. */
  provinces: ProvinceCode[];
  status: SupplierDirectoryStatus;
  /** Cuándo dio permiso para publicar la ficha. Obligatorio para `verified`. */
  consentAt: string | null;
  /** Cómo se obtuvo el permiso (interno, no se publica). */
  consentNote: string | null;
  verifiedAt: string | null;
  /** Usuario que verificó (interno, no se publica). */
  verifiedBy: string | null;
  /** Vigencia del destacado (YYYY-MM-DD); fuera de vigencia no destaca. */
  featuredFrom: string | null;
  featuredUntil: string | null;
  isExample: boolean;
  createdAt: string;
  updatedAt: string;
}

/** Propuesta de un proveedor que falta, hecha por una empresa. */
export interface SupplierDirectorySuggestionRecord {
  id: string;
  tenantId: string;
  name: string;
  category: SupplierDirectoryCategory;
  provinceCode: ProvinceCode;
  /** Contacto si la empresa lo conoce (teléfono/correo/web en texto libre acotado). */
  contact: string | null;
  notes: string;
  status: SupplierSuggestionStatus;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Lo que la aplicación puede hacer con el directorio: leer fichas
 * verificadas y gestionar las propuestas de la empresa activa. Sin
 * escritura global a propósito.
 */
export interface SupplierDirectoryStore {
  /** Solo fichas `verified` (la RLS de PostgreSQL lo impone también en BD). */
  listVerifiedDirectoryEntries(): Promise<SupplierDirectoryEntryRecord[]>;
  /** Ficha verificada por id; null si no existe o no está verificada. */
  getVerifiedDirectoryEntry(id: string): Promise<SupplierDirectoryEntryRecord | null>;
  createDirectorySuggestion(r: SupplierDirectorySuggestionRecord): Promise<void>;
  /** Propuestas de la empresa activa, recientes primero. */
  listDirectorySuggestions(): Promise<SupplierDirectorySuggestionRecord[]>;
}

/**
 * Administración interna del directorio: la ÚNICA vía de escritura global.
 * En PostgreSQL exige un login que herede de `brandium_directory_admin`
 * (la app conecta como brandium_app y la BD le rechaza estas operaciones);
 * en SQLite, acceso al fichero. Solo la usa el CLI interno
 * (src/cli/supplierDirectory.ts), nunca el servidor HTTP.
 */
export interface SupplierDirectoryAdminStore {
  listDirectoryEntriesAdmin(): Promise<SupplierDirectoryEntryRecord[]>;
  getDirectoryEntryAdmin(id: string): Promise<SupplierDirectoryEntryRecord | null>;
  createDirectoryEntryAdmin(r: SupplierDirectoryEntryRecord): Promise<void>;
  /** Reemplaza la ficha entera (incluidas categorías y provincias). */
  updateDirectoryEntryAdmin(r: SupplierDirectoryEntryRecord): Promise<boolean>;
  /** Todas las propuestas (revisión interna), recientes primero. */
  listDirectorySuggestionsAdmin(): Promise<SupplierDirectorySuggestionRecord[]>;
  updateDirectorySuggestionStatusAdmin(
    id: string, status: SupplierSuggestionStatus, updatedAt: string,
  ): Promise<boolean>;
}
