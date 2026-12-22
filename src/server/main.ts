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
import { BetaService } from '../services/betaService.ts';
import { SalesService } from '../services/salesService.ts';
import { SmartImportService } from '../services/smartImportService.ts';
import { ScheduledReportsService } from '../services/scheduledReportsService.ts';
import { NotificationsWorker, notificationsIntervalFromEnv } from '../services/notificationsWorker.ts';
import { DepositsService } from '../services/depositsService.ts';
import { LocationsService } from '../services/locationsService.ts';
import { SupplierDirectoryService } from '../services/supplierDirectoryService.ts';
import { billingConfigFromEnv } from '../billing/config.ts';
import { twoFactorKeyFromEnv } from '../services/totp.ts';
import { stripeClientFromConfig } from '../billing/stripeClient.ts';
import { assertEnvironmentConfig } from './environment.ts';
import { logEvent } from './observability.ts';

// Sirviendo peticiones con cuentas, ningún dato de empresa se toca sin empresa activa validada.
setStrictTenantContext(true);
const appEnv = assertEnvironmentConfig(process.env);

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');

const port = Number(process.env.PORT ?? 3000);
// Por defecto solo escucha en local. Hay login, pero Brandium no incluye HTTPS: para exponerlo, ponlo detrás de un proxy con TLS.
const host = process.env.HOST ?? '127.0.0.1';

const data = await openDataLayer(process.env, { sqlitePath: resolve(root, 'data', 'brandium.db') });
if (data.notice) console.log(data.notice);
const repo = data.repo;
const service = new KitchenService({ repo });
const purchasing = new PurchasingService({ repo, locations: data.locations });
const finance = new FinanceService({ repo, locations: data.locations });
const reports = new ReportsService({ kitchen: service, purchasing, finance, locations: data.locations });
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
  countPendingInvitations: async (tenantId) => {
    const now = Date.now();
    return (await data.store.listInvitations(tenantId))
      .filter((i) => i.status === 'pending' && new Date(i.expiresAt).getTime() > now)
      .length;
  },
  listOwnedTenantIds: async (userId) =>
    (await data.store.listMembershipsForUser(userId))
      .filter((m) => m.role === 'owner')
      .map((m) => m.tenant.id),
});
// 2FA TOTP: la clave que cifra los secretos en reposo vive solo en el entorno
// (BRANDIUM_2FA_ENCRYPTION_KEY, 32 bytes base64/hex). Sin ella el 2FA no se
// puede activar; una clave presente pero inválida impide arrancar.
let twoFactorKey;
try {
  twoFactorKey = twoFactorKeyFromEnv(process.env);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}
console.log(twoFactorKey
  ? 'Verificación en dos pasos (2FA): disponible para activar en Mi cuenta.'
  : 'Verificación en dos pasos (2FA): sin configurar (falta BRANDIUM_2FA_ENCRYPTION_KEY; no se puede activar). Ver docs/AUTH.md.');
const settings = new SettingsService(data.store);
const audit = new AuditService(data.store);
const auth = new AuthService({
    store: data.store, mailer: mail.mailer, appBaseUrl: mail.appBaseUrl,
    twoFactorEncryptionKey: twoFactorKey,
    assertCanAddMember: (tenantId, opts) => billing.assertCanAddMember(tenantId, opts),
    assertCanCreateLocation: (userId) => billing.assertCanCreateLocation(userId),
  });
