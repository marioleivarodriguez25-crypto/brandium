/**
 * Contrato mínimo que el repositorio PostgreSQL necesita de un controlador. Es un subconjunto estructural de
 * `pg` (node-postgres): `pg.Pool` y `pg.PoolClient` lo cumplen sin adaptadores. Así el repositorio no queda
 * atado a una librería concreta y las pruebas pueden usar otro transporte contra un PostgreSQL real.
 */
export interface PgResult {
  rows: Array<Record<string, unknown>>;
  rowCount: number | null;
}

export interface PgQueryable {
  /** Consulta parametrizada: los valores viajan en `params` ($1, $2…), nunca dentro del texto SQL. */
  query(text: string, params?: unknown[]): Promise<PgResult>;
}

export interface PgClient extends PgQueryable {
  /** Devuelve la conexión al pool. Con `true`/un error, la conexión se descarta (no se reutiliza). */
  release(destroy?: boolean | Error): void;
}

export interface PgPool extends PgQueryable {
  connect(): Promise<PgClient>;
  end(): Promise<void>;
}

/** Error de base de datos normalizado: `code` es el SQLSTATE (23505 único, 23503 clave ajena, 23514 CHECK…). */
export interface PgErrorLike extends Error {
  code?: string;
  constraint?: string;
}
