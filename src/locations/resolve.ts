import { randomUUID } from 'node:crypto';
import type { LocationRecord, LocationsStore } from './store.ts';
import { fail, ok, type ServiceResult } from '../services/result.ts';

/**
 * Resolución del local de un registro operativo.
 * - Sin locationId (o null/''): el local principal de la empresa.
 * - Con locationId: debe existir en la empresa activa y estar activo
 *   (salvo que sea el local que el registro ya tenía: editar un histórico
 *   de un local desactivado no obliga a moverlo).
 * - Sin store (servicios construidos sin multilocal, p. ej. pruebas
 *   antiguas): se conserva lo indicado o null; los repositorios asignan el
 *   principal al insertar si existe.
 */
export async function ensurePrimaryLocation(
  store: LocationsStore,
  tenantId: string,
  opts: { now?: () => Date; newId?: () => string; name?: string } = {},
): Promise<LocationRecord> {
  const all = await store.listLocations();
  const primary = all.find((l) => l.isPrimary && l.active) ?? all.find((l) => l.isPrimary);
  if (primary) return primary;
  const stamp = (opts.now ?? (() => new Date()))().toISOString();
  const firstActive = all.find((l) => l.active);
  if (firstActive) {
    const promoted = { ...firstActive, isPrimary: true, updatedAt: stamp };
    await store.updateLocation(promoted);
    return promoted;
  }
  const record: LocationRecord = {
    id: (opts.newId ?? randomUUID)(), tenantId,
    name: opts.name?.trim() || 'Local principal', address: null,
    isPrimary: true, active: true, createdAt: stamp, updatedAt: stamp,
  };
  await store.createLocation(record);
  return record;
}

export async function resolveLocationId(
  store: LocationsStore | undefined,
  tenantId: string,
  raw: unknown,
  existingId?: string | null,
): Promise<ServiceResult<string | null>> {
  if (raw === undefined) {
    if (existingId) return ok(existingId);
    if (!store) return ok(null);
    return ok((await ensurePrimaryLocation(store, tenantId)).id);
  }
  if (raw === null || raw === '') {
    if (!store) return ok(null);
    return ok((await ensurePrimaryLocation(store, tenantId)).id);
  }
  if (typeof raw !== 'string' || raw.length > 64) {
    return fail(400, 'Revisa los campos marcados', { errors: { locationId: 'El local no es válido' } });
  }
  if (!store) return ok(raw);
  const loc = await store.getLocation(raw);
  if (!loc) {
    return fail(400, 'Revisa los campos marcados', { errors: { locationId: 'El local no existe en esta empresa' } });
  }
  if (!loc.active && raw !== existingId) {
    return fail(400, 'Revisa los campos marcados', { errors: { locationId: 'El local está desactivado' } });
  }
  return ok(loc.id);
}

/** Filtro de listado: sin locationId = todos; con él, solo ese local. */
export function matchesLocation(recordLocationId: string | null | undefined, filter?: string): boolean {
  return !filter || recordLocationId === filter;
}

/** Alcance de un informe/listado: un local concreto o todos (null). */
export interface LocationFilter {
  id: string;
  /** Nombre del local; null solo si el servicio no tiene store de locales. */
  name: string | null;
  isPrimary: boolean;
  active: boolean;
}

/**
 * Filtro de local para informes y programaciones.
 * - Sin locationId (o null/''): todos los locales (null).
 * - Con locationId: debe existir en la empresa activa; si es de otra
 *   empresa o no existe, error 400 (nunca un informe vacío silencioso).
 * - Un local desactivado SÍ se puede consultar: los informes históricos de
 *   ese local siguen siendo legítimos (como en la comparativa). Esto no
 *   permite crear registros nuevos en él; eso lo sigue bloqueando
 *   resolveLocationId.
 * - Sin store (servicios construidos sin multilocal): se conserva el id y
 *   el nombre queda null; los filtros por id siguen funcionando.
 */
export async function resolveLocationFilter(
  store: LocationsStore | undefined,
  raw: unknown,
): Promise<ServiceResult<LocationFilter | null>> {
  if (raw === undefined || raw === null || raw === '') return ok(null);
  if (typeof raw !== 'string' || raw.length > 64) {
    return fail(400, 'Revisa los campos marcados', { errors: { locationId: 'El local no es válido' } });
  }
  if (!store) return ok({ id: raw, name: null, isPrimary: false, active: true });
  const loc = await store.getLocation(raw);
  if (!loc) {
    return fail(400, 'Revisa los campos marcados', { errors: { locationId: 'El local no existe en esta empresa' } });
  }
  return ok({ id: loc.id, name: loc.name, isPrimary: loc.isPrimary, active: loc.active });
}

/**
 * ¿Pertenece un registro al local filtrado? Un registro sin local o con un
 * local desconocido cuenta en el principal (histórico anterior a multilocal,
 * mismo criterio que la comparativa entre locales).
 */
export function matchesLocationFilter(
  recordLocationId: string | null | undefined,
  filterId: string,
  locations: readonly LocationRecord[],
): boolean {
  if (recordLocationId === filterId) return true;
  const primary = locations.find((l) => l.isPrimary);
  if (!primary || primary.id !== filterId) return false;
  return !recordLocationId || !locations.some((l) => l.id === recordLocationId);
}
