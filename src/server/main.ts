import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { openDataLayer } from '../data/factory.ts';
import { KitchenService } from '../services/kitchenService.ts';
import { FinanceService } from '../services/financeService.ts';
import { AdvisorService } from '../services/advisorService.ts';
import { ReportsService } from '../services/reportsService.ts';
import { PurchasingService } from '../services/purchasingService.ts';
import { AuthService } from '../services/authService.ts';
import { AuditService } from '../services/auditService.ts';
import { SettingsService } from '../services/settingsService.ts';
import { createApp } from './http.ts';
import { setStrictTenantContext } from '../tenancy/context.ts';

// Sirviendo peticiones con cuentas, ningún dato de empresa se toca sin empresa activa validada.
setStrictTenantContext(true);

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');

const port = Number(process.env.PORT ?? 3000);
// Por defecto solo escucha en local. Hay login, pero Brandium no incluye HTTPS: para exponerlo, ponlo detrás de un proxy con TLS.
const host = process.env.HOST ?? '127.0.0.1';

const data = await openDataLayer(process.env, { sqlitePath: resolve(root, 'data', 'brandium.db') });
if (data.notice) console.log(data.notice);
const repo = data.repo;
const service = new KitchenService({ repo });
const purchasing = new PurchasingService({ repo });
const finance = new FinanceService({ repo });
const reports = new ReportsService({ kitchen: service, purchasing, finance });
const advisor = new AdvisorService({ repo, kitchen: service, purchasing, finance });
const admin = {
  auth: new AuthService({ store: data.store }),
  settings: new SettingsService(data.store),
  audit: new AuditService(data.store),
  backup: data.backup,
};
const server = createApp(service, resolve(root, 'web'), purchasing, finance, reports, advisor, admin);

server.listen(port, host, () => {
  console.log(`Brandium escuchando en http://${host}:${port}  (BD: ${data.describe})`);
});

function shutdown(): void {
  server.close(() => {
    data.close().finally(() => process.exit(0));
  });
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
