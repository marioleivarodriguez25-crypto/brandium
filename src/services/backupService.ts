import { mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AccountsStore } from '../data/accountsStore.ts';
import { inspectBackup, pendingPath, type BackupCheck } from '../data/restore.ts';
import { fail, ok, type ServiceResult } from './result.ts';

export const MAX_RESTORE_BYTES = 200 * 1024 * 1024;
const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'latin1');

export interface BackupStatus {
  schemaVersion: number;
  restoreAvailable: boolean;
  downloadAvailable: boolean;
  pending: { stagedAt: string; sizeBytes: number } | null;
}

/** Lo que la API necesita de un servicio de copias (SQLite, PostgreSQL gestionado o demo). */
export interface BackupPort {
  status(): BackupStatus;
  createBackup(): Promise<{ filename: string; data: Buffer }>;
  stageRestore(data: Buffer): Promise<ServiceResult<{ check: BackupCheck; requiresRestart: true }>>;
  cancelRestore(): ServiceResult<{ cancelled: boolean }>;
}

/** PostgreSQL: las copias y restauraciones las hace la infraestructura (pg_dump / copias del proveedor), no la aplicación. */
export class ManagedBackupService implements BackupPort {
  private readonly store: AccountsStore;
  constructor(store: AccountsStore) { this.store = store; }
  status(): BackupStatus {
    return { schemaVersion: this.store.schemaVersion(), restoreAvailable: false, downloadAvailable: false, pending: null };
  }
  async createBackup(): Promise<never> { throw new Error('Las copias de PostgreSQL se gestionan con pg_dump o con las copias del proveedor'); }
  async stageRestore(): Promise<ServiceResult<{ check: BackupCheck; requiresRestart: true }>> {
    return fail(409, 'No disponible: con PostgreSQL la restauración se hace en la infraestructura.');
  }
  cancelRestore(): ServiceResult<{ cancelled: boolean }> { return ok({ cancelled: false }); }
}

export class BackupService implements BackupPort {
  private readonly deps: { store: AccountsStore; dbPath: string; now?: () => Date };
  constructor(deps: { store: AccountsStore; dbPath: string; now?: () => Date }) {
    this.deps = deps;
  }

  private get memory(): boolean {
    return this.deps.dbPath === ':memory:';
  }

  status(): BackupStatus {
    const p = pendingPath(this.deps.dbPath);
    const pending = !this.memory && existsSync(p) ? { stagedAt: statSync(p).mtime.toISOString(), sizeBytes: statSync(p).size } : null;
    return { schemaVersion: this.deps.store.schemaVersion(), restoreAvailable: !this.memory, downloadAvailable: true, pending };
  }

  /**
   * La copia SQLite es de la base entera: con varias empresas, descargarla o restaurarla
   * desde una empresa expondría datos de las demás. En ese caso se bloquea y la copia pasa
   * a ser tarea de infraestructura (como en PostgreSQL).
   */
  private async multiTenant(): Promise<boolean> {
    return (await this.deps.store.countTenants()) > 1;
  }

  /** Copia consistente de toda la base de datos (VACUUM INTO) lista para descargar. */
  async createBackup(): Promise<{ filename: string; data: Buffer }> {
    if (await this.multiTenant()) {
      throw new Error('Con varias empresas, la copia de la base entera no se descarga desde una empresa: la gestiona la infraestructura.');
    }
    const dir = mkdtempSync(join(tmpdir(), 'brandium-backup-'));
    const file = join(dir, 'copia.db');
    try {
      await this.deps.store.backupTo(file);
      const stamp = (this.deps.now?.() ?? new Date()).toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 13);
      return { filename: `brandium-copia-${stamp}.db`, data: readFileSync(file) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** Valida la copia subida y la deja preparada. Se aplica al reiniciar el servidor: nunca se sustituye la base en caliente. */
  async stageRestore(data: Buffer): Promise<ServiceResult<{ check: BackupCheck; requiresRestart: true }>> {
    if (await this.multiTenant()) {
      return fail(409, 'Con varias empresas, la restauración de la base entera no se hace desde una empresa: la gestiona la infraestructura.');
    }
    if (this.memory) return fail(409, 'La restauración no está disponible con una base de datos en memoria.');
    if (data.length === 0) return fail(400, 'El fichero está vacío.');
    if (data.length > MAX_RESTORE_BYTES) return fail(400, 'El fichero es demasiado grande.');
    if (data.length < SQLITE_MAGIC.length || !data.subarray(0, SQLITE_MAGIC.length).equals(SQLITE_MAGIC)) {
      return fail(400, 'El fichero no es una copia de seguridad de Brandium.');
    }
    const tmp = `${pendingPath(this.deps.dbPath)}.tmp`;
    writeFileSync(tmp, data, { mode: 0o600 });
    const check = inspectBackup(tmp);
    if (!check.ok) {
      rmSync(tmp, { force: true });
      return fail(400, check.error ?? 'La copia no es válida.');
    }
    renameSync(tmp, pendingPath(this.deps.dbPath));
    return ok({ check, requiresRestart: true });
  }

  cancelRestore(): ServiceResult<{ cancelled: boolean }> {
    const p = pendingPath(this.deps.dbPath);
    if (!existsSync(p)) return ok({ cancelled: false });
    rmSync(p, { force: true });
    return ok({ cancelled: true });
  }
}
