/**
 * Configuración de PostgreSQL por variables de entorno. No hay credenciales en el código.
 *
 *   DATABASE_URL            postgresql://usuario@host:5432/base (la contraseña, en PGPASSWORD)   (alternativa: PGHOST, PGPORT, PGUSER, PGPASSWORD, PGDATABASE)
 *   BRANDIUM_PG_POOL_MAX    conexiones máximas del pool (por defecto 10)
 *   BRANDIUM_PG_IDLE_MS     ms antes de cerrar una conexión inactiva (por defecto 30000)
 *   BRANDIUM_PG_CONNECT_MS  ms máximos para obtener/abrir una conexión (por defecto 5000)
 *   BRANDIUM_PG_STATEMENT_MS  tope de duración de una consulta en el servidor (por defecto 30000)
 *   BRANDIUM_PG_SSL         disable | require | verify-full   (por defecto: lo que indique la URL; sin URL, disable)
 */
export interface PostgresConfig {
  connectionString: string | null;
  host?: string;
  port?: number;
  user?: string;
  password?: string;
  database?: string;
  poolMax: number;
  idleTimeoutMs: number;
  connectionTimeoutMs: number;
  statementTimeoutMs: number;
  ssl: false | { rejectUnauthorized: boolean };
}

export class ConfigError extends Error {}

function int(env: Record<string, string | undefined>, key: string, fallback: number, min: number, max: number): number {
  const raw = env[key];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new ConfigError(`${key} debe ser un entero entre ${min} y ${max}`);
  return n;
}

export function postgresConfigFromEnv(env: Record<string, string | undefined> = process.env): PostgresConfig {
  const url = env.DATABASE_URL?.trim() || null;
  if (url && !/^postgres(ql)?:\/\//i.test(url)) throw new ConfigError('DATABASE_URL debe empezar por postgresql://');
  if (!url && !env.PGHOST && !env.PGDATABASE) {
    throw new ConfigError('Falta la configuración de PostgreSQL: define DATABASE_URL (o PGHOST y PGDATABASE).');
  }
  const mode = env.BRANDIUM_PG_SSL?.trim().toLowerCase();
  if (mode && !['disable', 'require', 'verify-full'].includes(mode)) throw new ConfigError('BRANDIUM_PG_SSL debe ser disable, require o verify-full');
  const ssl: PostgresConfig['ssl'] = mode === 'require' ? { rejectUnauthorized: false } : mode === 'verify-full' ? { rejectUnauthorized: true } : false;
  return {
    connectionString: url,
    ...(env.PGHOST ? { host: env.PGHOST } : {}),
    ...(env.PGPORT ? { port: int(env, 'PGPORT', 5432, 1, 65535) } : {}),
    ...(env.PGUSER ? { user: env.PGUSER } : {}),
    ...(env.PGPASSWORD ? { password: env.PGPASSWORD } : {}),
    ...(env.PGDATABASE ? { database: env.PGDATABASE } : {}),
    poolMax: int(env, 'BRANDIUM_PG_POOL_MAX', 10, 1, 200),
    idleTimeoutMs: int(env, 'BRANDIUM_PG_IDLE_MS', 30_000, 1000, 3_600_000),
    connectionTimeoutMs: int(env, 'BRANDIUM_PG_CONNECT_MS', 5_000, 100, 120_000),
    statementTimeoutMs: int(env, 'BRANDIUM_PG_STATEMENT_MS', 30_000, 100, 3_600_000),
    ssl,
  };
}

/** Texto seguro para registros: oculta la contraseña de una URL de conexión. */
export function redactConnection(cfg: PostgresConfig): string {
  if (cfg.connectionString) return cfg.connectionString.replace(/\/\/([^:@/]+):[^@/]*@/, '//$1:***@');
  return `postgresql://${cfg.user ?? ''}@${cfg.host ?? 'localhost'}:${cfg.port ?? 5432}/${cfg.database ?? ''}`;
}
