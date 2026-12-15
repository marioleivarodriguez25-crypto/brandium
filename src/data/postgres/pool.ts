import type { PgPool } from './types.ts';
import type { PostgresConfig } from './config.ts';

/**
 * Crea el pool con la librería `pg` (node-postgres). Se importa en tiempo de ejecución para que el resto de la
 * aplicación (SQLite, demo, pruebas) no necesite tenerla instalada.
 */
export async function createPgPool(cfg: PostgresConfig): Promise<PgPool> {
  const specifier = 'pg';
  let mod: { default?: { Pool: new (o: object) => PgPool }; Pool?: new (o: object) => PgPool };
  try {
    mod = (await import(specifier)) as typeof mod;
  } catch (err) {
    throw new Error(`No se pudo cargar la librería "pg": ejecuta npm ci. (${err instanceof Error ? err.message : String(err)})`);
  }
  const Pool = mod.Pool ?? mod.default?.Pool;
  if (!Pool) throw new Error('La librería "pg" no exporta Pool');
  const pool = new Pool({
    ...(cfg.connectionString ? { connectionString: cfg.connectionString } : {}),
    host: cfg.host, port: cfg.port, user: cfg.user, password: cfg.password, database: cfg.database,
    max: cfg.poolMax,
    idleTimeoutMillis: cfg.idleTimeoutMs,
    connectionTimeoutMillis: cfg.connectionTimeoutMs,
    statement_timeout: cfg.statementTimeoutMs,
    application_name: 'brandium',
    ssl: cfg.ssl,
  }) as PgPool & { on?: (ev: string, fn: (e: Error) => void) => void };
  // Un error en una conexión inactiva no debe tumbar el proceso.
  pool.on?.('error', (e) => console.error('[postgres] error en conexión inactiva:', e.message));
  return pool;
}
