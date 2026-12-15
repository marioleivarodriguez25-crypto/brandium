import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PgClient, PgPool } from './types.ts';

/**
 * Migraciones versionadas de PostgreSQL.
 *
 *  · Archivos `NNNN_nombre.sql` consecutivos (0001, 0002…) en ./migrations. Solo se añaden: una migración ya
 *    aplicada NO se edita (su checksum quedó registrado y un cambio hace fallar el arranque).
 *  · Cada migración se ejecuta en UNA transacción junto con su fila en schema_migrations: o se aplica entera o
 *    no deja rastro. Un candado asesor de PostgreSQL impide que dos procesos migren a la vez.
 *  · No hay "down" automático: deshacer es destructivo. Ver docs/POSTGRES.md (cómo volver atrás con seguridad).
 */

export const MIGRATIONS_DIR = fileURLToPath(new URL('./migrations/', import.meta.url));
/** Clave del candado asesor que serializa las migraciones (valor fijo y arbitrario de Brandium). */
const LOCK_KEY = 7_265_001;

export interface MigrationFile { version: number; name: string; sql: string; checksum: string }
export interface AppliedMigration { version: number; name: string; checksum: string; appliedAt: string; executionMs: number }
export interface MigrationStatus { current: number; latest: number; applied: AppliedMigration[]; pending: Array<{ version: number; name: string }> }

export class MigrationError extends Error {
  readonly version: number | null;
  constructor(message: string, version: number | null = null, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'MigrationError';
    this.version = version;
  }
}

const checksumOf = (sql: string): string => createHash('sha256').update(sql.replace(/\r\n/g, '\n')).digest('hex');

export function loadMigrations(dir: string = MIGRATIONS_DIR): MigrationFile[] {
  const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  const out: MigrationFile[] = [];
  for (const f of files) {
    const m = /^(\d{4})_([a-z0-9_]+)\.sql$/.exec(f);
    if (!m) throw new MigrationError(`Nombre de migración no válido: ${f} (formato NNNN_nombre.sql)`);
    const version = Number(m[1]);
    const expected = out.length + 1;
    if (version !== expected) throw new MigrationError(`Faltan o sobran migraciones: se esperaba la ${String(expected).padStart(4, '0')} y se encontró ${f}`, version);
    const sql = readFileSync(join(dir, f), 'utf8');
    out.push({ version, name: m[2]!, sql, checksum: checksumOf(sql) });
  }
  return out;
}

async function ensureTable(client: PgClient): Promise<void> {
  await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version      INTEGER PRIMARY KEY CHECK (version > 0),
    name         TEXT NOT NULL,
    checksum     TEXT NOT NULL,
    applied_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    execution_ms INTEGER NOT NULL
  )`);
}

async function readApplied(client: PgClient): Promise<AppliedMigration[]> {
  const r = await client.query(
    `SELECT version::int AS version, name, checksum,
            to_char(applied_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS applied_at, execution_ms::int AS execution_ms
       FROM schema_migrations ORDER BY version`,
  );
  return r.rows.map((x) => ({ version: Number(x.version), name: String(x.name), checksum: String(x.checksum), appliedAt: String(x.applied_at), executionMs: Number(x.execution_ms) }));
}

function verify(applied: AppliedMigration[], files: MigrationFile[]): void {
  applied.forEach((a, i) => {
    if (a.version !== i + 1) throw new MigrationError(`El historial de migraciones tiene huecos (falta la ${String(i + 1).padStart(4, '0')})`, a.version);
    const f = files[i];
    if (!f) throw new MigrationError(`La base tiene aplicada la migración ${String(a.version).padStart(4, '0')}_${a.name}, que este código no conoce (¿versión anterior de la aplicación?)`, a.version);
    if (f.checksum !== a.checksum) throw new MigrationError(`La migración ${String(a.version).padStart(4, '0')}_${a.name} se modificó después de aplicarse. Las migraciones aplicadas no se editan: crea una nueva.`, a.version);
  });
}

/** Estado sin modificar nada (solo lectura salvo crear la tabla de control si no existe). */
export async function migrationStatus(pool: PgPool, dir: string = MIGRATIONS_DIR): Promise<MigrationStatus> {
  const client = await pool.connect();
  try {
    await ensureTable(client);
    const files = loadMigrations(dir);
    const applied = await readApplied(client);
    verify(applied, files);
    return {
      current: applied.length, latest: files.length, applied,
      pending: files.slice(applied.length).map((f) => ({ version: f.version, name: f.name })),
    };
  } finally {
    client.release();
  }
}

/** Aplica las migraciones pendientes (también crea la base desde cero). Devuelve las versiones aplicadas ahora. */
export async function migrate(pool: PgPool, opts: { dir?: string; log?: (msg: string) => void } = {}): Promise<number[]> {
  const files = loadMigrations(opts.dir);
  const log = opts.log ?? (() => {});
  const client = await pool.connect();
  const done: number[] = [];
  let destroy = false;
  try {
    await client.query('SELECT pg_advisory_lock($1::bigint)', [LOCK_KEY]);
    await ensureTable(client);
    const applied = await readApplied(client);
    verify(applied, files);
    for (const f of files.slice(applied.length)) {
      const started = Date.now();
      try {
        await client.query('BEGIN');
        await client.query(f.sql);
        await client.query(
          'INSERT INTO schema_migrations (version, name, checksum, execution_ms) VALUES ($1::int, $2, $3, $4::int)',
          [f.version, f.name, f.checksum, Date.now() - started],
        );
        await client.query('COMMIT');
      } catch (err) {
        try { await client.query('ROLLBACK'); } catch { destroy = true; }
        throw new MigrationError(
          `Falló la migración ${String(f.version).padStart(4, '0')}_${f.name}: ${err instanceof Error ? err.message : String(err)}. No se aplicó ningún cambio de esa migración.`,
          f.version, err,
        );
      }
      done.push(f.version);
      log(`migración ${String(f.version).padStart(4, '0')}_${f.name} aplicada (${Date.now() - started} ms)`);
    }
    return done;
  } finally {
    try { await client.query('SELECT pg_advisory_unlock($1::bigint)', [LOCK_KEY]); } catch { destroy = true; }
    client.release(destroy);
  }
}
