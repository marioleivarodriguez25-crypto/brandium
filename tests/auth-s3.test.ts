import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { scryptSync } from 'node:crypto';
import { SqliteRepository, SCHEMA_VERSION } from '../src/data/sqlite.ts';
import { KitchenService } from '../src/services/kitchenService.ts';
import { PurchasingService } from '../src/services/purchasingService.ts';
import { FinanceService } from '../src/services/financeService.ts';
import { AuthService } from '../src/services/authService.ts';
import { AuditService } from '../src/services/auditService.ts';
import { SettingsService } from '../src/services/settingsService.ts';
import { BackupService } from '../src/services/backupService.ts';
import {
  DevLogMailer, PostmarkMailer, ResendMailer, UnconfiguredMailer, mailerFromEnv,
  type MailMessage, type MailProvider,
} from '../src/services/mailer.ts';
import type { ServiceResult } from '../src/services/result.ts';
import { createApp } from '../src/server/http.ts';
import { requiredPermission } from '../src/server/permissions.ts';
import { DEFAULT_TENANT_ID } from '../src/shared/tenancy.ts';
import { runWithTenant } from '../src/tenancy/context.ts';

/**
 * S3 · autenticación completa: registro con verificación, recuperación, Argon2id,
 * límites persistentes, CSRF, sesiones y permisos. Cubre los 17 puntos de la fase.
 */

const PW = 'Clave-segura-2026';
const fastHash = async (p: string) => `fast:${p}`;
const fastVerify = async (p: string, h: string) => h === `fast:${p}`;

class CaptureMailer implements MailProvider {
  readonly name = 'capture';
  readonly sent: MailMessage[] = [];
  async send(message: MailMessage): Promise<void> { this.sent.push(message); }
  lastTo(email: string): MailMessage {
    const m = [...this.sent].reverse().find((x) => x.to === email);
    assert.ok(m, `sin correo para ${email}`);
    return m;
  }
  tokenFor(email: string): string {
    const m = /token=([A-Za-z0-9_-]+)/.exec(this.lastTo(email).text);
    assert.ok(m, 'el correo no lleva token');
    return m[1]!;
  }
}

function must<T>(r: ServiceResult<T>): T {
  assert.ok(r.ok, r.ok ? '' : `${r.status} ${r.error} ${JSON.stringify(r.errors ?? '')}`);
  return r.value;
}
const failed = <T>(r: ServiceResult<T>) => {
  assert.ok(!r.ok, 'se esperaba un error');
  return r as Extract<ServiceResult<T>, { ok: false }>;
};

function setup(start = '2026-12-15T10:00:00Z') {
  let t = new Date(start).getTime();
  const repo = new SqliteRepository(':memory:');
  const mailer = new CaptureMailer();
  const auth = new AuthService({
    store: repo, now: () => new Date(t), hash: fastHash, verify: fastVerify,
    mailer, appBaseUrl: 'https://brandium.example',
  });
  return {
    repo, auth, mailer,
    advance: (ms: number) => { t += ms; },
    now: () => new Date(t),
  };
}

const HOUR = 60 * 60 * 1000;

async function registerAndVerify(
  ctx: ReturnType<typeof setup>,
  input: { name: string; email: string; password?: string; companyName?: string; invitationToken?: string },
) {
  const r = must(await ctx.auth.register({ password: PW, ...input }, '1.2.3.4'));
  assert.equal(r.verificationRequired, true);
  must(await ctx.auth.verifyEmail({ token: ctx.mailer.tokenFor(input.email) }));
  return r;
}

// ───────────── 1, 2, 3, 10 · Registro, duplicado, contraseña débil, verificación ─────────────

