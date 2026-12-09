import type { FieldErrors } from '../shared/types.ts';

/** Resultado común de los servicios: éxito con valor, o error con el estado HTTP que le corresponde. */
export type ServiceResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      status: 400 | 401 | 403 | 404 | 409 | 429;
      error: string;
      errors?: FieldErrors;
      /** Nombres de recetas que impiden la operación (borrados bloqueados). */
      recipes?: string[];
      /** Detalle libre: ingredientes que quedarían en negativo, compras que dependen, etc. */
      items?: string[];
    };

export const ok = <T>(value: T): ServiceResult<T> => ({ ok: true, value });

export const fail = (
  status: 400 | 401 | 403 | 404 | 409 | 429,
  error: string,
  extra: { errors?: FieldErrors; recipes?: string[]; items?: string[] } = {},
): ServiceResult<never> => ({ ok: false, status, error, ...extra });
