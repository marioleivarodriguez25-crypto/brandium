import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SqliteRepository, SCHEMA_VERSION } from '../src/data/sqlite.ts';
import { KitchenService } from '../src/services/kitchenService.ts';
import { PurchasingService } from '../src/services/purchasingService.ts';
import { FinanceService } from '../src/services/financeService.ts';
import { AuthService } from '../src/services/authService.ts';
import { SettingsService } from '../src/services/settingsService.ts';
import { AuditService } from '../src/services/auditService.ts';
import { BackupService } from '../src/services/backupService.ts';
import { PrivacyService, buildZip, exportFiles, toCsv } from '../src/services/privacyService.ts';
import { createApp } from '../src/server/http.ts';
import { requiredPermission } from '../src/server/permissions.ts';
import { DEFAULT_TENANT_ID, type TenantContext } from '../src/shared/tenancy.ts';
import { LEGAL_DOCUMENT_VERSION, PRIVACY_REQUEST_TYPES } from '../src/shared/privacy.ts';
import { runWithTenant } from '../src/tenancy/context.ts';
import type { ServiceResult } from '../src/services/result.ts';

/**
 * S6 · GDPR/privacidad: documentos versionados con aceptación separada, solicitudes
 * de derechos con registro, cookies solo técnicas sin banner, incidentes con plazo
 * 72 h, exportación sin secretos respetando permisos/tenant y eliminación segura
 * con retención legal. Los textos son borradores: nada aquí declara cumplimiento.
 */

const PW = 'Clave-segura-2026';
const fastHash = async (p: string) => `fast:${p}`;
const fastVerify = async (p: string, h: string) => h === `fast:${p}`;
function must<T>(r: ServiceResult<T>): T {
  assert.ok(r.ok, r.ok ? '' : `${r.status} ${r.error}`);
  return r.value;
}
const ctx = (role: TenantContext['role'], userId = 'user-1', tenantId = DEFAULT_TENANT_ID): TenantContext =>
  ({ tenantId, userId, role });
const inTenant = <T>(fn: () => Promise<T>, tenantId = DEFAULT_TENANT_ID, userId: string | null = 'user-1') =>
  runWithTenant({ tenantId, userId, role: 'owner' }, fn);

const TENANT_B = '22222222-2222-4222-8222-222222222222';
const NOW = '2026-12-15T12:00:00.000Z';

function setup(seed = true) {
  const repo = new SqliteRepository(':memory:');
  // Usuarios/empresa reales: las tablas de privacidad tienen FK a users/tenants.
  if (seed) void repo.createTenant({
    id: TENANT_B, name: 'Bar Dos', legalName: null, status: 'active', config: {},
    createdAt: NOW, updatedAt: NOW,
  });
  for (const [id, email] of seed ? [['user-1', 'uno@bar.es'], ['user-2', 'dos@bar.es']] as const : []) {
    void repo.createUser({
      id, email, name: id, role: 'owner', passwordHash: 'fast:x', active: true,
      emailVerifiedAt: NOW, createdAt: NOW, updatedAt: NOW, lastLoginAt: null,
    }, { skipMembership: true });
  }
  const settings = new SettingsService(repo);
  const auth = new AuthService({ store: repo, hash: fastHash, verify: fastVerify });
  const privacy = new PrivacyService({
    store: repo, privacy: repo, repo, settings,
    confirmPassword: (userId, password) => auth.confirmPassword(userId, password),
  });
  return { repo, settings, auth, privacy };
}

test('esquema SQLite v8 con tablas de privacidad', () => {
  assert.equal(SCHEMA_VERSION, 14);
});

