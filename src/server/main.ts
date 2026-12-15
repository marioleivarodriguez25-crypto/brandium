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
import { mailerFromEnv } from '../services/mailer.ts';
import { AuditService } from '../services/auditService.ts';
import { SettingsService } from '../services/settingsService.ts';
import { createApp } from './http.ts';
import { setStrictTenantContext } from '../tenancy/context.ts';
import { BillingService } from '../services/billingService.ts';
import { ExperienceService } from '../services/experienceService.ts';
import { PrivacyService } from '../services/privacyService.ts';
import { billingConfigFromEnv } from '../billing/config.ts';
import { stripeClientFromConfig } from '../billing/stripeClient.ts';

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
// Correo transaccional (S3): proveedor por entorno; una configuración inválida
// (p. ej. MAIL_PROVIDER=dev en producción o falta la clave) impide arrancar.
let mail;
try {
  mail = mailerFromEnv(process.env);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}
if (mail.notice) console.log(mail.notice);
// Facturación (S4): Stripe solo en modo test y solo por entorno. Una configuración
// inválida (p. ej. clave de producción) impide arrancar; sin claves, los pagos
// quedan apagados y el panel lo indica, sin bloquear el resto de la aplicación.
let billingConfig;
try {
  billingConfig = billingConfigFromEnv(process.env);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}
for (const warning of billingConfig.warnings) console.log(`AVISO facturación: ${warning}`);
console.log(billingConfig.mode === 'test'
  ? 'Facturación: Stripe en modo TEST (sin cobros reales).'
  : 'Facturación: sin configurar (no se cobra nada). Ver docs/BILLING.md.');
const billing = new BillingService({
  store: data.billing,
  stripe: stripeClientFromConfig(billingConfig),
  config: billingConfig,
  countMembers: async (tenantId) => (await data.store.listMembers(tenantId)).length,
  listOwnedTenantIds: async (userId) =>
    (await data.store.listMembershipsForUser(userId))
      .filter((m) => m.role === 'owner')
      .map((m) => m.tenant.id),
});
const settings = new SettingsService(data.store);
const audit = new AuditService(data.store);
const auth = new AuthService({
    store: data.store, mailer: mail.mailer, appBaseUrl: mail.appBaseUrl,
    assertCanAddMember: (tenantId) => billing.assertCanAddMember(tenantId),
    assertCanCreateLocation: (userId) => billing.assertCanCreateLocation(userId),
  });
const admin = {
  auth,
  settings,
  audit,
  experience: new ExperienceService({ store: data.store, settings, kitchen: service, purchasing, finance, audit, billing }),
  backup: data.backup,
  billing,
  privacy: new PrivacyService({
    store: data.store, privacy: data.privacy, repo, settings, billing: data.billing,
    confirmPassword: (userId, password) => auth.confirmPassword(userId, password),
  }),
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