test('registro creando empresa: sin sesión hasta verificar; el enlace verifica una sola vez', async () => {
  const ctx = setup();
  const r = must(await ctx.auth.register(
    { name: 'Ana', email: 'ana@bar.es', password: PW, companyName: 'Bar Ana' }, '1.2.3.4'));
  assert.equal(r.verificationRequired, true);
  assert.equal(r.mailSent, true);
  assert.ok(!('token' in r), 'el registro no abre sesión');
  const mail = ctx.mailer.lastTo('ana@bar.es');
  assert.match(mail.text, /https:\/\/brandium\.example\/#\/verify-email\?token=/);
  assert.ok(!mail.text.includes(PW), 'nunca contraseñas por correo');

  // Sin verificar: contraseña incorrecta = 401 genérico; correcta = 403 email_unverified.
  assert.equal(failed(await ctx.auth.login({ email: 'ana@bar.es', password: 'otra-clave-larga' })).status, 401);
  const unverified = failed(await ctx.auth.login({ email: 'ana@bar.es', password: PW }));
  assert.equal(unverified.status, 403);
  assert.equal(unverified.code, 'email_unverified');

  const token = ctx.mailer.tokenFor('ana@bar.es');
  must(await ctx.auth.verifyEmail({ token }));
  // Reutilizar el enlace ya no vale (punto 9).
  assert.equal(failed(await ctx.auth.verifyEmail({ token })).status, 400);

  const login = must(await ctx.auth.login({ email: 'ana@bar.es', password: PW }));
  assert.equal(login.user.emailVerified, true);
  assert.equal(login.tenant?.name, 'Bar Ana');
  assert.equal(login.user.tenantRole, 'owner', 'propietaria de su empresa nueva');
  ctx.repo.close();
});

test('registro: duplicado 409, contraseña débil 400 y sin empresa ni invitación no se entra', async () => {
  const ctx = setup();
  await registerAndVerify(ctx, { name: 'Ana', email: 'ana@bar.es', companyName: 'Bar Ana' });
  const dup = failed(await ctx.auth.register(
    { name: 'Otra', email: 'ANA@bar.es', password: PW, companyName: 'Otro bar' }, '5.6.7.8'));
  assert.equal(dup.status, 409);
  const weak = failed(await ctx.auth.register(
    { name: 'Bea', email: 'bea@bar.es', password: 'corta', companyName: 'Bar Bea' }, '5.6.7.8'));
  assert.equal(weak.status, 400);
  assert.ok(weak.errors?.password);
  const noAccess = failed(await ctx.auth.register(
    { name: 'Bea', email: 'bea@bar.es', password: PW }, '5.6.7.8'));
  assert.equal(noAccess.status, 400, 'sin empresa ni invitación no hay acceso');
  const both = failed(await ctx.auth.register(
    { name: 'Bea', email: 'bea@bar.es', password: PW, companyName: 'Bar Bea', invitationToken: 'x' }, '5.6.7.8'));
  assert.equal(both.status, 400);
  ctx.repo.close();
});

test('verificación: token caducado no vale; reenvío invalida el anterior y tiene límite con respuesta genérica', async () => {
  const ctx = setup();
  must(await ctx.auth.register({ name: 'Ana', email: 'ana@bar.es', password: PW, companyName: 'Bar Ana' }, '1.1.1.1'));
  const first = ctx.mailer.tokenFor('ana@bar.es');

  // Reenvío: respuesta genérica exista o no la cuenta; el enlace anterior muere.
  const generic = must(await ctx.auth.resendVerification({ email: 'nadie@bar.es' }, '1.1.1.1'));
  const resent = must(await ctx.auth.resendVerification({ email: 'ana@bar.es' }, '1.1.1.1'));
  assert.equal(resent.message, generic.message);
  const second = ctx.mailer.tokenFor('ana@bar.es');
  assert.notEqual(second, first);
  assert.equal(failed(await ctx.auth.verifyEmail({ token: first })).status, 400, 'el enlace anterior quedó invalidado');

  // Caducidad (24 h).
  ctx.advance(25 * HOUR);
  assert.equal(failed(await ctx.auth.verifyEmail({ token: second })).status, 400, 'caducado');

  // Límite 3/hora por correo+IP: la respuesta sigue siendo genérica y no sale correo.
  const beforeCount = ctx.mailer.sent.length;
  for (let i = 0; i < 4; i++) must(await ctx.auth.resendVerification({ email: 'ana@bar.es' }, '2.2.2.2'));
  assert.equal(ctx.mailer.sent.length, beforeCount + 3, 'solo 3 reenvíos por hora');
  ctx.repo.close();
});

// ───────────── 11, 13 · Invitaciones y escalada de privilegios ─────────────

test('registro con invitación: entra con el rol invitado aunque pida ser propietario', async () => {
  const ctx = setup();
  const owner = must(await ctx.auth.setup({ name: 'Ana', email: 'ana@bar.es', password: PW }));
  const inv = must(await ctx.auth.tenants.invite(
    { tenantId: DEFAULT_TENANT_ID, userId: owner.user.id, role: 'owner' },
    { email: 'bea@bar.es', role: 'employee' }));

  // Correo distinto al invitado: rechazado con mensaje genérico.
  const wrong = failed(await ctx.auth.register(
    { name: 'Eva', email: 'eva@bar.es', password: PW, invitationToken: inv.token }, '1.1.1.1'));
  assert.equal(wrong.status, 400);
  assert.ok(wrong.errors?.invitationToken);
  // Código inventado: mismo mensaje.
  const invented = failed(await ctx.auth.register(
    { name: 'Bea', email: 'bea@bar.es', password: PW, invitationToken: 'inventado' }, '1.1.1.1'));
  assert.equal(invented.errors?.invitationToken, wrong.errors?.invitationToken);

  // Escalada: pide role owner en el registro; entra como employee, que es lo invitado.
  await registerAndVerify(ctx, {
    name: 'Bea', email: 'bea@bar.es', invitationToken: inv.token,
    ...({ role: 'owner' } as object),
  } as never);
  const login = must(await ctx.auth.login({ email: 'bea@bar.es', password: PW }));
  assert.equal(login.user.tenantRole, 'employee');
  assert.equal(login.tenant?.id, DEFAULT_TENANT_ID);
  // La invitación ya está aceptada: no se puede reutilizar para otra cuenta.
  assert.equal(failed(await ctx.auth.register(
    { name: 'Bea2', email: 'bea2@bar.es', password: PW, invitationToken: inv.token }, '1.1.1.1')).status, 400);
  ctx.repo.close();
});

// ───────────── 4, 5, 6, 7 · Login, logout, caducidad, revocación ─────────────

test('login rota la sesión presentada; logout y logout-all cierran; la sesión caduca', async () => {
  const ctx = setup();
  await registerAndVerify(ctx, { name: 'Ana', email: 'ana@bar.es', companyName: 'Bar Ana' });
  const first = must(await ctx.auth.login({ email: 'ana@bar.es', password: PW }, '1.1.1.1'));
  const second = must(await ctx.auth.login({ email: 'ana@bar.es', password: PW }, '1.1.1.1', first.token));
  assert.equal(await ctx.auth.authenticate(first.token), null, 'la sesión presentada rota y muere');
  assert.ok(await ctx.auth.authenticate(second.token));

  const third = must(await ctx.auth.login({ email: 'ana@bar.es', password: PW }, '2.2.2.2'));
  const ctxAuth = (await ctx.auth.authenticate(second.token))!;
  const sessions = await ctx.auth.listSessions(ctxAuth);
  assert.equal(sessions.length, 2);
  assert.equal(sessions.filter((s) => s.current).length, 1);
  // Revocar la otra sesión; una ajena/inexistente da 404.
  const other = sessions.find((s) => !s.current)!;
  must(await ctx.auth.revokeSession(ctxAuth, other.id));
  assert.equal(await ctx.auth.authenticate(third.token), null);
  assert.equal(failed(await ctx.auth.revokeSession(ctxAuth, 'f'.repeat(64))).status, 404);

  // Logout de la actual.
  await ctx.auth.logout(second.token);
  assert.equal(await ctx.auth.authenticate(second.token), null);

  // Logout-all: cierra todas, incluida la actual.
  const a = must(await ctx.auth.login({ email: 'ana@bar.es', password: PW }));
  const b = must(await ctx.auth.login({ email: 'ana@bar.es', password: PW }));
  must(await ctx.auth.logoutAll(a.user.id));
  assert.equal(await ctx.auth.authenticate(a.token), null);
  assert.equal(await ctx.auth.authenticate(b.token), null);

  // Caducidad por inactividad (12 h).
  const c = must(await ctx.auth.login({ email: 'ana@bar.es', password: PW }));
  ctx.advance(13 * HOUR);
  assert.equal(await ctx.auth.authenticate(c.token), null);
  ctx.repo.close();
});

// ───────────── 8, 9 · Recuperación ─────────────

test('recuperación: respuesta genérica, token de un solo uso que revoca sesiones y otros tokens', async () => {
  const ctx = setup();
  await registerAndVerify(ctx, { name: 'Ana', email: 'ana@bar.es', companyName: 'Bar Ana' });
  const session = must(await ctx.auth.login({ email: 'ana@bar.es', password: PW }));

  const generic = must(await ctx.auth.requestPasswordReset({ email: 'nadie@bar.es' }, '1.1.1.1'));
  const asked = must(await ctx.auth.requestPasswordReset({ email: 'ana@bar.es' }, '1.1.1.1'));
  assert.equal(asked.message, generic.message, 'misma respuesta exista o no la cuenta');
  const firstToken = ctx.mailer.tokenFor('ana@bar.es');
  assert.match(ctx.mailer.lastTo('ana@bar.es').text, /#\/reset-password\?token=/);

  // Pedir otro enlace invalida el primero.
  must(await ctx.auth.requestPasswordReset({ email: 'ana@bar.es' }, '1.1.1.1'));
  const token = ctx.mailer.tokenFor('ana@bar.es');
  assert.equal(failed(await ctx.auth.resetPasswordWithToken(
    { token: firstToken, newPassword: 'Nueva-clave-2027' })).status, 400);

  // Contraseña débil: no quema el token.
  assert.equal(failed(await ctx.auth.resetPasswordWithToken(
    { token, newPassword: 'corta' })).status, 400);
  must(await ctx.auth.resetPasswordWithToken({ token, newPassword: 'Nueva-clave-2027' }));
  // Reutilizado: ya no vale.
  assert.equal(failed(await ctx.auth.resetPasswordWithToken(
    { token, newPassword: 'Otra-clave-2028' })).status, 400);
  // Sesiones revocadas y contraseña cambiada.
  assert.equal(await ctx.auth.authenticate(session.token), null);
  assert.equal(failed(await ctx.auth.login({ email: 'ana@bar.es', password: PW })).status, 401);
  assert.ok(must(await ctx.auth.login({ email: 'ana@bar.es', password: 'Nueva-clave-2027' })).token);

  // Token caducado (1 h).
  must(await ctx.auth.requestPasswordReset({ email: 'ana@bar.es' }, '1.1.1.1'));
  const expiring = ctx.mailer.tokenFor('ana@bar.es');
  ctx.advance(61 * 60 * 1000);
  assert.equal(failed(await ctx.auth.resetPasswordWithToken(
    { token: expiring, newPassword: 'Otra-clave-2028' })).status, 400);
  ctx.repo.close();
});

// ───────────── 17 · Fuerza bruta persistente ─────────────

test('fuerza bruta: bloqueo tras 5 fallos, persiste entre instancias y caduca la ventana', async () => {
  const ctx = setup();
  await registerAndVerify(ctx, { name: 'Ana', email: 'ana@bar.es', companyName: 'Bar Ana' });
  for (let i = 0; i < 5; i++) {
    assert.equal(failed(await ctx.auth.login({ email: 'ana@bar.es', password: 'mala-mala-mala' }, '9.9.9.9')).status, 401);
  }
  assert.equal(failed(await ctx.auth.login({ email: 'ana@bar.es', password: PW }, '9.9.9.9')).status, 429);
  // Otra IP no queda bloqueada por el límite correo+IP.
  assert.ok(must(await ctx.auth.login({ email: 'ana@bar.es', password: PW }, '8.8.8.8')).token);

  // Persistente: una instancia nueva del servicio sobre la misma BD sigue bloqueando.
  const restarted = new AuthService({
    store: ctx.repo, now: ctx.now, hash: fastHash, verify: fastVerify, mailer: ctx.mailer,
  });
  assert.equal(failed(await restarted.login({ email: 'ana@bar.es', password: PW }, '9.9.9.9')).status, 429);

  ctx.advance(16 * 60 * 1000);
  assert.ok(must(await ctx.auth.login({ email: 'ana@bar.es', password: PW }, '9.9.9.9')).token);
  ctx.repo.close();
});

// ───────────── Argon2id: re-hash transparente desde scrypt ─────────────

test('login con hash scrypt heredado lo sustituye por Argon2id', async () => {
  const repo = new SqliteRepository(':memory:');
  const mailer = new CaptureMailer();
  const auth = new AuthService({ store: repo, mailer }); // hash real Argon2id
  const salt = Buffer.from('sal-heredada-123');
  const legacy = `scrypt$16384$8$1$${salt.toString('base64')}$${scryptSync(PW.normalize('NFKC'), salt, 32, { N: 16384, r: 8, p: 1 }).toString('base64')}`;
  const now = new Date().toISOString();
  await runWithTenant({ tenantId: DEFAULT_TENANT_ID, userId: null, role: 'owner' }, () =>
    repo.createUser({
      id: '11111111-1111-4111-8111-111111111111', email: 'ana@bar.es', name: 'Ana', role: 'owner',
      passwordHash: legacy, active: true, emailVerifiedAt: now, createdAt: now, updatedAt: now, lastLoginAt: null,
    }));
  must(await auth.login({ email: 'ana@bar.es', password: PW }));
  const stored = await repo.findUserByEmail('ana@bar.es');
  assert.match(stored!.passwordHash, /^\$argon2id\$v=19\$m=65536,t=3,p=4\$/);
  // Y sigue entrando con el hash nuevo.
  assert.ok(must(await auth.login({ email: 'ana@bar.es', password: PW })).token);
  repo.close();
});

// ───────────── Correo: proveedores ─────────────

test('mailer: Resend y Postmark llaman a su API con la clave por cabecera, sin contraseñas', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fakeFetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response('{}', { status: 200 });
  }) as typeof fetch;

  const resend = new ResendMailer({ apiKey: 're_test', from: 'Brandium <hola@example.es>', fetchFn: fakeFetch });
  await resend.send({ to: 'ana@bar.es', subject: 'Verifica', text: 'Enlace: https://x.example/#/verify-email?token=abc' });
  assert.equal(calls[0]!.url, 'https://api.resend.com/emails');
  assert.equal((calls[0]!.init.headers as Record<string, string>).Authorization, 'Bearer re_test');
  assert.match(String(calls[0]!.init.body), /ana@bar\.es/);

  const postmark = new PostmarkMailer({ serverToken: 'pm_test', from: 'hola@example.es', fetchFn: fakeFetch });
  await postmark.send({ to: 'ana@bar.es', subject: 'Verifica', text: 'Hola' });
  assert.equal(calls[1]!.url, 'https://api.postmarkapp.com/email');
  assert.equal((calls[1]!.init.headers as Record<string, string>)['X-Postmark-Server-Token'], 'pm_test');

  const failing = new ResendMailer({
    apiKey: 're_test', from: 'hola@example.es',
    fetchFn: (async () => new Response('no', { status: 422 })) as typeof fetch,
  });
  await assert.rejects(failing.send({ to: 'ana@bar.es', subject: 'x', text: 'token=secreto' }), /HTTP 422/);
});