test('documentos: borradores versionados, aceptación separada e idempotente', async () => {
  const { repo, privacy } = setup();
  await inTenant(async () => {
    const overview = await privacy.overview(ctx('owner'));
    assert.equal(overview.documents.length, 4);
    assert.ok(overview.documents.every((d) => d.status === 'draft_pending_legal_review'));
    assert.ok(overview.documents.every((d) => d.version === LEGAL_DOCUMENT_VERSION));
    assert.match(overview.legalNotice, /borrador/i);
    // Tipos separados: términos/DPA contractuales, privacidad/cookies acuse.
    const kinds = Object.fromEntries(overview.documents.map((d) => [d.id, d.acceptanceKind]));
    assert.deepEqual(kinds, {
      privacy_policy: 'acknowledgement', terms: 'contractual',
      dpa: 'contractual', cookie_policy: 'acknowledgement',
    });
    const body = must(privacy.document('terms'));
    assert.match(JSON.stringify(body), /PENDIENTE|borrador/i);
    assert.equal(privacy.document('no-existe').ok, false);

    // Versión o tipo incorrectos: rechazados, nada se registra agrupado.
    assert.equal((await privacy.accept(ctx('owner'),
      { documentId: 'terms', version: 'vieja', kind: 'contractual' })).ok, false);
    assert.equal((await privacy.accept(ctx('owner'),
      { documentId: 'terms', version: LEGAL_DOCUMENT_VERSION, kind: 'consent' })).ok, false);

    const first = must(await privacy.accept(ctx('owner'),
      { documentId: 'terms', version: LEGAL_DOCUMENT_VERSION, kind: 'contractual' }));
    assert.deepEqual(first, { accepted: true, alreadyAccepted: false });
    const again = must(await privacy.accept(ctx('owner'),
      { documentId: 'terms', version: LEGAL_DOCUMENT_VERSION, kind: 'contractual' }));
    assert.deepEqual(again, { accepted: true, alreadyAccepted: true });
    const rows = await repo.listLegalAcceptances();
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.userId, 'user-1');
    assert.equal(rows[0]!.tenantId, DEFAULT_TENANT_ID);
    assert.equal(rows[0]!.method, 'web_checkbox');
    assert.ok(rows[0]!.acceptedAt);
    const after = await privacy.overview(ctx('owner'));
    assert.ok(after.documents.find((d) => d.id === 'terms')!.acceptedAt);
    assert.equal(after.documents.find((d) => d.id === 'dpa')!.acceptedAt, null);
  });
  repo.close();
});

test('cookies: solo técnicas, sin banner, rechazo por defecto y registro de decisiones', async () => {
  const { repo, privacy } = setup();
  await inTenant(async () => {
    const overview = await privacy.overview(ctx('employee'));
    assert.equal(overview.cookieNotice.essentialOnly, true);
    assert.equal(overview.cookieNotice.bannerRequired, false);
    assert.ok(overview.cookieNotice.cookies.every((c) => c.category === 'technical'));
    assert.deepEqual(
      { p: overview.cookiePreferences.preferences, a: overview.cookiePreferences.analytics, ad: overview.cookiePreferences.advertising },
      { p: false, a: false, ad: false });
    assert.equal(overview.cookiePreferences.action, null);

    must(await privacy.saveCookiePreferences(ctx('employee'), { action: 'reject_non_essential' }));
    must(await privacy.saveCookiePreferences(ctx('employee'),
      { action: 'configure', preferences: { preferences: true, analytics: false, advertising: false } }));
    const withdrawn = must(await privacy.saveCookiePreferences(ctx('employee'), { action: 'withdraw' }));
    assert.deepEqual(withdrawn.preferences, { preferences: false, analytics: false, advertising: false });
    const history = await repo.listCookieConsents('user-1');
    assert.equal(history.length, 3);
    assert.ok(history.every((h) => h.policyVersion === LEGAL_DOCUMENT_VERSION));
    assert.equal((await privacy.saveCookiePreferences(ctx('employee'), { action: 'todo' })).ok, false);
  });
  repo.close();
});

