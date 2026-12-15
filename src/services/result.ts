import type { FieldErrors } from '../shared/types.ts';

/** Resultado común de los servicios: éxito con valor, o error con el estado HTTP que le corresponde. */
export type ServiceResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      // 402/503 se añadieron en S4 (facturación: pago requerido / Stripe no disponible).
      status: 400 | 401 | 402 | 403 | 404 | 409 | 410 | 429 | 503;
      error: string;
      /** Código estable para el cliente (p. ej. not_a_member, tenant_suspended). */
      code?: string;
      errors?: FieldErrors;
      /** Nombres de recetas que impiden la operación (borrados bloqueados). */
      recipes?: string[];
      /** Detalle libre: ingredientes que quedarían en negativo, compras que dependen, etc. */
      items?: string[];
    };

export const ok = <T>(value: T): ServiceResult<T> => ({ ok: true, value });

export const fail = (
  status: 400 | 401 | 402 | 403 | 404 | 409 | 410 | 429 | 503,
  error: string,
  extra: { errors?: FieldErrors; recipes?: string[]; items?: string[]; code?: string } = {},
): ServiceResult<never> => ({ ok: false, status, error, ...extra });