test('mailer: dev solo fuera de producción; sin proveedor en producción el envío falla sin filtrar el token', async () => {
  assert.throws(() => new DevLogMailer({ env: { NODE_ENV: 'production' } }), /no está permitido en producción/);
  assert.throws(() => mailerFromEnv({ NODE_ENV: 'production', MAIL_PROVIDER: 'dev' }), /no está permitido/);
  assert.throws(() => mailerFromEnv({ MAIL_PROVIDER: 'paloma' }), /no es válido/);
  assert.throws(() => mailerFromEnv({ MAIL_PROVIDER: 'resend', MAIL_FROM: 'hola@example.es' }), /RESEND_API_KEY/);

  const prod = mailerFromEnv({ NODE_ENV: 'production', APP_BASE_URL: 'https://brandium.example/' });
  assert.equal(prod.mailer.name, 'unconfigured');
  assert.equal(prod.appBaseUrl, 'https://brandium.example');
  assert.ok(prod.notice);
  const logs: string[] = [];
  const unconfigured = new UnconfiguredMailer({ log: (m) => logs.push(m) });
  await assert.rejects(
    unconfigured.send({ to: 'ana@bar.es', subject: 'Verifica', text: 'token=secreto-que-no-debe-salir' }),
    /no está configurado/);
  assert.ok(!logs.join(' ').includes('secreto-que-no-debe-salir'), 'el token no va a los logs');

  const dev = mailerFromEnv({});
  assert.equal(dev.mailer.name, 'dev');
  const resend = mailerFromEnv({ MAIL_PROVIDER: 'resend', RESEND_API_KEY: 're_x', MAIL_FROM: 'hola@example.es' });
  assert.equal(resend.mailer.name, 'resend');
});

