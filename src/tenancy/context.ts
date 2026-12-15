import { AsyncLocalStorage } from 'node:async_hooks';
import { DEFAULT_TENANT_ID, type TenantContext } from '../shared/tenancy.ts';

/**
 * Contexto de empresa de la petición en curso (AsyncLocalStorage).
 *
 * La capa HTTP lo fija SOLO después de validar en el servidor que el usuario tiene una
 * membresía activa en esa empresa; nunca se acepta un tenant_id del frontend sin comprobar.
 * Los repositorios leen el contexto de aquí y lo aplican a cada consulta/transacción
 * (en PostgreSQL, con set_config('app.tenant_id', …, true) dentro de la transacción).
 *
 * Modo estricto: cuando la aplicación sirve peticiones con cuentas (producción), se activa
 * con setStrictTenantContext(true) y cualquier acceso a datos de empresa sin contexto
 * explícito falla en vez de caer en la empresa histórica. Fuera de ese modo (pruebas de
 * servicios, demo, uso local de una sola empresa) el contexto implícito es la empresa
 * histórica, que es donde la migración asignó los datos anteriores a S2.
 */

const storage = new AsyncLocalStorage<TenantContext>();
let strict = false;

export class TenantContextError extends Error {
  constructor(message = 'Falta el contexto de empresa: la operación no puede acceder a datos sin tenant validado') {
    super(message);
    this.name = 'TenantContextError';
  }
}

export function setStrictTenantContext(value: boolean): void {
  strict = value;
}
export const isStrictTenantContext = (): boolean => strict;

export function runWithTenant<T>(ctx: TenantContext, fn: () => Promise<T>): Promise<T> {
  return storage.run(ctx, fn);
}

/** Contexto explícito de la petición, o null si no hay ninguno. */
export function explicitTenantContext(): TenantContext | null {
  return storage.getStore() ?? null;
}

/**
 * Contexto efectivo para acceder a datos de empresa.
 * En modo estricto exige contexto explícito; si no, usa la empresa histórica.
 */
export function tenantContext(): TenantContext {
  const ctx = storage.getStore();
  if (ctx) return ctx;
  if (strict) throw new TenantContextError();
  return { tenantId: DEFAULT_TENANT_ID, userId: null, role: 'owner' };
}

export const currentTenantId = (): string => tenantContext().tenantId;
