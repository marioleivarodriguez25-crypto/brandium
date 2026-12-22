import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Repository } from './repository.ts';
import type { AccountsStore } from './accountsStore.ts';
import type { BillingStore } from '../billing/store.ts';
import type { PrivacyStore } from '../privacy/store.ts';
import type { BetaStore } from '../beta/store.ts';
import type { SalesStore } from '../sales/store.ts';
import type { SmartImportStore } from '../imports/store.ts';
import type { ScheduledReportsStore } from '../reports/store.ts';
import type { DepositsStore } from '../deposits/store.ts';
import type { LocationsStore } from '../locations/store.ts';
import type { SupplierDirectoryStore } from '../supplier-directory/store.ts';
import { SqliteRepository } from './sqlite.ts';
import { applyPendingRestore } from './restore.ts';
import { BackupService, ManagedBackupService, type BackupPort } from '../services/backupService.ts';
import { ConfigError, postgresConfigFromEnv, redactConnection } from './postgres/config.ts';
import { createPgPool } from './postgres/pool.ts';
import type { PgPool } from './postgres/types.ts';
import type { PostgresConfig } from './postgres/config.ts';
import { migrationStatus } from './postgres/migrations.ts';
import { PostgresRepository } from './postgres/repository.ts';

export type DbDriver = 'sqlite' | 'postgres';

export interface DataLayer {
  driver: DbDriver;
  repo: Repository;
  store: AccountsStore;
  /** Persistencia de facturación (S4): el mismo repositorio cumple el contrato. */
  billing: BillingStore;
  /** Persistencia de privacidad (S6): el mismo repositorio cumple el contrato. */
  privacy: PrivacyStore;
  /** Persistencia de la beta privada (S8): feedback por empresa. */
  beta: BetaStore;
  /** Persistencia de Brandium Sales: ventas, correspondencias e historial. */
  sales: SalesStore;
  /** Persistencia de Importación Inteligente: trabajos, productos, columnas y facturas. */
  smartImport: SmartImportStore;
  /** Persistencia de informes programados: programaciones e historial. */
  scheduledReports: ScheduledReportsStore;
  /** Persistencia de fianzas: depósitos por empresa. */
  deposits: DepositsStore;
  /** Persistencia de locales (multilocal). */
  locations: LocationsStore;
  /** Directorio de proveedores: solo lectura verified + propuestas por empresa. */
  supplierDirectory: SupplierDirectoryStore;
  backup: BackupPort;
  /** Descripción sin credenciales, para el arranque. */
  describe: string;
  /** Aviso al arrancar (p. ej. copia restaurada). */
  notice?: string;
  close(): Promise<void>;
  /** Comprobación de disponibilidad de la BD para /api/ready (sin datos de empresa). */
  ping(): Promise<boolean>;
}

/**
 * Selección explícita del almacenamiento (BRANDIUM_DB):
 *   desarrollo → sqlite (por defecto fuera de producción) · producción → postgres (obligatorio indicarlo)
 *   pruebas → los tres repositorios (ver tests/contract) · demo → MemoryRepository (bundle aparte, demo/)
 */
export function resolveDriver(env: Record<string, string | undefined>): DbDriver {
  const v = env.BRANDIUM_DB?.trim().toLowerCase();
  if (v === 'sqlite' || v === 'postgres') return v;
  if (v) throw new ConfigError(`BRANDIUM_DB="${v}" no es válido (usa "sqlite" o "postgres")`);
  if (env.NODE_ENV === 'production') throw new ConfigError('En producción hay que indicar BRANDIUM_DB=postgres (o sqlite) de forma explícita');
  return 'sqlite';
}

export async function openDataLayer(env: Record<string, string | undefined>, defaults: { sqlitePath: string }, deps: { createPool?: (cfg: PostgresConfig) => Promise<PgPool> } = {}): Promise<DataLayer> {
  const driver = resolveDriver(env);
  if (driver === 'sqlite') {
    const dbPath = env.DB_PATH ?? defaults.sqlitePath;
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
    const restoredFrom = applyPendingRestore(dbPath);
    const repo = new SqliteRepository(dbPath);
    return {
      driver, repo, store: repo, billing: repo, privacy: repo, beta: repo, sales: repo, smartImport: repo, scheduledReports: repo, deposits: repo, locations: repo, supplierDirectory: repo, backup: new BackupService({ store: repo, dbPath }), describe: `SQLite ${dbPath}`,
      notice: restoredFrom ? `Copia de seguridad restaurada. La base anterior se guardó en ${restoredFrom}` : undefined,
      close: async () => { repo.close(); },
      ping: async () => (await repo.countUsers()) >= 0,
    };
  }
  const cfg = postgresConfigFromEnv(env);
  const pool = await (deps.createPool ?? createPgPool)(cfg);
  try {
    // El servidor nunca migra por su cuenta: si el esquema no está al día, falla con instrucciones (npm run db:migrate).
    const st = await migrationStatus(pool);
    if (st.pending.length > 0) {
      throw new ConfigError(`Faltan ${st.pending.length} migraciones por aplicar (versión ${st.current} de ${st.latest}). Ejecuta: npm run db:migrate`);
    }
    // RLS solo protege si el usuario de la aplicación no puede saltársela: un superusuario o un rol
    // con BYPASSRLS vería todas las empresas. En producción eso impide arrancar; en desarrollo avisa.
    const role = (await pool.query(
      `SELECT current_user AS name, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`,
    )).rows[0] as { name: string; rolsuper: boolean; rolbypassrls: boolean } | undefined;
    let notice: string | undefined;
    if (role && (role.rolsuper || role.rolbypassrls)) {
      const msg = `El usuario de PostgreSQL "${role.name}" ${role.rolsuper ? 'es superusuario' : 'tiene BYPASSRLS'} y se saltaría el aislamiento entre empresas (RLS). ` +
        'Crea un usuario de aplicación sin esos privilegios que herede de brandium_app (ver docs/MULTITENANT.md).';
      if (env.NODE_ENV === 'production') throw new ConfigError(msg);
      notice = `AVISO: ${msg} Solo aceptable en desarrollo local.`;
    }
    const repo = new PostgresRepository(pool);
    repo.setSchemaVersion(st.current);
    return {
      driver, repo, store: repo, billing: repo, privacy: repo, beta: repo, sales: repo, smartImport: repo, scheduledReports: repo, deposits: repo, locations: repo, supplierDirectory: repo, backup: new ManagedBackupService(repo), describe: `PostgreSQL ${redactConnection(cfg)}`,
      ...(notice ? { notice } : {}), close: () => repo.close(),
      ping: async () => (await repo.countUsers()) >= 0,
    };
  } catch (err) {
    await pool.end().catch(() => {});
    throw err;
  }
}