// ───────────── Migración SQLite v5 ─────────────

test('migración SQLite a v5: usuarios existentes verificados y tablas de auth creadas', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'brandium-s3-mig-'));
  try {
    const path = join(dir, 'b.db');
    const first = new SqliteRepository(path);
    const auth = new AuthService({ store: first, hash: fastHash, verify: fastVerify });
    must(await auth.setup({ name: 'Ana', email: 'ana@bar.es', password: PW }));
    first.close();
    // Se simula una base v4 (antes de S3).
    const raw = new DatabaseSync(path);
    raw.exec('DROP TABLE auth_tokens; DROP TABLE auth_events; ALTER TABLE users DROP COLUMN email_verified_at; PRAGMA user_version = 4;');
    raw.close();

    const up = new SqliteRepository(path);
    // S4 subió el esquema a v6 (facturación); la migración v5 sigue aplicándose igual.
    assert.equal(up.schemaVersion(), SCHEMA_VERSION);
    assert.equal(SCHEMA_VERSION, 16);
    const user = await up.findUserByEmail('ana@bar.es');
    assert.ok(user?.emailVerifiedAt, 'el usuario existente queda verificado');
    const auth2 = new AuthService({ store: up, hash: fastHash, verify: fastVerify });
    assert.ok(must(await auth2.login({ email: 'ana@bar.es', password: PW })).token);
    up.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ───────────── Permisos: públicos solo los de auth ─────────────

test('permisos: públicos solo los endpoints de auth listados', () => {
  for (const path of ['/api/auth/register', '/api/auth/verify-email', '/api/auth/resend-verification',
    '/api/auth/forgot-password', '/api/auth/reset-password', '/api/auth/login', '/api/auth/setup', '/api/auth/status']) {
    assert.equal(requiredPermission('POST', path), 'public', path);
  }
  for (const path of ['/api/auth/logout', '/api/auth/logout-all', '/api/auth/password', '/api/auth/sessions']) {
    assert.equal(requiredPermission('POST', path), 'authenticated', path);
  }
  assert.equal(requiredPermission('GET', '/api/ingredients'), 'business:read');
  assert.equal(requiredPermission('POST', '/api/ingredients'), 'business:write');
});

// ───────────── HTTP: CSRF, roles, aislamiento (12, 13, 14, 15, 16) ─────────────

let server: Server;
let repo: SqliteRepository;
let url = '';
let dir = '';
const httpMailer = new CaptureMailer();

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'brandium-s3-'));
  const dbPath = join(dir, 'b.db');
  repo = new SqliteRepository(dbPath);
  const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'web');
  const admin = {
    auth: new AuthService({
      store: repo, hash: fastHash, verify: fastVerify, mailer: httpMailer, appBaseUrl: 'https://brandium.example',
    }),
    settings: new SettingsService(repo),
    audit: new AuditService(repo),
    backup: new BackupService({ store: repo, dbPath }),
  };
  server = createApp(new KitchenService({ repo }), webRoot, new PurchasingService({ repo }),
    new FinanceService({ repo }), undefined, undefined, admin);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => { server.close(); repo.close(); rmSync(dir, { recursive: true, force: true }); });

