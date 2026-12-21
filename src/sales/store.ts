import type { SaleKind, SaleSource } from '../shared/sales.ts';

/**
 * Persistencia de Brandium Sales. Implementaciones: PostgreSQL (migración 0008,
 * RLS + FORCE), SQLite (v10, aislamiento por tenant_id en consultas) y memoria
 * (demo). Todas las operaciones usan la empresa activa del contexto validado,
 * nunca un tenant elegido por el cliente: un establecimiento no ve las ventas
 * de otro.
 *
 * El coste por ración se guarda como snapshot en cada registro: es el coste
 * vigente al registrar/importar/vincular y no se recalcula después, aunque
 * cambien los precios de ingredientes o la receta (coste histórico).
 */

export interface SaleRecord {
  id: string;
  tenantId: string;
  /** Local de la venta (multilocal); si falta, el principal. */
  locationId?: string | null;
  /** Fecha de la venta, YYYY-MM-DD (hoy o anterior; nunca futura). */
  date: string;
  /** Receta de Kitchen vinculada; null = pendiente de vinculación. */
  recipeId: string | null;
  /** Nombre del producto tal como se vendió (TPV o manual). */
  productName: string;
  /** Identificador del TPV/origen; único por empresa entre registros activos. */
  externalId: string | null;
  source: SaleSource;
  kind: SaleKind;
  /** Unidades, decimal exacto > 0 (el signo lo da `kind`). */
  quantity: string;
  /** Precio bruto unitario (IVA incluido, antes de descuento), >= 0. */
  unitPriceGross: string;
  vatRatePct: string;
  discountPct: string;
  /** Coste por ración congelado al registrar/importar/vincular; null sin vincular. */
  costPerServingSnapshot: string | null;
  notes: string;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  /** Borrado suave: el registro deja de contar pero queda trazabilidad. */
  deletedAt: string | null;
}

/** Correspondencia nombre del TPV → receta, para futuras importaciones. */
export interface SaleProductMapping {
  id: string;
  tenantId: string;
  /** Nombre tal como llega del TPV (se muestra así). */
  externalName: string;
  /** Nombre normalizado (único por empresa): clave de emparejamiento. */
  normalizedName: string;
  recipeId: string;
  createdAt: string;
  updatedAt: string;
}

export const SALE_HISTORY_ACTIONS = ['create', 'update', 'delete', 'import', 'link'] as const;
export type SaleHistoryAction = (typeof SALE_HISTORY_ACTIONS)[number];

/** Trazabilidad de un registro: qué cambió, quién y cuándo, con antes/después. */
export interface SaleHistoryEntry {
  id: string;
  tenantId: string;
  saleId: string;
  action: SaleHistoryAction;
  before: SaleRecord | null;
  after: SaleRecord | null;
  userId: string | null;
  createdAt: string;
}

export interface SaleListFilter {
  locationId?: string;
  from?: string;
  to?: string;
  recipeId?: string;
  /** Solo registros sin receta vinculada. */
  pendingOnly?: boolean;
  kind?: SaleKind;
  source?: SaleSource;
  includeDeleted?: boolean;
}

export interface SalesStore {
  createSale(r: SaleRecord): Promise<void>;
  /** Registro activo de la empresa (o también borrado suave si includeDeleted). */
  getSale(id: string, includeDeleted?: boolean): Promise<SaleRecord | null>;
  /** Registros de la empresa activa, fecha más reciente primero. Sin borrados salvo includeDeleted. */
  listSales(filter?: SaleListFilter): Promise<SaleRecord[]>;
  /** Reemplaza el registro (también sirve para el borrado suave). false si no existe en la empresa. */
  updateSale(r: SaleRecord): Promise<boolean>;
  listMappings(): Promise<SaleProductMapping[]>;
  /** Crea o actualiza la correspondencia por nombre normalizado. */
  upsertMapping(m: SaleProductMapping): Promise<void>;
  deleteMapping(normalizedName: string): Promise<boolean>;
  createHistory(e: SaleHistoryEntry): Promise<void>;
  /** Historial de un registro (o de toda la empresa), más antiguo primero. */
  listHistory(saleId?: string): Promise<SaleHistoryEntry[]>;
}
