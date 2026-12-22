/**
 * Persistencia de locales (multilocal): una empresa (tenant) puede tener
 * varios locales; ingredientes, recetas y proveedores son compartidos y los
 * registros operativos (ventas, compras, movimientos, finanzas y fianzas)
 * llevan location_id. Implementaciones: PostgreSQL (migración 0012, RLS +
 * FORCE), SQLite (v14) y memoria (demo). Todas las operaciones usan la
 * empresa activa del contexto validado, nunca un tenant del cliente.
 */
export interface LocationRecord {
  id: string;
  tenantId: string;
  name: string;
  address: string | null;
  /**
   * Provincia del local (código INE de la lista cerrada compartida) o null
   * si aún no se ha elegido. La usa Descubrir como provincia por defecto;
   * nunca se adivina parseando la dirección.
   */
  provinceCode?: string | null;
  /** Local principal: destino por defecto de registros sin local indicado. */
  isPrimary: boolean;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface LocationsStore {
  createLocation(r: LocationRecord): Promise<void>;
  listLocations(): Promise<LocationRecord[]>;
  getLocation(id: string): Promise<LocationRecord | null>;
  updateLocation(r: LocationRecord): Promise<boolean>;
}