test('solicitudes de derechos: ciclo completo con plazo, responsable, resolución y eventos', async () => {
  const { repo, privacy } = setup();
  await inTenant(async () => {
    for (const type of PRIVACY_REQUEST_TYPES) {
      const created = must(await privacy.createRequest(ctx('employee'), { type, details: `Quiero ${type}` })) as any;
      assert.equal(created.status, 'pending');
      assert.ok(Date.parse(created.dueAt) > Date.parse(created.createdAt));
    }
    assert.equal((await privacy.createRequest(ctx('employee'), { type: 'borrar-todo' })).ok, false);

    const mine = (await privacy.overview(ctx('employee'))).requests;
    assert.equal(mine.length, PRIVACY_REQUEST_TYPES.length);
    const erasure = mine.find((r) => r.type === 'erasure')!;

    // Un empleado no gestiona; cerrar sin resolución o sin constancia de retención, tampoco.
    assert.equal((await privacy.updateRequest(ctx('employee'), erasure.id, { status: 'resolved', resolution: 'x' })).ok, false);
    assert.equal((await privacy.updateRequest(ctx('admin'), erasure.id, { status: 'resolved' })).ok, false);
    assert.equal((await privacy.updateRequest(ctx('admin'), erasure.id,
      { status: 'resolved', resolution: 'Borrado todo sin más' })).ok, false);
    const resolved = must(await privacy.updateRequest(ctx('admin'), erasure.id, {
      status: 'resolved', assignedTo: 'Privacidad',
      resolution: 'Datos operativos suprimidos; se conservan facturas por obligación legal contable y fiscal.',
      note: 'Verificada identidad',
    })) as any;
    assert.equal(resolved.status, 'resolved');
    assert.ok(resolved.resolvedAt);

    const detail = must(await privacy.requestEvents(ctx('admin'), erasure.id)) as any;
    assert.ok(detail.events.length >= 2);
    assert.equal(detail.events[0].action, 'created');
    // Otro usuario sin gestión no ve la solicitud ajena.
    assert.equal((await privacy.requestEvents(ctx('employee', 'user-2'), erasure.id)).ok, false);
    assert.equal((await privacy.overview(ctx('employee', 'user-2'))).requests.length, 0);
    // Owner/admin ven todas las de la empresa.
    assert.equal((await privacy.overview(ctx('admin'))).requests.length, PRIVACY_REQUEST_TYPES.length);
  });
  repo.close();
});

test('incidentes: registro con plazo 72 h, gestión y permisos', async () => {
  const { repo, privacy } = setup();
  await inTenant(async () => {
    assert.equal((await privacy.createIncident(ctx('manager'), { type: 'Acceso no autorizado' })).ok, false);
    const detectedAt = '2026-12-15T10:00:00.000Z';
    const incident = must(await privacy.createIncident(ctx('admin'), {
      type: 'Acceso no autorizado', description: 'Intento detectado', dataCategories: 'correos',
      affectedUsersCount: 3, riskLevel: 'high', measures: 'Sesiones revocadas', detectedAt,
    })) as any;
    assert.equal(incident.status, 'detected');
    assert.equal(incident.authorityNotificationDueAt, '2026-12-18T10:00:00.000Z');
    const updated = must(await privacy.updateIncident(ctx('owner'), incident.id, {
      status: 'notified', authorityNotified: true, usersNotified: true,
      measures: 'Contenido y notificado', resolution: 'Sin exfiltración confirmada',
    })) as any;
    assert.ok(updated.authorityNotifiedAt);
    assert.ok(updated.usersNotifiedAt);
    // Empleado/manager no ven incidentes en el resumen.
    assert.equal((await privacy.overview(ctx('employee'))).incidents.length, 0);
    assert.equal((await privacy.overview(ctx('admin'))).incidents.length, 1);
  });
  repo.close();
});

test('exportación: permisos, sin secretos, CSV/ZIP válidos', async () => {
  const { repo, privacy } = setup();
  await inTenant(async () => {
    assert.equal((await privacy.exportData(ctx('manager'))).ok, false);
    assert.equal((await privacy.exportData(ctx('employee'))).ok, false);
    const data = must(await privacy.exportData(ctx('admin')));
    const serialized = JSON.stringify(data);
    assert.ok(!/passwordHash|tokenHash|sk_live|sk_test/.test(serialized));
    assert.match(String(data.note), /No incluye contraseñas/);
    const files = exportFiles(data);
    assert.ok(files.some((f) => f.name === 'brandium-export.json'));
    assert.ok(files.some((f) => f.name.endsWith('.csv')));
    const zip = buildZip(files);
    assert.equal(new TextDecoder().decode(zip.slice(0, 2)), 'PK');
    assert.equal(toCsv([{ a: 'x,y', b: 1 }]), 'a,b\n"x,y",1\n');
  });
  repo.close();
});

