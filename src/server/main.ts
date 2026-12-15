import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SqliteRepository } from '../data/sqlite.ts';
import { KitchenService } from '../services/kitchenService.ts';
import { FinanceService } from '../services/financeService.ts';
import { AdvisorService } from '../services/advisorService.ts';
import { ReportsService } from '../services/reportsService.ts';
import { PurchasingService } from '../services/purchasingService.ts';
import { AuthService } from '../services/authService.ts';
import { AuditService } from '../services/auditService.ts';
import { SettingsService } from '../services/settingsService.ts';
import { BackupService } from '../services/backupService.ts';
import { applyPendingRestore } from '../data/restore.ts';
import { createApp } from './http.ts';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');

const port = Number(process.env.PORT ?? 3000);
// Por defecto solo escucha en local. Hay login, pero Brandium no incluye HTTPS: para exponerlo, ponlo detrás de un proxy con TLS.
const host = process.env.HOST ?? '127.0.0.1';
const dbPath = process.env.DB_PATH ?? resolve(root, 'data', 'brandium.db');

if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });

const restoredFrom = applyPendingRestore(dbPath);
if (restoredFrom) console.log(`Copia de seguridad restaurada. La base anterior se guardó en ${restoredFrom}`);

const repo = new SqliteRepository(dbPath);
const service = new KitchenService({ repo });
const purchasing = new PurchasingService({ repo });
const finance = new FinanceService({ repo });
const reports = new ReportsService({ kitchen: service, purchasing, finance });
const advisor = new AdvisorService({ repo, kitchen: service, purchasing, finance });
const admin = {
  auth: new AuthService({ store: repo }),
  settings: new SettingsService(repo),
  audit: new AuditService(repo),
  backup: new BackupService({ store: repo, dbPath }),
};
const server = createApp(service, resolve(root, 'web'), purchasing, finance, reports, advisor, admin);

server.listen(port, host, () => {
  console.log(`Brandium escuchando en http://${host}:${port}  (BD: ${dbPath})`);
});

function shutdown(): void {
  server.close(() => {
    repo.close();
    process.exit(0);
  });
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