const csrfOf = (cookie: string): string => /(?:^|;\s*)brandium_csrf=([^;]+)/.exec(cookie)?.[1] ?? '';
async function call(method: string, path: string, body?: unknown, cookie = '', extra: Record<string, string> = {}) {
  const csrf = csrfOf(cookie);
  const res = await fetch(url + path, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
      ...(csrf && method !== 'GET' ? { 'x-csrf-token': csrf } : {}),
      ...extra,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const t = await res.text();
  let json: any = null;
  try { json = t ? JSON.parse(t) : null; } catch { /* no JSON */ }
  return { status: res.status, json, headers: res.headers, text: t };
}
const cookieOf = (r: { headers: Headers }) =>
  r.headers.getSetCookie().map((c) => c.split(';')[0]!).join('; ');
const tomato = { name: 'Tomate', category: 'Verdura', supplier: '', purchasePrice: '2', purchaseQuantity: '1', purchaseUnit: 'kg', consumptionUnit: 'g', wastePct: '0' };

let ownerCookie = '';
let ingredientA = '';

test('HTTP: registro, verificación y login emiten cookie de sesión HttpOnly y cookie CSRF legible', async () => {
  const reg = await call('POST', '/api/auth/register',
    { name: 'Ana', email: 'ana@bar.es', password: PW, companyName: 'Bar Ana' });
  assert.equal(reg.status, 201);
  assert.equal(reg.json.verificationRequired, true);
  assert.equal(reg.headers.get('set-cookie'), null, 'sin sesión hasta verificar');

  const early = await call('POST', '/api/auth/login', { email: 'ana@bar.es', password: PW });
  assert.equal(early.status, 403);
  assert.equal(early.json.code, 'email_unverified');

  const verify = await call('POST', '/api/auth/verify-email', { token: httpMailer.tokenFor('ana@bar.es') });
  assert.equal(verify.status, 200);

  const login = await call('POST', '/api/auth/login', { email: 'ana@bar.es', password: PW });
  assert.equal(login.status, 200);
  const cookies = login.headers.getSetCookie();
  const session = cookies.find((c) => c.startsWith('brandium_session='))!;
  const csrf = cookies.find((c) => c.startsWith('brandium_csrf='))!;
  assert.match(session, /HttpOnly/);
  assert.match(session, /SameSite=Strict/);
  assert.match(session, /Path=\//);
  assert.match(session, /Max-Age=\d+/);
  assert.doesNotMatch(csrf, /HttpOnly/, 'la cookie CSRF debe poder leerse desde JS');
  assert.match(csrf, /SameSite=Strict/);
  ownerCookie = cookieOf(login);

  // status autenticado reemite la cookie CSRF.
  const status = await call('GET', '/api/auth/status', undefined, ownerCookie);
  assert.equal(status.json.user.emailVerified, true);
  assert.ok(status.headers.getSetCookie().some((c) => c.startsWith('brandium_csrf=')));
});

test('HTTP CSRF: mutación sin cabecera 403, con cabecera ok, cabecera falsa 403, Origin cruzado 403', async () => {
  const sessionOnly = ownerCookie.split('; ').find((c) => c.startsWith('brandium_session='))!;
  const noHeader = await fetch(`${url}/api/ingredients`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
    body: JSON.stringify(tomato),
  });
  assert.equal(noHeader.status, 403);
  assert.equal((await noHeader.json()).code, 'csrf');

  const wrongHeader = await call('POST', '/api/ingredients', tomato, ownerCookie, { 'x-csrf-token': 'falso' });
  assert.equal(wrongHeader.status, 403);

  const crossOrigin = await call('POST', '/api/ingredients', tomato, ownerCookie, { Origin: 'http://evil.example' });
  assert.equal(crossOrigin.status, 403, 'Origin cruzado se rechaza aunque el CSRF sea válido');

  const okRes = await call('POST', '/api/ingredients', tomato, ownerCookie);
  assert.equal(okRes.status, 201);
  ingredientA = okRes.json.id;

  // Las lecturas no exigen CSRF.
  const read = await fetch(`${url}/api/ingredients`, { headers: { Cookie: sessionOnly } });
  assert.equal(read.status, 200);
});

test('HTTP: aislamiento entre empresas registradas y sin membresía no se entra', async () => {
  const reg = await call('POST', '/api/auth/register',
    { name: 'Bea', email: 'bea@bar.es', password: PW, companyName: 'Bar Bea' });
  assert.equal(reg.status, 201);
  await call('POST', '/api/auth/verify-email', { token: httpMailer.tokenFor('bea@bar.es') });
  const bea = cookieOf(await call('POST', '/api/auth/login', { email: 'bea@bar.es', password: PW }));

  const list = await call('GET', '/api/ingredients', undefined, bea);
  assert.equal(list.status, 200);
  assert.equal(list.json.length, 0, 'no ve los datos de la otra empresa');
  assert.equal((await call('PUT', `/api/ingredients/${ingredientA}`, { ...tomato, name: 'Robado' }, bea)).status, 404);
  assert.equal((await call('DELETE', `/api/ingredients/${ingredientA}`, undefined, bea)).status, 404);

  // Cambiar a la empresa de Ana sin membresía: 403.
  const anaStatus = await call('GET', '/api/auth/status', undefined, ownerCookie);
  const denied = await call('POST', '/api/tenants/switch', { tenantId: anaStatus.json.tenant.id }, bea);
  assert.equal(denied.status, 403);
  assert.equal(denied.json.code, 'not_a_member');
});

test('HTTP: roles y escalada — empleado no escribe ni crea usuarios; logout-all y sesiones por API', async () => {
  // Ana invita a Leo como empleado; Leo se registra con el código.
  const inv = await call('POST', '/api/tenants/current/invitations',
    { email: 'leo@bar.es', role: 'employee' }, ownerCookie);
  assert.equal(inv.status, 201);
  await call('POST', '/api/auth/register',
    { name: 'Leo', email: 'leo@bar.es', password: PW, invitationToken: inv.json.token, role: 'owner' });
  await call('POST', '/api/auth/verify-email', { token: httpMailer.tokenFor('leo@bar.es') });
  const leoLogin = await call('POST', '/api/auth/login', { email: 'leo@bar.es', password: PW });
  assert.equal(leoLogin.json.user.tenantRole, 'employee', 'sin escalada por el campo role');
  const leo = cookieOf(leoLogin);

  assert.equal((await call('GET', '/api/ingredients', undefined, leo)).status, 200, 'lee');
  assert.equal((await call('POST', '/api/ingredients', { ...tomato, name: 'Cebolla' }, leo)).status, 403, 'no escribe');
  assert.equal((await call('POST', '/api/users', { name: 'Eva', email: 'eva@bar.es', password: PW, role: 'owner' }, leo)).status, 403);
  assert.equal((await call('GET', '/api/users', undefined, leo)).status, 403);

  // Sesiones propias por API y logout-all.
  const sessions = await call('GET', '/api/auth/sessions', undefined, leo);
  assert.equal(sessions.status, 200);
  assert.equal(sessions.json.length, 1);
  assert.equal(sessions.json[0].current, true);
  const out = await call('POST', '/api/auth/logout-all', {}, leo);
  assert.equal(out.status, 200);
  assert.ok(out.headers.getSetCookie().every((c) => /Max-Age=0/.test(c)), 'limpia ambas cookies');
  assert.equal((await call('GET', '/api/ingredients', undefined, leo)).status, 401);
});

test('HTTP: recuperación genérica y cambio de contraseña con rotación de cookie', async () => {
  const unknown = await call('POST', '/api/auth/forgot-password', { email: 'nadie@bar.es' });
  const known = await call('POST', '/api/auth/forgot-password', { email: 'ana@bar.es' });
  assert.equal(unknown.status, 200);
  assert.deepEqual(known.json, unknown.json, 'misma respuesta exista o no la cuenta');

  const reset = await call('POST', '/api/auth/reset-password',
    { token: httpMailer.tokenFor('ana@bar.es'), newPassword: 'Nueva-clave-2027' });
  assert.equal(reset.status, 200);
  assert.equal((await call('GET', '/api/ingredients', undefined, ownerCookie)).status, 401,
    'la recuperación revoca las sesiones');

  const login = await call('POST', '/api/auth/login', { email: 'ana@bar.es', password: 'Nueva-clave-2027' });
  const cookie = cookieOf(login);
  const changed = await call('POST', '/api/auth/password',
    { currentPassword: 'Nueva-clave-2027', newPassword: 'Otra-clave-2028' }, cookie);
  assert.equal(changed.status, 200);
  assert.ok(!('token' in changed.json), 'el token no viaja en el cuerpo');
  const rotated = cookieOf(changed);
  assert.notEqual(rotated, cookie, 'la cookie rota');
  assert.equal((await call('GET', '/api/ingredients', undefined, cookie)).status, 401, 'la anterior muere');
  assert.equal((await call('GET', '/api/ingredients', undefined, rotated)).status, 200);
});