test('aislamiento: privacidad de una empresa no se ve en otra', async () => {
  const { repo, privacy } = setup();
  const tenantB = TENANT_B;
  await inTenant(async () => {
    must(await privacy.createRequest(ctx('owner'), { type: 'access', details: 'De la empresa A' }));
    must(await privacy.createIncident(ctx('owner'), { type: 'Incidente A' }));
    must(await privacy.accept(ctx('owner'),
      { documentId: 'dpa', version: LEGAL_DOCUMENT_VERSION, kind: 'contractual' }));
  });
  await inTenant(async () => {
    const overviewB = await privacy.overview(ctx('owner', 'user-1', tenantB));
    assert.equal(overviewB.requests.length, 0);
    assert.equal(overviewB.incidents.length, 0);
    assert.equal(overviewB.documents.find((d) => d.id === 'dpa')!.acceptedAt, null);
    assert.equal((await repo.listPrivacyRequests()).length, 0);
  }, tenantB);
  repo.close();
});

test('eliminación: solo owner, nombre exacto y contraseña; suspende sin borrar retención legal', async () => {
  const { repo, privacy, auth } = setup(false);
  const registered = must(await inTenant(() => auth.setup(
    { name: 'Ana', email: 'ana@bar.es', password: PW, companyName: 'Bar Ana' }, '127.0.0.1')));
  const ownerId = registered.user.id;
  const tenantId = registered.tenant!.id;
  await runWithTenant({ tenantId, userId: ownerId, role: 'owner' }, async () => {
    const owner = ctx('owner', ownerId, tenantId);
    assert.equal((await privacy.requestDeletion(ctx('admin', ownerId, tenantId),
      { confirmName: 'Bar Ana', password: PW }, 'Bar Ana', 'Bar Ana')).ok, false);
    assert.equal((await privacy.requestDeletion(owner,
      { confirmName: 'Otro', password: PW }, 'Bar Ana', 'Bar Ana')).ok, false);
    assert.equal((await privacy.requestDeletion(owner,
      { confirmName: 'Bar Ana', password: 'incorrecta-123' }, 'Bar Ana', 'Bar Ana')).ok, false);
    const done = must(await privacy.requestDeletion(owner,
      { confirmName: 'Bar Ana', password: PW }, 'Bar Ana', 'Bar Ana'));
    assert.equal(done.status, 'suspended_pending_erasure');
    assert.match(done.retentionNotice, /obligaciones legales/);
    assert.match(done.retentionNotice, /copias de seguridad/);
    const tenant = await repo.getTenant(tenantId);
    assert.equal(tenant!.status, 'suspended');
    const requests = await repo.listPrivacyRequests();
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.type, 'erasure');
    assert.match(requests[0]!.details, /sin borrado inmediato/);
  });
  repo.close();
});

test('permisos S6: rutas clasificadas, nada abierto por olvido', () => {
  assert.equal(requiredPermission('GET', '/api/privacy'), 'authenticated');
  assert.equal(requiredPermission('GET', '/api/privacy/document'), 'authenticated');
  assert.equal(requiredPermission('POST', '/api/privacy/accept'), 'authenticated');
  assert.equal(requiredPermission('POST', '/api/privacy/cookie-preferences'), 'authenticated');
  assert.equal(requiredPermission('POST', '/api/privacy/requests'), 'authenticated');
  assert.equal(requiredPermission('PUT', '/api/privacy/requests/x'), 'privacy:manage');
  assert.equal(requiredPermission('POST', '/api/privacy/incidents'), 'privacy:manage');
  assert.equal(requiredPermission('GET', '/api/privacy/export'), 'privacy:export');
  assert.equal(requiredPermission('POST', '/api/privacy/delete-account'), 'privacy:export');
});

// ───── HTTP: centro de privacidad con sesiones reales ─────