const deposits = new DepositsService({ store: data.deposits, locations: data.locations, suppliers: repo });
const locations = new LocationsService({
  store: data.locations, sales: data.sales, repo, deposits: data.deposits,
  assertCanAddLocation: (tenantId, activeCount) => billing.assertCanAddLocation(tenantId, activeCount),
});
const supplierDirectory = new SupplierDirectoryService({ store: data.supplierDirectory, suppliers: repo });
const experience = new ExperienceService({ store: data.store, settings, kitchen: service, purchasing, finance, audit, billing, deposits });
const salesService = new SalesService({ sales: data.sales, locations: data.locations, repo, kitchen: service });
// Informes programados: correo solo si hay proveedor real (mailerFromEnv);
// sin él, los informes quedan en el historial para descargar.
const scheduledReports = new ScheduledReportsService({
  store: data.scheduledReports, reports, locations: data.locations, mailer: mail.mailer,
});
const admin = {
  auth,
  settings,
  audit,
  experience,
  backup: data.backup,
  billing,
  readiness: () => data.ping(),
  ...(process.env.METRICS_TOKEN ? { metricsToken: process.env.METRICS_TOKEN } : {}),
  beta: new BetaService({ beta: data.beta, store: data.store, repo, experience, billing }),
  sales: salesService,
  scheduledReports,
  deposits,
  locations,
  supplierDirectory,
  // Sin proveedor OCR configurado: el estado es honesto («OCR no configurado»).
  smartImport: new SmartImportService({
    repo, locations: data.locations, store: data.smartImport, salesStore: data.sales,
    sales: salesService,
    kitchen: service, purchasing, settings,
  }),
  privacy: new PrivacyService({
    store: data.store, privacy: data.privacy, repo, settings, billing: data.billing, locations: data.locations,
    sales: data.sales, scheduledReports: data.scheduledReports, deposits: data.deposits, supplierDirectory: data.supplierDirectory,
    smartImport: data.smartImport, beta: data.beta,
    confirmPassword: (userId, password) => auth.confirmPassword(userId, password),
  }),
};
const server = createApp(service, resolve(root, 'web'), purchasing, finance, reports, advisor, admin);

// Temporizador de informes programados: cada minuto genera los vencidos de
// cada empresa en su contexto (RLS). Sin worker externo; si el servidor está
// parado, al volver se genera solo el vencimiento más reciente de cada una.
const reportsTimer = setInterval(() => {
  scheduledReports.runDueAllTenants().catch((err) => {
    console.error('[informes programados]', err instanceof Error ? err.message : err);
  });
}, 60_000);
reportsTimer.unref();

// Worker de notificaciones: genera los avisos de hechos reales (stock por
// local, fianzas, Food Cost…) de cada empresa activa en su contexto RLS,
// sin depender de consultar la pantalla. Intervalo configurable
// (BRANDIUM_NOTIFICATIONS_INTERVAL_MS, defecto 5 min, 0 = apagado); una
// configuración inválida impide arrancar. El dedupe evita duplicados entre
// pasadas e instancias; cada pasada deja un log estructurado sin secretos.
let notificationsIntervalMs;
try {
  notificationsIntervalMs = notificationsIntervalFromEnv(process.env);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}
const notificationsWorker = new NotificationsWorker({
  intervalMs: notificationsIntervalMs,
  log: logEvent,
  runPass: () => experience.syncNotificationsAllTenants((tenantId, err) => {
    logEvent('warn', 'notifications_worker_tenant_error', {
      tenantId, error: err instanceof Error ? err.message : 'error desconocido',
    });
  }),
});
console.log(notificationsWorker.enabled
  ? `Notificaciones: worker en segundo plano cada ${Math.round(notificationsIntervalMs / 1000)} s.`
  : 'Notificaciones: worker apagado (BRANDIUM_NOTIFICATIONS_INTERVAL_MS=0); nacen al consultar.');
notificationsWorker.start();

server.listen(port, host, () => {
  logEvent('info', 'server_started', { appEnv, host, port, db: data.describe });
});

// Apagado controlado: deja de aceptar, espera a las peticiones en curso y
// fuerza la salida a los 10 s para no quedar bloqueado (S7).
let shuttingDown = false;
function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  logEvent('info', 'server_shutdown', { signal });
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  clearInterval(reportsTimer);
  server.close(() => {
    // Parada limpia del worker: espera su pasada en curso antes de cerrar la BD.
    notificationsWorker.stop()
      .catch(() => undefined)
      .then(() => data.close())
      .finally(() => process.exit(0));
  });
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
