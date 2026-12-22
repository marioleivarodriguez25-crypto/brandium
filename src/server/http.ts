import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import type { KitchenService } from '../services/kitchenService.ts';
import type { PurchasingService } from '../services/purchasingService.ts';
import type { FinanceService } from '../services/financeService.ts';
import type { AdvisorService } from '../services/advisorService.ts';
import { REPORT_IDS, reportFilename, type ReportsService } from '../services/reportsService.ts';
import { reportToCsv } from '../services/reportCsv.ts';
import { reportToPdf } from '../services/reportPdf.ts';
import type { ServiceResult } from '../services/result.ts';
import type { AuthContext, AuthService } from '../services/authService.ts';
import type { AuditService } from '../services/auditService.ts';
import type { SettingsService } from '../services/settingsService.ts';
import type { BackupPort } from '../services/backupService.ts';
import type { BillingService } from '../services/billingService.ts';
import type { ExperienceService } from '../services/experienceService.ts';
import { buildZip, exportFiles, toCsv, EXPORT_CSV_SECTIONS, type PrivacyService } from '../services/privacyService.ts';
import type { BetaService } from '../services/betaService.ts';
import type { SalesService } from '../services/salesService.ts';
import type { SmartImportService } from '../services/smartImportService.ts';
import type { ScheduledReportsService } from '../services/scheduledReportsService.ts';
import type { DepositsService } from '../services/depositsService.ts';
import type { LocationsService } from '../services/locationsService.ts';
import type { SupplierDirectoryService } from '../services/supplierDirectoryService.ts';
import { isSmartImportKind } from '../imports/definitions.ts';
import { StripeApiError } from '../billing/stripeClient.ts';
import { MAX_RESTORE_BYTES } from '../services/backupService.ts';
import { canAccess, isReadOnlyPost, requiredPermission } from './permissions.ts';
import { runWithTenant } from '../tenancy/context.ts';
import { DEFAULT_TENANT_ID } from '../shared/tenancy.ts';
import { describeRequest } from './auditLabels.ts';
import { logEvent, metrics } from './observability.ts';

/** Servicios de cuentas y administración (Fase 7). Si no se pasan, la API funciona sin autenticación (solo pruebas). */
export interface AdminServices {
  auth: AuthService;
  settings: SettingsService;
  audit: AuditService;
  backup: BackupPort;
  /** Facturación Stripe (S4). Sin él no hay rutas /api/billing (solo pruebas antiguas). */
  billing?: BillingService;
  /** Experiencia SaaS (S5): onboarding, dashboard agregado y notificaciones. */
  experience?: ExperienceService;
  /** Centro de privacidad RGPD (S6): documentos, derechos, cookies, incidentes, exportación. */
  privacy?: PrivacyService;
  /** Beta privada (S8): feedback por empresa y métricas internas de activación. */
  beta?: BetaService;
  /** Brandium Sales: ventas, importación CSV/Excel y rentabilidad por plato. */
  sales?: SalesService;
  /** Importación Inteligente: CSV/Excel por tipo, asistente inicial y facturas/OCR. */
  smartImport?: SmartImportService;
  /** Informes programados: programaciones, historial y descarga. */
  scheduledReports?: ScheduledReportsService;
  /** Fianzas: depósitos inmovilizados por empresa. */
  deposits?: DepositsService;
  /** Locales (multilocal): CRUD y comparativa por periodo. */
  locations?: LocationsService;
  /** Directorio de proveedores (Descubrir): fichas verificadas y propuestas. */
  supplierDirectory?: SupplierDirectoryService;
  /** S7: readiness (BD disponible) y token de métricas. Sin token, /api/metrics responde 404. */
  readiness?: () => Promise<boolean>;
  metricsToken?: string;
}

const COOKIE = 'brandium_session';
const CSRF_COOKIE = 'brandium_csrf';

const MAX_BODY_BYTES = 256 * 1024;
const ID_PATTERN = /^[0-9a-f-]{36}$/;

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.txt': 'text/plain; charset=utf-8',
};

const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
};

class HttpError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function securityHeaders(req?: IncomingMessage): Record<string, string> {
  const secure = req ? isSecure(req) : isProduction();
  return secure
    ? { ...SECURITY_HEADERS, 'Strict-Transport-Security': 'max-age=31536000; includeSubDomains' }
    : SECURITY_HEADERS;
}

function sendJson(res: ServerResponse, status: number, body: unknown, extra: Record<string, string | string[]> = {}, req?: IncomingMessage): void {
  const payload = status === 204 ? '' : JSON.stringify(body);
  res.writeHead(status, {
    ...securityHeaders(req),
    ...extra,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

function sendResult<T>(res: ServerResponse, result: ServiceResult<T>, successStatus = 200): void {
  if (result.ok) {
    if (successStatus === 204) return sendJson(res, 204, null);
    return sendJson(res, successStatus, result.value);
  }
  sendJson(res, result.status, { error: result.error, code: result.code, errors: result.errors, recipes: result.recipes, items: result.items });
}

async function readJson(req: IncomingMessage, optional = false, maxBytes = MAX_BODY_BYTES): Promise<unknown> {
  const type = req.headers['content-type'] ?? '';
  if (optional && !type && (req.headers['content-length'] ?? '0') === '0') return undefined; // cuerpo vacío permitido
  if (!type.toLowerCase().startsWith('application/json')) throw new HttpError(415, 'Se esperaba Content-Type: application/json');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) throw new HttpError(413, 'Cuerpo de la petición demasiado grande');
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'JSON no válido');
  }
}

async function readRaw(req: IncomingMessage, max: number): Promise<Buffer> {
  const type = (req.headers['content-type'] ?? '').toLowerCase();
  if (!type.startsWith('application/octet-stream')) throw new HttpError(415, 'Se esperaba Content-Type: application/octet-stream');
  const declared = Number(req.headers['content-length'] ?? '0');
  if (declared > max) throw new HttpError(413, 'Fichero demasiado grande');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > max) throw new HttpError(413, 'Fichero demasiado grande');
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

const MAX_WEBHOOK_BYTES = 1024 * 1024;

/** Cuerpo crudo sin parsear: la firma del webhook de Stripe se verifica sobre estos bytes. */
async function readRawBody(req: IncomingMessage, max: number): Promise<Buffer> {
  const declared = Number(req.headers['content-length'] ?? '0');
  if (declared > max) throw new HttpError(413, 'Cuerpo de la petición demasiado grande');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > max) throw new HttpError(413, 'Cuerpo de la petición demasiado grande');
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