describe('S6 por HTTP', () => {
  let server: Server;
  let url = '';
  let repo: SqliteRepository;
  before(async () => {
    repo = new SqliteRepository(':memory:');
    const kitchen = new KitchenService({ repo });
    const purchasing = new PurchasingService({ repo });
    const finance = new FinanceService({ repo });
    const settings = new SettingsService(repo);
    const audit = new AuditService(repo);
    const auth = new AuthService({ store: repo, hash: fastHash, verify: fastVerify });
    const admin = {
      auth, settings, audit,
      backup: new BackupService({ store: repo, dbPath: ':memory:' }),
      privacy: new PrivacyService({
        store: repo, privacy: repo, repo, settings,
        confirmPassword: (userId, password) => auth.confirmPassword(userId, password),
      }),
    };
    const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'web');
    server = createApp(kitchen, webRoot, purchasing, finance, undefined, undefined, admin);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => { server.close(); repo.close(); });

  const csrfOf = (cookie: string): string =>
    /(?:^|;\s*)brandium_csrf=([^;]+)/.exec(cookie)?.[1] ?? '';
  async function call(method: string, path: string, body?: unknown, cookie = '') {
    const csrf = csrfOf(cookie);
    const res = await fetch(url + path, {
      method,
      headers: {
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
        ...(csrf && method !== 'GET' ? { 'x-csrf-token': csrf } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json: any = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* descarga */ }
    return { status: res.status, json, text, headers: res.headers };
  }
  const cookieOf = (r: { headers: Headers }) =>
    r.headers.getSetCookie().map((c) => c.split(';')[0]!).join('; ');

  test('flujo: resumen, aceptación, cookies, derechos, exportación y empleado limitado', async () => {
    assert.equal((await call('GET', '/api/privacy')).status, 401);
    const setupRes = await call('POST', '/api/auth/setup',
      { name: 'Ana', email: 'ana@bar.es', password: PW, companyName: 'Bar Ana' });
    assert.equal(setupRes.status, 201);
    const owner = cookieOf(setupRes);

    const overview = await call('GET', '/api/privacy', undefined, owner);
    assert.equal(overview.status, 200);
    assert.equal(overview.json.documents.length, 4);
    assert.equal(overview.json.cookieNotice.bannerRequired, false);
    assert.equal(overview.json.canExport, true);

    const doc = await call('GET', '/api/privacy/document?document=privacy_policy', undefined, owner);
    assert.equal(doc.status, 200);
    assert.match(JSON.stringify(doc.json), /PENDIENTE|borrador/i);

    const accept = await call('POST', '/api/privacy/accept',
      { documentId: 'terms', version: LEGAL_DOCUMENT_VERSION, kind: 'contractual' }, owner);
    assert.equal(accept.status, 200);

    const cookies = await call('POST', '/api/privacy/cookie-preferences',
      { action: 'reject_non_essential' }, owner);
    assert.equal(cookies.status, 200);
    assert.deepEqual(cookies.json.preferences, { preferences: false, analytics: false, advertising: false });

    const request = await call('POST', '/api/privacy/requests',
      { type: 'portability', details: 'Quiero mis datos' }, owner);
    assert.equal(request.status, 201);

    const jsonExport = await call('GET', '/api/privacy/export?format=json', undefined, owner);
    assert.equal(jsonExport.status, 200);
    assert.match(jsonExport.headers.get('content-disposition') ?? '', /brandium-export-.*\.json/);
    assert.ok(!/passwordHash|tokenHash/.test(jsonExport.text));
    const zipExport = await call('GET', '/api/privacy/export?format=zip', undefined, owner);
    assert.equal(zipExport.status, 200);
    assert.equal(zipExport.text.slice(0, 2), 'PK');
    const csvExport = await call('GET', '/api/privacy/export?format=csv&section=ingredients', undefined, owner);
    assert.equal(csvExport.status, 200);
    assert.match(csvExport.headers.get('content-type') ?? '', /text\/csv/);
    assert.equal((await call('GET', '/api/privacy/export?format=xml', undefined, owner)).status, 400);

    // Empleado: crea solicitudes y decide cookies, pero no exporta ni gestiona.
    const created = await call('POST', '/api/users',
      { name: 'Eva', email: 'eva@bar.es', password: PW, role: 'employee' }, owner);
    assert.equal(created.status, 201);
    const login = await call('POST', '/api/auth/login', { email: 'eva@bar.es', password: PW });
    assert.equal(login.status, 200);
    const employee = cookieOf(login);
    assert.equal((await call('GET', '/api/privacy/export?format=json', undefined, employee)).status, 403);
    assert.equal((await call('POST', '/api/privacy/incidents', { type: 'X' }, employee)).status, 403);
    assert.equal((await call('PUT', `/api/privacy/requests/${request.json.id}`,
      { status: 'resolved', resolution: 'x' }, employee)).status, 403);
    assert.equal((await call('POST', '/api/privacy/requests',
      { type: 'access', details: 'Mis datos' }, employee)).status, 201);
    const employeeOverview = await call('GET', '/api/privacy', undefined, employee);
    assert.equal(employeeOverview.json.canExport, false);
    assert.equal(employeeOverview.json.requests.length, 1);
  });
});
