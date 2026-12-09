import { existsSync, renameSync, rmSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { SCHEMA_VERSION } from './sqlite.ts';

export const pendingPath = (dbPath: string): string => `${dbPath}.restore-pending`;

export interface BackupCheck {
  ok: boolean;
  error?: string;
  schemaVersion?: number;
  counts?: { ingredients: number; recipes: number; suppliers: number; purchases: number; financeEntries: number; users: number };
}

/** Comprueba que un fichero es una copia de Brandium válida y no más reciente que esta versión. */
export function inspectBackup(file: string): BackupCheck {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    const integrity = db.prepare('PRAGMA integrity_check').all() as { integrity_check: string }[];
    if (integrity.length !== 1 || integrity[0]!.integrity_check !== 'ok') return { ok: false, error: 'El fichero está dañado (falla la comprobación de integridad).' };
    const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name));
    for (const t of ['ingredients', 'recipes']) if (!tables.has(t)) return { ok: false, error: 'No parece una copia de seguridad de Brandium.' };
    const version = Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
    if (version > SCHEMA_VERSION) return { ok: false, error: `La copia es de una versión más nueva de Brandium (esquema ${version}). Actualiza la aplicación antes de restaurarla.` };
    const count = (t: string): number => (tables.has(t) ? Number((db!.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n) : 0);
    return {
      ok: true, schemaVersion: version,
      counts: { ingredients: count('ingredients'), recipes: count('recipes'), suppliers: count('suppliers'), purchases: count('purchases'), financeEntries: count('finance_entries'), users: count('users') },
    };
  } catch {
    return { ok: false, error: 'El fichero no es una base de datos SQLite válida.' };
  } finally {
    db?.close();
  }
}

/**
 * Se ejecuta al arrancar, ANTES de abrir la base de datos: si hay una restauración preparada, guarda una copia
 * de la base actual y la sustituye. Devuelve la ruta de la copia previa, o null si no había nada que aplicar.
 */
export function applyPendingRestore(dbPath: string): string | null {
  const pending = pendingPath(dbPath);
  if (dbPath === ':memory:' || !existsSync(pending)) return null;
  const check = inspectBackup(pending);
  if (!check.ok) {
    rmSync(pending, { force: true });
    console.error(`[restore] se descartó la restauración pendiente: ${check.error}`);
    return null;
  }
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  let safety: string | null = null;
  if (existsSync(dbPath) && statSync(dbPath).size > 0) {
    safety = `${dbPath}.pre-restore-${stamp}.bak`;
    const cur = new DatabaseSync(dbPath);
    try {
      cur.exec(`VACUUM INTO '${safety.replace(/'/g, "''")}'`);
    } finally {
      cur.close();
    }
  }
  for (const ext of ['', '-wal', '-shm']) rmSync(`${dbPath}${ext}`, { force: true });
  renameSync(pending, dbPath);
  // Las sesiones de la copia no deben reactivarse: quien restaura vuelve a iniciar sesión.
  const restored = new DatabaseSync(dbPath);
  try {
    const hasSessions = restored.prepare("SELECT 1 AS x FROM sqlite_master WHERE name = 'sessions'").get();
    if (hasSessions) restored.exec('DELETE FROM sessions');
  } finally {
    restored.close();
  }
  return safety;
}