function readCookie(req: IncomingMessage, name: string): string | null {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

// La demo ejecuta esta misma capa en el navegador, donde no existe `process`:
// toda lectura de entorno pasa por aquí y devuelve undefined fuera de Node.
const envValue = (name: string): string | undefined =>
  typeof process !== 'undefined' ? process.env?.[name] : undefined;

const isProduction = (): boolean => envValue('NODE_ENV') === 'production';

/**
 * ¿La cookie debe llevar Secure? En producción SIEMPRE, aunque el socket local no sea
 * TLS: se asume un proxy con HTTPS delante (ver docs/AUTH.md); sin él, el navegador
 * no enviaría la cookie por HTTP y el login no funcionaría, que es lo seguro.
 * Fuera de producción, Secure si la petición llegó por HTTPS (directa o vía proxy).
 */
const isSecure = (req: IncomingMessage): boolean =>
  isProduction()
  || Boolean((req.socket as { encrypted?: boolean }).encrypted)
  || req.headers['x-forwarded-proto'] === 'https';

function sessionCookie(req: IncomingMessage, token: string, maxAgeSec: number): string {
  return `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSec}${isSecure(req) ? '; Secure' : ''}`;
}
const clearCookie = (req: IncomingMessage): string => `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${isSecure(req) ? '; Secure' : ''}`;

/**
 * CSRF (S3): cookie legible por JS (sin HttpOnly) + cabecera `x-csrf-token` obligatoria
 * en mutaciones autenticadas (double-submit). Un sitio ajeno no puede leer la cookie
 * ni poner la cabecera; se suma a SameSite=Strict y a la comprobación de Origin.
 */
const newCsrfToken = (): string => randomBytes(32).toString('base64url');
function csrfCookie(req: IncomingMessage, token: string, maxAgeSec: number): string {
  return `${CSRF_COOKIE}=${token}; SameSite=Strict; Path=/; Max-Age=${maxAgeSec}${isSecure(req) ? '; Secure' : ''}`;
}
const clearCsrfCookie = (req: IncomingMessage): string =>
  `${CSRF_COOKIE}=; SameSite=Strict; Path=/; Max-Age=0${isSecure(req) ? '; Secure' : ''}`;

function assertCsrf(req: IncomingMessage): void {
  const cookie = readCookie(req, CSRF_COOKIE);
  const header = req.headers['x-csrf-token'];
  const ok = typeof header === 'string' && cookie !== null && header.length === cookie.length
    && timingSafeEqual(Buffer.from(header), Buffer.from(cookie));
  if (!ok) throw new HttpError(403, 'Falta el token CSRF o no es válido. Recarga la página.', 'csrf');
}

/** Rechaza peticiones que modifican datos desde otro origen (defensa frente a CSRF). */
function assertSameOrigin(req: IncomingMessage): void {
  const origin = req.headers.origin;
  if (!origin) return;
  let host: string;
  try {
    host = new URL(origin).host;
  } catch {
    throw new HttpError(403, 'Origen no permitido');
  }
  if (host !== req.headers.host) throw new HttpError(403, 'Origen no permitido');
}

interface Ctx {
  req: IncomingMessage;
  res: ServerResponse;
  id: string;
  query: URLSearchParams;
  /** Usuario autenticado (solo si la aplicación tiene cuentas activadas). */
  auth: AuthContext | null;
  token: string | null;
  ip: string;
}

type Handler = (ctx: Ctx) => Promise<void>;

interface Route {
  method: string;
  segments: string[];
  handler: Handler;
}

interface Services {
  kitchen: KitchenService;
  purchasing: PurchasingService;
  finance?: FinanceService | undefined;
  reports?: ReportsService | undefined;
  advisor?: AdvisorService | undefined;
  admin?: AdminServices | undefined;
}

/** Tabla de rutas. `:id` se valida como UUID. Cualquier ruta que exista con otro método responde 405. */
function buildRoutes({ kitchen, purchasing, finance, reports, advisor, admin }: Services): Route[] {
  const routes: Route[] = [];
  const add = (method: string, path: string, handler: Handler): void => {
    routes.push({ method, segments: path.split('/').filter(Boolean), handler });
  };
  const json = (ctx: Ctx, status: number, body: unknown) => sendJson(ctx.res, status, body);

  add('GET', '/api/health', async (c) => json(c, 200, { status: 'ok' })); // liveness: proceso vivo, sin dependencias
  add('GET', '/api/ready', async (c) => { // readiness: listo para tráfico (BD responde)
    let ready = true;
    try { ready = admin?.readiness ? await admin.readiness() : true; } catch { ready = false; }
    return json(c, ready ? 200 : 503, { status: ready ? 'ready' : 'not_ready' });
  });
  add('GET', '/api/metrics', async (c) => {
    const expected = admin?.metricsToken;
    const given = c.req.headers['x-metrics-token'];
    if (!expected || typeof given !== 'string' || given.length !== expected.length
      || !timingSafeEqual(Buffer.from(given), Buffer.from(expected))) {
      throw new HttpError(404, 'Ruta no encontrada');
    }
    return json(c, 200, metrics.snapshot());
  });
  add('GET', '/api/dashboard', async (c) => {
    const month = c.query.get('month') ?? undefined;
    const monthsRaw = c.query.get('months');
    const months = monthsRaw ? Number(monthsRaw) : undefined;
    if (months !== undefined && (!Number.isInteger(months) || months < 2 || months > 24)) {
      throw new HttpError(400, 'El número de meses debe estar entre 2 y 24');
    }
    if (admin?.experience && c.auth) {
      return sendResult(c.res, await admin.experience.dashboard(
        { tenantId: c.auth.tenant.id, userId: c.auth.user.id, role: c.auth.tenantRole },
        { ...(month ? { month } : {}), ...(months ? { months } : {}) },
      ));
    }
    return json(c, 200, { ...(await kitchen.dashboard()), ...(await purchasing.dashboardExtras()) });
  });
  add('POST', '/api/demo', async (c) => sendResult(c.res, await kitchen.loadDemoData(), 201));
  add('DELETE', '/api/demo', async (c) => sendResult(c.res, await kitchen.deleteDemoData()));

  // Cocina
  add('GET', '/api/ingredients', async (c) => json(c, 200, await kitchen.listIngredients()));
  add('POST', '/api/ingredients', async (c) => sendResult(c.res, await kitchen.createIngredient(await readJson(c.req)), 201));
  add('PUT', '/api/ingredients/:id', async (c) => sendResult(c.res, await kitchen.updateIngredient(c.id, await readJson(c.req))));
  add('DELETE', '/api/ingredients/:id', async (c) => sendResult(c.res, await kitchen.deleteIngredient(c.id), 204));
  add('GET', '/api/ingredients/:id/history', async (c) => sendResult(c.res, await kitchen.priceHistory(c.id)));
  add('GET', '/api/recipes', async (c) => json(c, 200, await kitchen.listRecipes()));
  add('GET', '/api/recipes/:id', async (c) => sendResult(c.res, await kitchen.getRecipe(c.id)));
  add('POST', '/api/recipes', async (c) => sendResult(c.res, await kitchen.createRecipe(await readJson(c.req)), 201));
  add('PUT', '/api/recipes/:id', async (c) => sendResult(c.res, await kitchen.updateRecipe(c.id, await readJson(c.req))));
  add('DELETE', '/api/recipes/:id', async (c) => sendResult(c.res, await kitchen.deleteRecipe(c.id), 204));


  if (admin) {
    const { auth, settings, audit, backup } = admin;
    const who = (c: Ctx) => c.auth?.user ?? null;
    const sessionResult = async (c: Ctx, result: Awaited<ReturnType<AuthService['login']>>, action: string, status: number) => {
      if (!result.ok) return sendResult(c.res, result);
      const tenantId = result.value.tenant?.id ?? DEFAULT_TENANT_ID;
      await runWithTenant({ tenantId, userId: result.value.user.id, role: 'owner' },
        () => audit.record({ user: result.value.user, action }));
      sendJson(c.res, status, { user: result.value.user, tenant: result.value.tenant, memberships: result.value.memberships },
        { 'Set-Cookie': [sessionCookie(c.req, result.value.token, result.value.maxAgeSec),
          csrfCookie(c.req, newCsrfToken(), result.value.maxAgeSec)] });
    };

    add('GET', '/api/auth/status', async (c) => {
      const body = {
        authEnabled: true, setupRequired: await auth.setupRequired(), user: c.auth?.user ?? null,
        tenant: c.auth?.tenant ?? null, tenantRole: c.auth?.tenantRole ?? null, memberships: c.auth?.memberships ?? [],
      };
      // Con sesión, se (re)emite la cookie CSRF: así una pestaña recargada siempre puede mutar.
      if (c.auth) sendJson(c.res, 200, body, { 'Set-Cookie': csrfCookie(c.req, newCsrfToken(), 12 * 60 * 60) });
      else json(c, 200, body);
    });
    add('POST', '/api/auth/setup', async (c) => sessionResult(c, await auth.setup(await readJson(c.req), c.ip), 'Alta del propietario', 201));
    // Registro público y recuperación (S3): sin sesión hasta verificar el correo.
    add('POST', '/api/auth/register', async (c) => sendResult(c.res, await auth.register(await readJson(c.req), c.ip), 201));
    add('POST', '/api/auth/verify-email', async (c) => sendResult(c.res, await auth.verifyEmail(await readJson(c.req))));
    add('POST', '/api/auth/resend-verification', async (c) => sendResult(c.res, await auth.resendVerification(await readJson(c.req), c.ip)));
    add('POST', '/api/auth/forgot-password', async (c) => sendResult(c.res, await auth.requestPasswordReset(await readJson(c.req), c.ip)));
    add('POST', '/api/auth/reset-password', async (c) => sendResult(c.res, await auth.resetPasswordWithToken(await readJson(c.req))));
    add('POST', '/api/auth/login', async (c) => {
      const body = await readJson(c.req);
      // Rotación: si la petición traía una sesión, deja de valer al entrar.
      const result = await auth.login(body, c.ip, c.token);
      if (!result.ok && result.status === 401) {
        const email = typeof (body as { email?: unknown } | null)?.email === 'string' ? ((body as { email: string }).email).slice(0, 80) : '';
        await runWithTenant({ tenantId: DEFAULT_TENANT_ID, userId: null, role: 'employee' },
          () => audit.record({ user: null, userName: 'Sin identificar', action: 'Intento de acceso fallido', detail: email }));
      }
      return sessionResult(c, result, 'Inicio de sesión', 200);
    });
    add('POST', '/api/auth/logout', async (c) => {
      await auth.logout(c.token);
      await audit.record({ user: who(c), action: 'Cierre de sesión' });
      sendJson(c.res, 200, { ok: true }, { 'Set-Cookie': [clearCookie(c.req), clearCsrfCookie(c.req)] });
    });
    add('POST', '/api/auth/logout-all', async (c) => {
      const result = await auth.logoutAll(c.auth!.user.id);
      await audit.record({ user: who(c), action: 'Cierre de todas las sesiones' });
      if (!result.ok) return sendResult(c.res, result);
      sendJson(c.res, 200, { ok: true }, { 'Set-Cookie': [clearCookie(c.req), clearCsrfCookie(c.req)] });
    });
    // Verificación en dos pasos (2FA TOTP): cualquier usuario autenticado sobre
    // su propia cuenta (permiso 'authenticated' de /api/auth/*). La auditoría
    // registra solo la acción: ni el secreto ni los códigos van al registro.
    add('GET', '/api/auth/two-factor', async (c) =>
      json(c, 200, await auth.twoFactorStatus(c.auth as AuthContext)));
    add('POST', '/api/auth/two-factor/setup', async (c) =>
      sendResult(c.res, await auth.beginTwoFactorSetup(c.auth as AuthContext, await readJson(c.req), c.ip)));
    add('POST', '/api/auth/two-factor/confirm', async (c) => {
      const result = await auth.confirmTwoFactorSetup(c.auth as AuthContext, await readJson(c.req), c.ip);
      if (result.ok) await audit.record({ user: who(c), action: 'Activar verificación en dos pasos (2FA)' });
      return sendResult(c.res, result);
    });
    add('POST', '/api/auth/two-factor/disable', async (c) => {
      const result = await auth.disableTwoFactor(c.auth as AuthContext, await readJson(c.req), c.ip);
      if (result.ok) await audit.record({ user: who(c), action: 'Desactivar verificación en dos pasos (2FA)' });
      return sendResult(c.res, result);
    });
    add('POST', '/api/auth/two-factor/recovery-codes', async (c) => {
      const result = await auth.regenerateRecoveryCodes(c.auth as AuthContext, await readJson(c.req), c.ip);
      if (result.ok) await audit.record({ user: who(c), action: 'Regenerar códigos de recuperación 2FA' });
      return sendResult(c.res, result);
    });
    add('GET', '/api/auth/sessions', async (c) => json(c, 200, await auth.listSessions(c.auth as AuthContext)));
    add('DELETE', '/api/auth/sessions/:id', async (c) => sendResult(c.res, await auth.revokeSession(c.auth as AuthContext, c.id)));
    add('POST', '/api/auth/password', async (c) => {
      const result = await auth.changeOwnPassword(c.auth as AuthContext, await readJson(c.req));
      if (!result.ok) return sendResult(c.res, result);
      // La sesión rota: cookie nueva (el token nunca va en el cuerpo de la respuesta).
      sendJson(c.res, 200, { ok: true }, {
        'Set-Cookie': [sessionCookie(c.req, result.value.token, result.value.maxAgeSec),
          csrfCookie(c.req, newCsrfToken(), result.value.maxAgeSec)],
      });
    });

    add('GET', '/api/settings', async (c) => json(c, 200, await settings.get()));
    add('PUT', '/api/settings', async (c) => sendResult(c.res, await settings.update(await readJson(c.req))));

    // Experiencia SaaS (S5)
    if (admin.experience) {
      const experience = admin.experience;
      const ectx = (c: Ctx) => ({ tenantId: c.auth!.tenant.id, userId: c.auth!.user.id, role: c.auth!.tenantRole });
      add('GET', '/api/onboarding', async (c) => json(c, 200, await experience.onboarding()));
      add('PUT', '/api/onboarding', async (c) => sendResult(c.res, await experience.saveOnboardingStep(ectx(c), await readJson(c.req))));
      add('GET', '/api/notifications', async (c) => {
        const limit = c.query.get('limit');
        if (limit && !/^\d{1,3}$/.test(limit)) throw new HttpError(400, 'Parámetros no válidos');
        json(c, 200, await experience.listNotifications(ectx(c), limit ? Number(limit) : 50));
      });
      add('POST', '/api/notifications/read-all', async (c) => json(c, 200, await experience.markAllRead()));
      add('POST', '/api/notifications/:id/read', async (c) => sendResult(c.res, await experience.markRead(c.id)));
    }
    add('PUT', '/api/auth/profile', async (c) => {
      const body = (await readJson(c.req)) as { name?: unknown } | null;
      // Solo el nombre: rol y estado nunca se cambian desde el perfil propio.
      sendResult(c.res, await auth.updateUser(c.auth!.user.id, { name: body?.name }, c.auth!.user.id));
    });
    add('POST', '/api/account/close', async (c) => {
      const body = (await readJson(c.req)) as { confirmName?: unknown } | null;
      const businessName = (await settings.get()).businessName;
      if (typeof body?.confirmName !== 'string'
        || ![c.auth!.tenant.name, businessName].includes(body.confirmName.trim())) {
        return json(c, 400, { error: 'Escribe el nombre exacto de la empresa para confirmar el cierre', code: 'confirm_name' });
      }
      const result = await auth.tenants.updateActive(
        { tenantId: c.auth!.tenant.id, userId: c.auth!.user.id, role: c.auth!.tenantRole },
        { status: 'suspended' },
      );
      if (!result.ok) return sendResult(c.res, result);
      await auth.logoutAll(c.auth!.user.id);
      await audit.record({ user: who(c), action: 'Cierre de la empresa', detail: c.auth!.tenant.name });
      sendJson(c.res, 200, { ok: true, status: 'suspended' },
        { 'Set-Cookie': [clearCookie(c.req), clearCsrfCookie(c.req)] });
    });

    add('GET', '/api/users', async (c) => json(c, 200, await auth.listUsers()));
    add('POST', '/api/users', async (c) => sendResult(c.res, await auth.createUser(await readJson(c.req), { tenantId: c.auth!.tenant.id, userId: c.auth!.user.id, role: c.auth!.tenantRole }), 201));
    add('PUT', '/api/users/:id', async (c) => sendResult(c.res, await auth.updateUser(c.id, await readJson(c.req), c.auth!.user.id)));
    add('POST', '/api/users/:id/password', async (c) => sendResult(c.res, await auth.resetPassword(c.id, await readJson(c.req))));

    // Empresas (S2): la activa sale de la sesión validada, nunca de un id suelto del cliente.
    const tctx = (c: Ctx) => ({ tenantId: c.auth!.tenant.id, userId: c.auth!.user.id, role: c.auth!.tenantRole });
    add('GET', '/api/tenants', async (c) => json(c, 200, {
      tenant: c.auth!.tenant, tenantRole: c.auth!.tenantRole, memberships: await auth.tenants.listMine(c.auth!.user.id),
    }));
    add('POST', '/api/tenants', async (c) => sendResult(c.res, await auth.tenants.create(c.auth!.user, await readJson(c.req)), 201));
    add('POST', '/api/tenants/switch', async (c) => {
      const body = (await readJson(c.req)) as { tenantId?: unknown } | null;
      sendResult(c.res, await auth.tenants.switchTenant(c.auth!.sessionId, c.auth!.user.id, body?.tenantId));
    });
    add('GET', '/api/tenants/current', async (c) => json(c, 200, { tenant: c.auth!.tenant, tenantRole: c.auth!.tenantRole }));
    add('PUT', '/api/tenants/current', async (c) => sendResult(c.res, await auth.tenants.updateActive(tctx(c), await readJson(c.req))));
    add('GET', '/api/tenants/current/members', async (c) => sendResult(c.res, await auth.tenants.members(tctx(c))));
    add('PUT', '/api/tenants/current/members/:id', async (c) => sendResult(c.res, await auth.tenants.changeMemberRole(tctx(c), c.id, await readJson(c.req))));
    add('DELETE', '/api/tenants/current/members/:id', async (c) => sendResult(c.res, await auth.tenants.removeMember(tctx(c), c.id)));
    add('GET', '/api/tenants/current/invitations', async (c) => sendResult(c.res, await auth.tenants.invitations(tctx(c))));
    add('POST', '/api/tenants/current/invitations', async (c) => sendResult(c.res, await auth.tenants.invite(tctx(c), await readJson(c.req)), 201));
    add('DELETE', '/api/tenants/current/invitations/:id', async (c) => sendResult(c.res, await auth.tenants.revokeInvitation(tctx(c), c.id)));
    add('POST', '/api/invitations/accept', async (c) => sendResult(c.res, await auth.tenants.acceptInvitation(c.auth!.user, await readJson(c.req))));

    add('GET', '/api/audit', async (c) => {
      const q = c.query;
      const before = q.get('before');
      const limit = q.get('limit');
      const userId = q.get('userId');
      if (userId && !ID_PATTERN.test(userId)) throw new HttpError(400, 'Usuario no válido');
      if ((before && !/^\d{1,12}$/.test(before)) || (limit && !/^\d{1,4}$/.test(limit))) throw new HttpError(400, 'Parámetros no válidos');
      json(c, 200, await audit.list({
        ...(limit ? { limit: Number(limit) } : {}), ...(before ? { beforeId: Number(before) } : {}),
        ...(userId ? { userId } : {}), ...(q.get('q') ? { q: q.get('q') as string } : {}),
      }));
    });

    add('GET', '/api/backup/status', async (c) => json(c, 200, backup.status()));
    add('GET', '/api/backup', async (c) => {
      if (!backup.status().downloadAvailable) return json(c, 409, { error: 'La descarga de copias no está disponible con esta base de datos.' });
      const file = await backup.createBackup();
      await audit.record({ user: who(c), action: 'Descargar copia de seguridad', entity: 'copia de seguridad', detail: file.filename });
      c.res.writeHead(200, {
        ...SECURITY_HEADERS, 'Content-Type': 'application/octet-stream', 'Content-Length': String(file.data.length),
        'Content-Disposition': `attachment; filename="${file.filename}"`, 'Cache-Control': 'no-store',
      });
      c.res.end(file.data);
    });
    add('POST', '/api/restore', async (c) => sendResult(c.res, await backup.stageRestore(await readRaw(c.req, MAX_RESTORE_BYTES)), 202));
    add('DELETE', '/api/restore', async (c) => sendResult(c.res, backup.cancelRestore()));

    // Facturación y suscripciones (S4). El webhook es público: lo autentica la firma
    // de Stripe sobre el cuerpo crudo, no la sesión ni el CSRF. El pago nunca se
    // confirma por la URL de éxito de Checkout, solo por webhook firmado.
    if (admin.billing) {
      const billing = admin.billing;
      const bctx = (c: Ctx) => ({ tenantId: c.auth!.tenant.id, userId: c.auth!.user.id, role: c.auth!.tenantRole });
      add('GET', '/api/billing', async (c) => sendResult(c.res, await billing.overview(bctx(c))));
      add('GET', '/api/billing/plans', async (c) => json(c, 200, { plans: billing.planViews() }));
      add('POST', '/api/billing/checkout', async (c) =>
        sendResult(c.res, await billing.checkout(bctx(c), c.auth!.user, c.auth!.tenant.name, await readJson(c.req))));
      add('POST', '/api/billing/change-plan', async (c) =>
        sendResult(c.res, await billing.changePlan(bctx(c), await readJson(c.req))));
      add('POST', '/api/billing/portal', async (c) => sendResult(c.res, await billing.portal(bctx(c))));
      add('POST', '/api/billing/cancel', async (c) => sendResult(c.res, await billing.cancel(bctx(c))));
      add('POST', '/api/billing/reactivate', async (c) => sendResult(c.res, await billing.reactivate(bctx(c))));
      add('POST', '/api/billing/trial', async (c) =>
        sendResult(c.res, await billing.startTrial(bctx(c), c.auth!.user, await readJson(c.req, true))));
      add('GET', '/api/billing/invoices', async (c) => sendResult(c.res, await billing.invoices(bctx(c))));
      add('GET', '/api/billing/payment-methods', async (c) => sendResult(c.res, await billing.paymentMethods(bctx(c))));
      add('POST', '/api/billing/webhook', async (c) => {
        const raw = await readRawBody(c.req, MAX_WEBHOOK_BYTES);
        const signature = c.req.headers['stripe-signature'];
        try {
          const result = await billing.handleWebhook(raw, typeof signature === 'string' ? signature : undefined);
          json(c, 200, { received: true, outcome: result.outcome });
        } catch (err) {
          if (err instanceof StripeApiError && err.code === 'invalid_signature') {
            return json(c, 400, { error: 'Firma de webhook no válida', code: 'invalid_signature' });
          }
          if (err instanceof StripeApiError) {
            return json(c, 503, { error: err.message, code: err.code ?? 'stripe_error' });
          }
          // Error interno procesando: 500 para que Stripe reintente (es idempotente).
          console.error('[billing] error procesando webhook:', err instanceof Error ? err.message : err);
          return json(c, 500, { error: 'Error procesando el webhook' });
        }
      });
    }

    // Beta privada (S8): feedback del piloto dentro de su empresa y métricas
    // internas de activación. Sin registro de prospectos ni métricas globales:
    // exigirían un rol de plataforma que aún no existe (docs/BETA.md).
    if (admin.beta) {
      const beta = admin.beta;
      const bctx2 = (c: Ctx) => ({ tenantId: c.auth!.tenant.id, userId: c.auth!.user.id, role: c.auth!.tenantRole });
      add('GET', '/api/beta/feedback', async (c) => json(c, 200, await beta.listFeedback(bctx2(c))));
      add('POST', '/api/beta/feedback', async (c) =>
        sendResult(c.res, await beta.createFeedback(bctx2(c), await readJson(c.req)), 201));
      add('PUT', '/api/beta/feedback/:id', async (c) =>
        sendResult(c.res, await beta.updateFeedback(bctx2(c), c.id, await readJson(c.req))));
      add('GET', '/api/beta/metrics', async (c) => json(c, 200, await beta.metrics(bctx2(c))));
    }

    // Brandium Sales: ventas/devoluciones, importación del TPV (CSV/Excel con
    // vista previa) y rentabilidad con coste histórico. Los segmentos fijos
    // van antes que :id para que nunca choquen. Permisos en permissions.ts:
    // lectura business:read, escritura business:write.
    if (admin.sales) {
      const sales = admin.sales;
      const sctx = (c: Ctx) => ({ tenantId: c.auth!.tenant.id, userId: c.auth!.user.id, role: c.auth!.tenantRole });
      const rangeParams = (c: Ctx) => ({
        ...(c.query.get('from') ? { from: c.query.get('from') as string } : {}),
        ...(c.query.get('to') ? { to: c.query.get('to') as string } : {}),
        ...(c.query.get('groupBy') ? { groupBy: c.query.get('groupBy') as string } : {}),
        ...(c.query.get('locationId') ? { locationId: c.query.get('locationId') as string } : {}),
      });
      add('GET', '/api/sales', async (c) => {
        const q = c.query;
        const limit = q.get('limit');
        const offset = q.get('offset');
        if ((limit && !/^\d{1,5}$/.test(limit)) || (offset && !/^\d{1,7}$/.test(offset))) {
          throw new HttpError(400, 'Paginación no válida');
        }
        sendResult(c.res, await sales.list(sctx(c), {
          ...(q.get('from') ? { from: q.get('from') as string } : {}),
          ...(q.get('to') ? { to: q.get('to') as string } : {}),
          ...(q.get('recipeId') ? { recipeId: q.get('recipeId') as string } : {}),
          ...(q.get('pending') === 'true' || q.get('pending') === '1' ? { pending: true } : {}),
          ...(q.get('locationId') ? { locationId: q.get('locationId') as string } : {}),
          ...(q.get('kind') ? { kind: q.get('kind') as string } : {}),
          ...(q.get('source') ? { source: q.get('source') as string } : {}),
          ...(q.get('q') ? { q: q.get('q') as string } : {}),
          ...(limit ? { limit: Number(limit) } : {}),
          ...(offset ? { offset: Number(offset) } : {}),
        }));
      });
      add('POST', '/api/sales', async (c) =>
        sendResult(c.res, await sales.create(sctx(c), await readJson(c.req)), 201));
      add('GET', '/api/sales/summary', async (c) =>
        sendResult(c.res, await sales.summary(sctx(c), rangeParams(c))));
      add('GET', '/api/sales/products', async (c) =>
        sendResult(c.res, await sales.products(sctx(c), rangeParams(c))));
      add('GET', '/api/sales/mappings', async (c) =>
        sendResult(c.res, await sales.mappings(sctx(c))));
      add('PUT', '/api/sales/mappings', async (c) =>
        sendResult(c.res, await sales.putMappings(sctx(c), await readJson(c.req))));
      add('GET', '/api/sales/template.csv', async (c) => {
        c.res.writeHead(200, {
          ...SECURITY_HEADERS, 'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="brandium-ventas-plantilla.csv"',
          'Cache-Control': 'no-store',
        });
        c.res.end(sales.templateCsv());
      });
      add('GET', '/api/sales/template.xlsx', async (c) => {
        const xlsx = sales.templateXlsx();
        c.res.writeHead(200, {
          ...SECURITY_HEADERS,
          'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'Content-Length': String(xlsx.length),
          'Content-Disposition': 'attachment; filename="brandium-ventas-plantilla.xlsx"',
          'Cache-Control': 'no-store',
        });
        c.res.end(xlsx);
      });
      // El fichero viaja en JSON como base64: límite amplio pero acotado (el
      // servicio limita el fichero decodificado a 2 MB y 5000 filas).
      const MAX_IMPORT_BODY = 4 * 1024 * 1024;
      add('POST', '/api/sales/import/preview', async (c) =>
        sendResult(c.res, await sales.importPreview(sctx(c), await readJson(c.req, false, MAX_IMPORT_BODY))));
      add('POST', '/api/sales/import', async (c) =>
        sendResult(c.res, await sales.importSales(sctx(c), await readJson(c.req, false, MAX_IMPORT_BODY))));
      add('GET', '/api/sales/report.csv', async (c) => {
        const type = c.query.get('type') ?? 'sales';
        const result = await sales.report(sctx(c), type, rangeParams(c));
        if (!result.ok) return sendResult(c.res, result);
        c.res.writeHead(200, {
          ...SECURITY_HEADERS, 'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="brandium-ventas-${type}-${result.value.generatedAt.slice(0, 10)}.csv"`,
          'Cache-Control': 'no-store',
        });
        c.res.end(reportToCsv(result.value));
      });
      add('GET', '/api/sales/:id', async (c) =>
        sendResult(c.res, await sales.get(sctx(c), c.id)));
      add('PUT', '/api/sales/:id', async (c) =>
        sendResult(c.res, await sales.update(sctx(c), c.id, await readJson(c.req))));
      add('DELETE', '/api/sales/:id', async (c) =>
        sendResult(c.res, await sales.remove(sctx(c), c.id), 204));
      add('POST', '/api/sales/:id/link', async (c) =>
        sendResult(c.res, await sales.link(sctx(c), c.id, await readJson(c.req))));
      add('GET', '/api/sales/:id/history', async (c) =>
        sendResult(c.res, await sales.historyOf(sctx(c), c.id)));
    }

    // Importación Inteligente: progreso del asistente, plantillas por tipo,
    // análisis con mapeo de columnas, vista previa editable, confirmación
    // transaccional, historial/reversión y facturas por foto (OCR honesto).
    if (admin.smartImport) {
      const smart = admin.smartImport;
      const ictx = (c: Ctx) => ({ tenantId: c.auth!.tenant.id, userId: c.auth!.user.id, role: c.auth!.tenantRole });
      const MAX_SMART_IMPORT_BODY = 4 * 1024 * 1024;
      const MAX_INVOICE_BODY = 16 * 1024 * 1024;
      add('GET', '/api/import', async (c) =>
        sendResult(c.res, await smart.overview(ictx(c))));
      add('GET', '/api/import/jobs', async (c) =>
        sendResult(c.res, await smart.listJobs(ictx(c))));
      add('GET', '/api/import/jobs/:id', async (c) =>
        sendResult(c.res, await smart.getJob(ictx(c), c.id)));
      add('POST', '/api/import/jobs/:id/revert', async (c) =>
        sendResult(c.res, await smart.revert(ictx(c), c.id)));
      add('GET', '/api/import/products', async (c) =>
        sendResult(c.res, await smart.listProducts(ictx(c))));
      add('GET', '/api/import/templates/:file', async (c) => {
        const raw = c.id ?? '';
        const dot = raw.lastIndexOf('.');
        const kind = dot > 0 ? raw.slice(0, dot) : raw;
        const format = dot > 0 ? raw.slice(dot + 1) : '';
        if (!isSmartImportKind(kind) || (format !== 'csv' && format !== 'xlsx')) {
          throw new HttpError(404, 'Plantilla no encontrada');
        }
        if (format === 'csv') {
          c.res.writeHead(200, {
            ...SECURITY_HEADERS, 'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': `attachment; filename="brandium-${kind}-plantilla.csv"`,
            'Cache-Control': 'no-store',
          });
          c.res.end(smart.templateCsv(kind));
          return;
        }
        const xlsx = smart.templateXlsx(kind);
        c.res.writeHead(200, {
          ...SECURITY_HEADERS,
          'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'Content-Length': String(xlsx.length),
          'Content-Disposition': `attachment; filename="brandium-${kind}-plantilla.xlsx"`,
          'Cache-Control': 'no-store',
        });
        c.res.end(xlsx);
      });
      add('POST', '/api/import/preview', async (c) =>
        sendResult(c.res, await smart.preview(ictx(c), await readJson(c.req, false, MAX_SMART_IMPORT_BODY))));
      add('POST', '/api/import/validate', async (c) =>
        sendResult(c.res, await smart.validateEdited(ictx(c), await readJson(c.req, false, MAX_SMART_IMPORT_BODY))));
      add('POST', '/api/import/confirm', async (c) =>
        sendResult(c.res, await smart.confirm(ictx(c), await readJson(c.req, false, MAX_SMART_IMPORT_BODY)), 201));
      add('GET', '/api/import/invoices', async (c) =>
        sendResult(c.res, await smart.listInvoices(ictx(c))));
      add('POST', '/api/import/invoices', async (c) =>
        sendResult(c.res, await smart.uploadInvoice(ictx(c), await readJson(c.req, false, MAX_INVOICE_BODY)), 201));
      add('GET', '/api/import/invoices/:id', async (c) =>
        sendResult(c.res, await smart.getInvoice(ictx(c), c.id)));
      add('PUT', '/api/import/invoices/:id/review', async (c) =>
        sendResult(c.res, await smart.reviewInvoice(ictx(c), c.id, await readJson(c.req, false, MAX_SMART_IMPORT_BODY))));
      add('POST', '/api/import/invoices/:id/confirm', async (c) =>
        sendResult(c.res, await smart.confirmInvoice(ictx(c), c.id, await readJson(c.req, true))));
    }

    // Informes programados: programaciones por empresa, historial con
    // snapshot y descarga CSV/PDF. Al consultar se generan los vencidos.
    if (admin.scheduledReports) {
      const scheduled = admin.scheduledReports;
      const rctx = (c: Ctx) => ({ tenantId: c.auth!.tenant.id, userId: c.auth!.user.id, role: c.auth!.tenantRole });
      add('GET', '/api/reports/schedules', async (c) =>
        json(c, 200, await scheduled.overview(rctx(c))));
      add('POST', '/api/reports/schedules', async (c) =>
        sendResult(c.res, await scheduled.create(rctx(c), await readJson(c.req)), 201));
      add('PUT', '/api/reports/schedules/:id', async (c) =>
        sendResult(c.res, await scheduled.update(rctx(c), c.id, await readJson(c.req))));
      add('DELETE', '/api/reports/schedules/:id', async (c) =>
        sendResult(c.res, await scheduled.remove(rctx(c), c.id), 204));
      add('POST', '/api/reports/schedules/:id/run', async (c) =>
        sendResult(c.res, await scheduled.runNow(rctx(c), c.id), 201));
      add('GET', '/api/reports/runs/:id/download', async (c) => {
        const result = await scheduled.download(c.id);
        if (!result.ok) return sendResult(c.res, result);
        c.res.writeHead(200, {
          ...SECURITY_HEADERS, 'Content-Type': result.value.contentType,
          'Content-Length': String(result.value.data.length),
          'Content-Disposition': `attachment; filename="${result.value.filename}"`,
          'Cache-Control': 'no-store',
        });
        c.res.end(result.value.data);
      });
    }

    // Fianzas: dinero inmovilizado recuperable; nunca entra en el resultado
    // mensual ni en el Food Cost. Cerrar registra el ajuste explícito.
    if (admin.deposits) {
      const deposits = admin.deposits;
      const dctx = (c: Ctx) => ({ tenantId: c.auth!.tenant.id, userId: c.auth!.user.id, role: c.auth!.tenantRole });
      add('GET', '/api/deposits', async (c) => json(c, 200, await deposits.overview(
        c.query.get('locationId') ?? undefined, c.query.get('supplierId') ?? undefined)));
      add('POST', '/api/deposits', async (c) =>
        sendResult(c.res, await deposits.create(dctx(c), await readJson(c.req)), 201));
      add('PUT', '/api/deposits/:id', async (c) =>
        sendResult(c.res, await deposits.update(dctx(c), c.id, await readJson(c.req))));
      add('POST', '/api/deposits/:id/close', async (c) =>
        sendResult(c.res, await deposits.close(dctx(c), c.id, await readJson(c.req))));
      add('POST', '/api/deposits/:id/reopen', async (c) =>
        sendResult(c.res, await deposits.reopen(dctx(c), c.id)));
      add('DELETE', '/api/deposits/:id', async (c) =>
        sendResult(c.res, await deposits.remove(dctx(c), c.id), 204));
    }

    // Locales (multilocal): lista, alta/edición (owner/admin) y comparativa.
    if (admin.locations) {
      const locations = admin.locations;
      const lctx = (c: Ctx) => ({ tenantId: c.auth!.tenant.id, userId: c.auth!.user.id, role: c.auth!.tenantRole });
      add('GET', '/api/locations', async (c) => sendResult(c.res, await locations.list(lctx(c))));
      add('POST', '/api/locations', async (c) =>
        sendResult(c.res, await locations.create(lctx(c), await readJson(c.req)), 201));
      add('GET', '/api/locations/comparison', async (c) =>
        sendResult(c.res, await locations.comparison(lctx(c), {
          ...(c.query.get('from') ? { from: c.query.get('from') as string } : {}),
          ...(c.query.get('to') ? { to: c.query.get('to') as string } : {}),
        })));
      add('PATCH', '/api/locations/:id', async (c) =>
        sendResult(c.res, await locations.update(lctx(c), c.id, await readJson(c.req))));
      add('PUT', '/api/locations/:id', async (c) =>
        sendResult(c.res, await locations.update(lctx(c), c.id, await readJson(c.req))));
    }

    // Directorio de proveedores (Descubrir): fichas verificadas por
    // provincia/categoría, añadir en un toque (idempotente) y propuestas.
    // Las rutas fijas (suggestions) van antes que :id. Sin escritura
    // global por API: el alta de fichas es solo del CLI interno.
    if (admin.supplierDirectory) {
      const directory = admin.supplierDirectory;
      const sctx2 = (c: Ctx) => ({ tenantId: c.auth!.tenant.id, userId: c.auth!.user.id, role: c.auth!.tenantRole });
      add('GET', '/api/supplier-directory', async (c) =>
        sendResult(c.res, await directory.list(sctx2(c), {
          ...(c.query.get('province') ? { province: c.query.get('province') as string } : {}),
          ...(c.query.get('category') ? { category: c.query.get('category') as string } : {}),
          ...(c.query.get('q') ? { q: c.query.get('q') as string } : {}),
        })));
      add('GET', '/api/supplier-directory/suggestions', async (c) =>
        sendResult(c.res, await directory.listSuggestions(sctx2(c))));
      add('POST', '/api/supplier-directory/suggestions', async (c) =>
        sendResult(c.res, await directory.createSuggestion(sctx2(c), await readJson(c.req)), 201));
      add('GET', '/api/supplier-directory/:id', async (c) =>
        sendResult(c.res, await directory.detail(sctx2(c), c.id)));
      add('POST', '/api/supplier-directory/:id/add', async (c) => {
        const result = await directory.add(sctx2(c), c.id);
        sendResult(c.res, result, result.ok && result.value.created ? 201 : 200);
      });
    }

    // Centro de privacidad (S6). Documentos en borrador pendiente de revisión jurídica;
    // la exportación nunca incluye hashes/tokens y la eliminación no borra lo que la ley
    // obliga a conservar ni promete borrado inmediato de copias de seguridad.
    if (admin.privacy) {
      const privacy = admin.privacy;
      const pctx = (c: Ctx) => ({ tenantId: c.auth!.tenant.id, userId: c.auth!.user.id, role: c.auth!.tenantRole });
      add('GET', '/api/privacy', async (c) => json(c, 200, await privacy.overview(pctx(c))));
      add('GET', '/api/privacy/document', async (c) => sendResult(c.res, privacy.document(c.query.get('document'))));
      add('POST', '/api/privacy/accept', async (c) => sendResult(c.res, await privacy.accept(pctx(c), await readJson(c.req))));
      add('POST', '/api/privacy/cookie-preferences', async (c) =>
        sendResult(c.res, await privacy.saveCookiePreferences(pctx(c), await readJson(c.req))));
      add('POST', '/api/privacy/requests', async (c) =>
        sendResult(c.res, await privacy.createRequest(pctx(c), await readJson(c.req)), 201));
      add('GET', '/api/privacy/requests/:id', async (c) => sendResult(c.res, await privacy.requestEvents(pctx(c), c.id)));
      add('PUT', '/api/privacy/requests/:id', async (c) =>
        sendResult(c.res, await privacy.updateRequest(pctx(c), c.id, await readJson(c.req))));
      add('POST', '/api/privacy/incidents', async (c) =>
        sendResult(c.res, await privacy.createIncident(pctx(c), await readJson(c.req)), 201));
      add('PUT', '/api/privacy/incidents/:id', async (c) =>
        sendResult(c.res, await privacy.updateIncident(pctx(c), c.id, await readJson(c.req))));
      add('GET', '/api/privacy/export', async (c) => {
        const format = c.query.get('format') ?? 'json';
        if (!['json', 'zip', 'csv'].includes(format)) throw new HttpError(400, 'Formato no válido (json, zip o csv)');
        const result = await privacy.exportData(pctx(c));
        if (!result.ok) return sendResult(c.res, result);
        const date = String(result.value.exportedAt).slice(0, 10);
        await audit.record({ user: who(c), action: 'Exportar datos de la empresa', entity: 'privacidad', detail: format });
        if (format === 'json') {
          c.res.writeHead(200, {
            ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8',
            'Content-Disposition': `attachment; filename="brandium-export-${date}.json"`, 'Cache-Control': 'no-store',
          });
          return void c.res.end(JSON.stringify(result.value, null, 2));
        }
        if (format === 'zip') {
          const zip = buildZip(exportFiles(result.value));
          c.res.writeHead(200, {
            ...SECURITY_HEADERS, 'Content-Type': 'application/zip', 'Content-Length': String(zip.length),
            'Content-Disposition': `attachment; filename="brandium-export-${date}.zip"`, 'Cache-Control': 'no-store',
          });
          return void c.res.end(zip);
        }
        const section = c.query.get('section') ?? '';
        const key = EXPORT_CSV_SECTIONS[section];
        if (!key) throw new HttpError(400, 'Sección CSV no válida');
        const rows = Array.isArray(result.value[key]) ? result.value[key] as Array<Record<string, unknown>> : [];
        c.res.writeHead(200, {
          ...SECURITY_HEADERS, 'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="brandium-${section}-${date}.csv"`, 'Cache-Control': 'no-store',
        });
        c.res.end(toCsv(rows));
      });
      add('POST', '/api/privacy/delete-account', async (c) => {
        const businessName = (await settings.get()).businessName;
        const result = await privacy.requestDeletion(pctx(c), await readJson(c.req), c.auth!.tenant.name, businessName);
        if (!result.ok) return sendResult(c.res, result);
        await audit.record({ user: who(c), action: 'Solicitar eliminación de la empresa', entity: 'privacidad', detail: result.value.requestId });
        sendJson(c.res, 200, result.value, { 'Set-Cookie': [clearCookie(c.req), clearCsrfCookie(c.req)] });
      });
    }
  }

  // Inventario
  if (finance) {
    add('GET', '/api/finance/summary', async (c) => {
      const q = c.query;
      const months = q.get('months');
      sendResult(c.res, await finance.summary({ ...(q.get('month') ? { month: q.get('month') as string } : {}), ...(months ? { months: Number(months) } : {}), ...(q.get('locationId') ? { locationId: q.get('locationId') as string } : {}) }));
    });
    add('GET', '/api/finance/entries', async (c) => {
      const q = c.query;
      const kind = q.get('kind');
      if (kind && kind !== 'income' && kind !== 'expense') throw new HttpError(400, 'Tipo no válido');
      sendResult(
        c.res,
        await finance.listEntries({
          ...(q.get('locationId') ? { locationId: q.get('locationId') as string } : {}),
          ...(kind ? { kind: kind as 'income' | 'expense' } : {}),
          ...(q.get('category') ? { category: q.get('category') as string } : {}),
          ...(q.get('from') ? { from: q.get('from') as string } : {}),
          ...(q.get('to') ? { to: q.get('to') as string } : {}),
          ...(q.get('q') ? { q: q.get('q') as string } : {}),
        }),
      );
    });
    add('POST', '/api/finance/entries', async (c) => sendResult(c.res, await finance.createEntry(await readJson(c.req)), 201));
    add('PUT', '/api/finance/entries/:id', async (c) => sendResult(c.res, await finance.updateEntry(c.id, await readJson(c.req))));
    add('DELETE', '/api/finance/entries/:id', async (c) => sendResult(c.res, await finance.deleteEntry(c.id), 204));
  }

  if (advisor) {
    add('GET', '/api/ai/insights', async (c) => sendResult(c.res, await advisor.insights()));
    add('POST', '/api/ai/ask', async (c) => sendResult(c.res, await advisor.ask(await readJson(c.req))));
    add('POST', '/api/ai/scenario', async (c) => sendResult(c.res, await advisor.scenario(await readJson(c.req))));
  }

  if (reports) {
    add('GET', '/api/reports', async (c) => json(c, 200, reports.catalog()));
    // Una ruta por informe: los identificadores son palabras, no UUID.
    for (const rid of REPORT_IDS) {
      add('GET', `/api/reports/${rid}`, async (c) => {
        const q = c.query;
        const format = q.get('format');
        if (format && format !== 'json' && format !== 'csv' && format !== 'pdf') throw new HttpError(400, 'Formato no válido (json, csv o pdf)');
        const months = q.get('months');
        const result = await reports.build(rid, {
          ...(q.get('from') ? { from: q.get('from') as string } : {}),
          ...(q.get('to') ? { to: q.get('to') as string } : {}),
          ...(q.get('month') ? { month: q.get('month') as string } : {}),
          ...(months ? { months: Number(months) } : {}),
          // Sin locationId (o vacío) = todos los locales; con él, solo ese
          // (el servicio valida que exista en la empresa: 400 si no).
          ...(q.get('locationId') ? { locationId: q.get('locationId') as string } : {}),
        });
        if (!result.ok || (format !== 'csv' && format !== 'pdf')) return sendResult(c.res, result);
        const isPdf = format === 'pdf';
        const data = isPdf ? reportToPdf(result.value) : reportToCsv(result.value);
        c.res.writeHead(200, {
          ...SECURITY_HEADERS,
          'Content-Type': isPdf ? 'application/pdf' : 'text/csv; charset=utf-8',
          ...(isPdf ? { 'Content-Length': String((data as Buffer).length) } : {}),
          'Content-Disposition': `attachment; filename="${reportFilename(result.value, isPdf ? 'pdf' : 'csv')}"`,
          'Cache-Control': 'no-store',
        });
        c.res.end(data);
      });
    }
  }

  add('GET', '/api/inventory', async (c) => {
    const locationId = c.query.get('locationId') ?? undefined;
    const inv = await purchasing.inventory(locationId || undefined);
    if (locationId && !inv.locations.some((l) => l.id === locationId)) {
      throw new HttpError(400, 'El local no existe en esta empresa');
    }
    json(c, 200, inv);
  });
  add('GET', '/api/inventory/movements', async (c) => json(c, 200, await purchasing.recentMovements(50, c.query.get('locationId') ?? undefined)));
  add('GET', '/api/ingredients/:id/movements', async (c) => sendResult(c.res, await purchasing.listMovements(c.id, 200, c.query.get('locationId') ?? undefined)));
  add('POST', '/api/ingredients/:id/movements', async (c) => {
    const result = await purchasing.registerMovement(c.id, await readJson(c.req));
    sendResult(c.res, result, result.ok && result.value.duplicate ? 200 : 201);
  });
  add('PUT', '/api/ingredients/:id/min-stock', async (c) => sendResult(c.res, await purchasing.setMinStock(c.id, await readJson(c.req))));

  // Proveedores
  add('GET', '/api/suppliers', async (c) => json(c, 200, await purchasing.listSuppliers()));
  add('POST', '/api/suppliers', async (c) => sendResult(c.res, await purchasing.createSupplier(await readJson(c.req)), 201));
  add('GET', '/api/suppliers/:id', async (c) => sendResult(c.res, await purchasing.supplierDetail(c.id)));
  add('PUT', '/api/suppliers/:id', async (c) => sendResult(c.res, await purchasing.updateSupplier(c.id, await readJson(c.req))));
  add('DELETE', '/api/suppliers/:id', async (c) => sendResult(c.res, await purchasing.deleteSupplier(c.id), 204));

  // Compras
  add('GET', '/api/purchases', async (c) => {
    const q = c.query;
    const status = q.get('status');
    if (status && !['pending', 'received', 'voided'].includes(status)) throw new HttpError(400, 'Estado no válido');
    const supplierId = q.get('supplierId');
    if (supplierId && !ID_PATTERN.test(supplierId)) throw new HttpError(400, 'Proveedor no válido');
    sendResult(
      c.res,
      await purchasing.listPurchases({
        ...(q.get('locationId') ? { locationId: q.get('locationId') as string } : {}),
        ...(supplierId ? { supplierId } : {}),
        ...(status ? { status: status as 'pending' | 'received' | 'voided' } : {}),
        ...(q.get('from') ? { from: q.get('from') as string } : {}),
        ...(q.get('to') ? { to: q.get('to') as string } : {}),
        ...(q.get('q') ? { q: q.get('q') as string } : {}),
        ...(q.get('minTotal') ? { minTotal: q.get('minTotal') as string } : {}),
        ...(q.get('maxTotal') ? { maxTotal: q.get('maxTotal') as string } : {}),
      }),
    );
  });
  add('POST', '/api/purchases', async (c) => {
    const result = await purchasing.createPurchase(await readJson(c.req));
    sendResult(c.res, result, result.ok && result.value.duplicate ? 200 : 201);
  });
  add('GET', '/api/purchases/:id', async (c) => sendResult(c.res, await purchasing.getPurchase(c.id)));
  add('PUT', '/api/purchases/:id', async (c) => sendResult(c.res, await purchasing.updatePurchase(c.id, await readJson(c.req))));
  add('DELETE', '/api/purchases/:id', async (c) => sendResult(c.res, await purchasing.deletePurchase(c.id), 204));
  add('POST', '/api/purchases/:id/receive', async (c) => sendResult(c.res, await purchasing.receivePurchase(c.id, await readJson(c.req, true))));
  add('POST', '/api/purchases/:id/void', async (c) => sendResult(c.res, await purchasing.voidPurchase(c.id, await readJson(c.req))));

  // Comparador
  add('GET', '/api/ingredients/:id/compare', async (c) => sendResult(c.res, await purchasing.compareSuppliers(c.id)));
  add('POST', '/api/compare', async (c) => sendResult(c.res, purchasing.compareFreeOffers(await readJson(c.req))));

  return routes;
}

function matchSegments(pattern: string[], parts: string[]): { id: string } | null {
  if (pattern.length !== parts.length) return null;
  let id = '';
  for (let i = 0; i < pattern.length; i++) {
    const p = pattern[i] as string;
    const v = parts[i] as string;
    if (p === ':id' || p === ':file') {
      // Las sesiones se identifican por su hash SHA-256 (64 hex); las plantillas
      // por nombre de fichero controlado; el resto, por UUID.
      const valid = p === ':file' ? /^[a-z0-9-]+\.(csv|xlsx)$/.test(v)
        : pattern.includes('sessions') ? /^[0-9a-f]{64}$/.test(v) : ID_PATTERN.test(v);
      if (!valid) return null;
      id = v;
    } else if (p !== v) return null;
  }
  return { id };
}

async function handleApi(routes: Route[], req: IncomingMessage, res: ServerResponse, url: URL, admin?: AdminServices): Promise<void> {
  const method = req.method === 'HEAD' ? 'GET' : (req.method ?? 'GET');
  if (method !== 'GET') assertSameOrigin(req);
  const parts = url.pathname.split('/').filter(Boolean);
  const ip = req.socket.remoteAddress ?? '';
  const token = readCookie(req, COOKIE);

  // Identidad y permisos: se deciden antes de buscar la ruta, para que nada quede abierto por olvido.
  let authCtx: AuthContext | null = null;
  if (admin) {
    authCtx = await admin.auth.authenticate(token);
    const needed = requiredPermission(method, url.pathname);
    if (needed !== 'public') {
      if (!authCtx) {
        if (await admin.auth.setupRequired()) return sendJson(res, 401, { error: 'Falta crear el usuario propietario', code: 'setup_required' });
        return sendJson(res, 401, { error: 'Inicia sesión para continuar', code: 'auth_required' });
      }
      if (!canAccess(authCtx.tenantRole, needed)) return sendJson(res, 403, { error: 'Tu rol no permite esta acción', code: 'forbidden' });
      // Empresa suspendida: solo se puede consultar/cambiar de empresa o cerrar sesión.
      const tenantFree = needed === 'authenticated';
      if (authCtx.tenant.status !== 'active' && !tenantFree) {
        return sendJson(res, 403, { error: 'Esta empresa está suspendida', code: 'tenant_suspended' });
      }
      // CSRF: toda mutación autenticada exige la cabecera x-csrf-token (double-submit).
      if (method !== 'GET' && method !== 'HEAD') assertCsrf(req);
    }
  }

  let pathExists = false;
  for (const route of routes) {
    const m = matchSegments(route.segments, parts);
    if (!m) continue;
    pathExists = true;
    if (route.method !== method) continue;
    // Todo el trabajo de la petición corre con el contexto de la empresa activa validada:
    // repositorios y RLS reciben siempre ese tenant, nunca uno elegido por el cliente.
    const run = async (): Promise<void> => {
      await route.handler({ req, res, id: m.id, query: url.searchParams, auth: authCtx, token, ip });
      // Registro de actividad: solo operaciones que cambian datos y han salido bien. No se guarda el cuerpo.
      if (admin && authCtx && method !== 'GET' && res.statusCode < 400 && !isReadOnlyPost(method, url.pathname) && !url.pathname.startsWith('/api/auth/')) {
        const d = describeRequest(method, route.segments);
        await admin.audit.record({ user: authCtx.user, action: d.action, entity: d.entity, entityId: m.id || null });
      }
    };
    if (authCtx) {
      await runWithTenant({ tenantId: authCtx.tenant.id, userId: authCtx.user.id, role: authCtx.tenantRole }, run);
    } else {
      await run();
    }
    return;
  }
  throw new HttpError(pathExists ? 405 : 404, pathExists ? 'Método no permitido' : 'Ruta no encontrada');
}

async function serveStatic(webRoot: string, req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Método no permitido');
  let relative: string;
  try {
    relative = normalize(decodeURIComponent(path));
  } catch {
    throw new HttpError(400, 'Ruta no válida');
  }
  if (relative.includes('\0')) throw new HttpError(400, 'Ruta no válida');
  // Rutas sin extensión (p. ej. /kitchen) son de la SPA → index.html
  if (extname(relative) === '') relative = '/index.html';
  const root = resolve(webRoot);
  const file = resolve(join(root, relative));
  if (file !== root && !file.startsWith(root + sep)) throw new HttpError(403, 'Acceso denegado');
  try {
    const info = await stat(file);
    if (!info.isFile()) throw new Error('not a file');
    const body = await readFile(file);
    res.writeHead(200, {
      ...securityHeaders(req),
      'Content-Type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  } catch {
    throw new HttpError(404, 'No encontrado');
  }
}

export function createApp(kitchen: KitchenService, webRoot: string, purchasing: PurchasingService, finance?: FinanceService, reports?: ReportsService, advisor?: AdvisorService, admin?: AdminServices): Server {
  const routes = buildRoutes({ kitchen, purchasing, finance, reports, advisor, admin });
  // Rate limiting global por IP (S7). En memoria del proceso: con varias instancias
  // el límite efectivo se multiplica; el límite duro debe ponerse también en el proxy.
  const rateMax = Number(envValue('RATE_LIMIT_PER_MINUTE') ?? 600);
  const hits = new Map<string, { count: number; resetAt: number }>();
  return createServer(async (req, res) => {
    const started = Date.now();
    const requestId = randomBytes(8).toString('hex');
    res.setHeader('X-Request-Id', requestId);
    try {
      const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
      const exempt = pathname === '/api/health' || pathname === '/api/ready' || pathname === '/api/billing/webhook';
      if (!exempt && rateMax > 0) {
        const ip = req.socket.remoteAddress ?? '';
        const now = Date.now();
        const entry = hits.get(ip);
        if (!entry || entry.resetAt <= now) hits.set(ip, { count: 1, resetAt: now + 60_000 });
        else if (++entry.count > rateMax) throw new HttpError(429, 'Demasiadas peticiones. Espera un minuto.');
        if (hits.size > 10_000) hits.clear();
      }
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname.startsWith('/api/') || url.pathname === '/api') {
        await handleApi(routes, req, res, url, admin);
      } else {
        await serveStatic(webRoot, req, res, url.pathname);
      }
    } catch (err) {
      if (err instanceof HttpError) {
        if (res.headersSent) return void res.end();
        return sendJson(res, err.status, { error: err.message, ...(err.code ? { code: err.code } : {}) });
      }
      logEvent('error', 'http_error', { requestId, message: err instanceof Error ? err.message : String(err) });
      if (!res.headersSent) sendJson(res, 500, { error: 'Error interno del servidor' });
      else res.end();
    } finally {
      const durationMs = Date.now() - started;
      metrics.record(req.method ?? 'GET', res.statusCode, durationMs);
      if (envValue('LOG_REQUESTS') !== '0') {
        logEvent(res.statusCode >= 500 ? 'error' : 'info', 'http_request', {
          requestId, method: req.method, path: new URL(req.url ?? '/', 'http://localhost').pathname,
          status: res.statusCode, durationMs,
        });
      }
    }
  });
}
