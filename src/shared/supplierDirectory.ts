/**
 * Directorio de proveedores (Descubrir): listas cerradas compartidas entre
 * servidor y navegador (web/shared se regenera con `npm run build`).
 *
 * Categorías y provincias son listas cerradas en código, no texto libre,
 * para que el filtro sea fiable. La provincia que manda en la búsqueda es
 * la de REPARTO de la ficha, no la sede del proveedor.
 */

export const SUPPLIER_DIRECTORY_CATEGORIES = [
  'carne', 'pescado', 'fruta_verdura', 'bebidas', 'congelados', 'limpieza',
] as const;
export type SupplierDirectoryCategory = (typeof SUPPLIER_DIRECTORY_CATEGORIES)[number];

export const SUPPLIER_DIRECTORY_CATEGORY_LABELS: Record<SupplierDirectoryCategory, string> = {
  carne: 'Carne',
  pescado: 'Pescado',
  fruta_verdura: 'Fruta y verdura',
  bebidas: 'Bebidas',
  congelados: 'Congelados',
  limpieza: 'Limpieza',
};

export const isSupplierDirectoryCategory = (v: unknown): v is SupplierDirectoryCategory =>
  typeof v === 'string' && (SUPPLIER_DIRECTORY_CATEGORIES as readonly string[]).includes(v);

/**
 * Provincias españolas por código INE (01–52, incluidas Ceuta y Melilla).
 * El código es la clave estable que se guarda en BD; el nombre es solo UI.
 */
export const SPANISH_PROVINCES = [
  { code: '01', name: 'Araba/Álava' },
  { code: '02', name: 'Albacete' },
  { code: '03', name: 'Alicante/Alacant' },
  { code: '04', name: 'Almería' },
  { code: '05', name: 'Ávila' },
  { code: '06', name: 'Badajoz' },
  { code: '07', name: 'Illes Balears' },
  { code: '08', name: 'Barcelona' },
  { code: '09', name: 'Burgos' },
  { code: '10', name: 'Cáceres' },
  { code: '11', name: 'Cádiz' },
  { code: '12', name: 'Castellón/Castelló' },
  { code: '13', name: 'Ciudad Real' },
  { code: '14', name: 'Córdoba' },
  { code: '15', name: 'A Coruña' },
  { code: '16', name: 'Cuenca' },
  { code: '17', name: 'Girona' },
  { code: '18', name: 'Granada' },
  { code: '19', name: 'Guadalajara' },
  { code: '20', name: 'Gipuzkoa' },
  { code: '21', name: 'Huelva' },
  { code: '22', name: 'Huesca' },
  { code: '23', name: 'Jaén' },
  { code: '24', name: 'León' },
  { code: '25', name: 'Lleida' },
  { code: '26', name: 'La Rioja' },
  { code: '27', name: 'Lugo' },
  { code: '28', name: 'Madrid' },
  { code: '29', name: 'Málaga' },
  { code: '30', name: 'Murcia' },
  { code: '31', name: 'Navarra' },
  { code: '32', name: 'Ourense' },
  { code: '33', name: 'Asturias' },
  { code: '34', name: 'Palencia' },
  { code: '35', name: 'Las Palmas' },
  { code: '36', name: 'Pontevedra' },
  { code: '37', name: 'Salamanca' },
  { code: '38', name: 'Santa Cruz de Tenerife' },
  { code: '39', name: 'Cantabria' },
  { code: '40', name: 'Segovia' },
  { code: '41', name: 'Sevilla' },
  { code: '42', name: 'Soria' },
  { code: '43', name: 'Tarragona' },
  { code: '44', name: 'Teruel' },
  { code: '45', name: 'Toledo' },
  { code: '46', name: 'Valencia/València' },
  { code: '47', name: 'Valladolid' },
  { code: '48', name: 'Bizkaia' },
  { code: '49', name: 'Zamora' },
  { code: '50', name: 'Zaragoza' },
  { code: '51', name: 'Ceuta' },
  { code: '52', name: 'Melilla' },
] as const;

export type ProvinceCode = (typeof SPANISH_PROVINCES)[number]['code'];

const PROVINCE_CODES: ReadonlySet<string> = new Set(SPANISH_PROVINCES.map((p) => p.code));
const PROVINCE_NAMES: ReadonlyMap<string, string> = new Map(SPANISH_PROVINCES.map((p) => [p.code, p.name]));

export const isProvinceCode = (v: unknown): v is ProvinceCode =>
  typeof v === 'string' && PROVINCE_CODES.has(v);

export const provinceName = (code: string): string => PROVINCE_NAMES.get(code) ?? code;

/** Días de entrega confirmados por el proveedor (códigos estables; la UI pone la etiqueta). */
export const DELIVERY_DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
export type DeliveryDay = (typeof DELIVERY_DAYS)[number];

export const DELIVERY_DAY_LABELS: Record<DeliveryDay, string> = {
  mon: 'Lunes', tue: 'Martes', wed: 'Miércoles', thu: 'Jueves',
  fri: 'Viernes', sat: 'Sábado', sun: 'Domingo',
};

export const isDeliveryDay = (v: unknown): v is DeliveryDay =>
  typeof v === 'string' && (DELIVERY_DAYS as readonly string[]).includes(v);

/** Estados de una ficha del directorio. Solo `verified` se lista en Descubrir. */
export const SUPPLIER_DIRECTORY_STATUSES = ['pending', 'verified', 'suspended', 'retired'] as const;
export type SupplierDirectoryStatus = (typeof SUPPLIER_DIRECTORY_STATUSES)[number];

/** Estados de una propuesta de proveedor hecha por una empresa. */
export const SUPPLIER_SUGGESTION_STATUSES = ['pending', 'reviewing', 'accepted', 'rejected'] as const;
export type SupplierSuggestionStatus = (typeof SUPPLIER_SUGGESTION_STATUSES)[number];

export const SUPPLIER_SUGGESTION_STATUS_LABELS: Record<SupplierSuggestionStatus, string> = {
  pending: 'Pendiente de revisar',
  reviewing: 'En revisión',
  accepted: 'Aceptada',
  rejected: 'Descartada',
};

/**
 * Bloques visibles de la vista Descubrir: descarta los huecos condicionales
 * (null/undefined/false) antes de pasarlos a `Element.append()`, que a
 * diferencia del helper `h()` convierte un null en el texto «null» visible.
 */
export const visibleDirectoryBlocks = <T>(
  blocks: readonly (T | null | undefined | false)[],
): T[] => blocks.filter((b): b is T => b !== null && b !== undefined && b !== false);

/** Estado «ya añadido» de una ficha tal como lo pinta la tarjeta de Descubrir. */
export interface SupplierDirectoryAddedState {
  id: string;
  alreadyAdded?: boolean;
  addedSupplierId?: string | null;
}

/**
 * Marca una ficha como añadida en la ficha de detalle Y en su copia de la
 * lista: el detalle llega como objeto distinto al de la tarjeta, así que
 * marcar solo el detalle dejaba la tarjeta sin el «Añadido ✓» al repintar.
 */
export function markSupplierDirectoryEntryAdded<T extends SupplierDirectoryAddedState>(
  entries: readonly T[],
  entry: T,
  supplierId?: string | null,
): void {
  for (const target of [entry, ...entries.filter((e) => e.id === entry.id)]) {
    target.alreadyAdded = true;
    if (supplierId) target.addedSupplierId = supplierId;
  }
}
