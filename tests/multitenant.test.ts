import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { SqliteRepository } from '../src/data/sqlite.ts';
import { KitchenService } from '../src/services/kitchenService.ts';
import { PurchasingService } from '../src/services/purchasingService.ts';
import { FinanceService } from '../src/services/financeService.ts';
import { AuthService } from '../src/services/authService.ts';
import { AuditService } from '../src/services/auditService.ts';
import { SettingsService } from '../src/services/settingsService.ts';
import { BackupService } from '../src/services/backupService.ts';
import { createApp } from '../src/server/http.ts';
import { DEFAULT_TENANT_ID } from '../src/shared/tenancy.ts';
import { TenantContextError, runWithTenant, setStrictTenantContext, tenantContext } from '../src/tenancy/context.ts';

/**
 * Aislamiento multi-tenant (S2) sobre SQLite + HTTP: dos empresas no se ven ni se tocan,
 * nadie entra en una empresa sin membresía y los roles de empresa limitan de verdad.
 * La parte de PostgreSQL/RLS vive en tests/multitenant.postgres.test.ts.
 */

const PW = 'Clave-segura-2026';
const tomato = { name: 'Tomate', category: 'Verdura', supplier: '', purchasePrice: '2', purchaseQuantity: '1', purchaseUnit: 'kg', consumptionUnit: 'g', wastePct: '0' };

let server: Server;
let repo: SqliteRepository;
let url = '';
let dir = '';
let dbPath = '';

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'brandium-mt-'));
  dbPath = join(dir, 'b.db');
  repo = new SqliteRepository(dbPath);
  const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'web');
  const admin = {
    auth: new AuthService({ store: repo }),
    settings: new SettingsService(repo),
    audit: new AuditService(repo),
    backup: new BackupService({ store: repo, dbPath }),
  };
  server = createApp(new KitchenService({ repo }), webRoot, new PurchasingService({ repo }), new FinanceService({ repo }), undefined, undefined, admin);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => { server.close(); repo.close(); rmSync(dir, { recursive: true, force: true }); });

const csrfOf = (cookie: string): string =>
  /(?:^|;\s*)brandium_csrf=([^;]+)/.exec(cookie)?.[1] ?? '';
async function call(method: string, path: string, body?: unknown, cookie = '') {
  const csrf = csrfOf(cookie);
  const res = await fetch(url + path, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
      // CSRF (S3): las mutaciones autenticadas llevan la cabecera desde la cookie.
      ...(csrf && method !== 'GET' ? { 'x-csrf-token': csrf } : {}),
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

let ana = ''; // propietaria de la empresa histórica y de la segunda
let secondTenantId = '';
let ingredientA = '';

test('alta: la primera propietaria nace en la empresa histórica y ve su empresa', async () => {
  const created = await call('POST', '/api/auth/setup', { name: 'Ana', email: 'ana@bar.es', password: PW });
  assert.equal(created.status, 201);
  ana = cookieOf(created);
  assert.equal(created.json.tenant.id, DEFAULT_TENANT_ID);
  assert.equal(created.json.user.tenantRole, 'owner');
  const st = await call('GET', '/api/auth/status', undefined, ana);
  assert.equal(st.json.tenant.id, DEFAULT_TENANT_ID);
  assert.equal(st.json.memberships.length, 1);
  const made = await call('POST', '/api/ingredients', tomato, ana);
  assert.equal(made.status, 201);
  ingredientA = made.json.id;
});

test('crear otra empresa: datos separados y cambio de empresa activa', async () => {
  const created = await call('POST', '/api/tenants', { name: 'Bar Dos' }, ana);
  assert.equal(created.status, 201);
  secondTenantId = created.json.tenant.id;
  assert.notEqual(secondTenantId, DEFAULT_TENANT_ID);

  // Cambiar a la nueva: no se ve el tomate de la primera.
  const switched = await call('POST', '/api/tenants/switch', { tenantId: secondTenantId }, ana);
  assert.equal(switched.status, 200);
  const list = await call('GET', '/api/ingredients', undefined, ana);
  assert.equal(list.status, 200);
  assert.equal(list.json.length, 0, 'la empresa nueva empieza vacía');

  // ID manipulado de la otra empresa: no existe aquí (ni leer, ni editar, ni borrar).
  assert.equal((await call('PUT', `/api/ingredients/${ingredientA}`, { ...tomato, name: 'Robado' }, ana)).status, 404);
  assert.equal((await call('DELETE', `/api/ingredients/${ingredientA}`, undefined, ana)).status, 404);
  assert.equal((await call('GET', `/api/ingredients/${ingredientA}/history`, undefined, ana)).status, 404);

  // Mismo nombre en la otra empresa: permitido, son empresas distintas.
  const made2 = await call('POST', '/api/ingredients', tomato, ana);
  assert.equal(made2.status, 201);
  assert.notEqual(made2.json.id, ingredientA);

  // Ajustes separados por empresa.
  await call('PUT', '/api/settings', { businessName: 'Bar Dos', defaultVatPct: '21', defaultTargetFoodCostPct: '30' }, ana);
  const back = await call('POST', '/api/tenants/switch', { tenantId: DEFAULT_TENANT_ID }, ana);
  assert.equal(back.status, 200);
  const listA = await call('GET', '/api/ingredients', undefined, ana);
  assert.equal(listA.json.length, 1);
  assert.equal(listA.json[0].name, 'Tomate', 'el tomate original no fue tocado desde la otra empresa');
  const settingsA = await call('GET', '/api/settings', undefined, ana);
  assert.notEqual(settingsA.json.businessName, 'Bar Dos');
});

test('sin membresía no se entra: cambiar a una empresa ajena devuelve 403', async () => {
  // Bea se crea en la empresa histórica como empleada; no pertenece a Bar Dos.
  const made = await call('POST', '/api/users', { name: 'Bea', email: 'bea@bar.es', password: PW, role: 'employee' }, ana);
  assert.equal(made.status, 201);
  assert.equal(made.json.tenantRole, 'employee');
  const bea = cookieOf(await call('POST', '/api/auth/login', { email: 'bea@bar.es', password: PW }));
  const denied = await call('POST', '/api/tenants/switch', { tenantId: secondTenantId }, bea);
  assert.equal(denied.status, 403);
  assert.equal(denied.json.code, 'not_a_member');
  const mine = await call('GET', '/api/tenants', undefined, bea);
  assert.equal(mine.json.memberships.length, 1, 'solo ve su empresa');
});

test('empleado no hace operaciones de propietario ni escribe datos', async () => {
  const bea = cookieOf(await call('POST', '/api/auth/login', { email: 'bea@bar.es', password: PW }));
  assert.equal((await call('GET', '/api/ingredients', undefined, bea)).status, 200, 'lee');
  assert.equal((await call('POST', '/api/ingredients', { ...tomato, name: 'Cebolla' }, bea)).status, 403);
  assert.equal((await call('GET', '/api/users', undefined, bea)).status, 403);
  assert.equal((await call('GET', '/api/tenants/current/members', undefined, bea)).status, 403);
  assert.equal((await call('POST', '/api/tenants/current/invitations', { email: 'x@bar.es', role: 'employee' }, bea)).status, 403);
  assert.equal((await call('PUT', '/api/tenants/current', { name: 'Hackeado' }, bea)).status, 403);
  assert.equal((await call('GET', '/api/backup', undefined, bea)).status, 403);
  assert.equal((await call('PUT', '/api/settings', { businessName: 'X', defaultVatPct: '10', defaultTargetFoodCostPct: '30' }, bea)).status, 403);
});

test('administrador gestiona gestores/empleados pero no propietarios ni copias', async () => {
  const made = await call('POST', '/api/users', { name: 'Leo', email: 'leo@bar.es', password: PW, role: 'admin' }, ana);
  assert.equal(made.status, 201);
  assert.equal(made.json.tenantRole, 'admin');
  const leo = cookieOf(await call('POST', '/api/auth/login', { email: 'leo@bar.es', password: PW }));
  assert.equal((await call('GET', '/api/users', undefined, leo)).status, 200);
  assert.equal((await call('GET', '/api/audit', undefined, leo)).status, 200);
  assert.equal((await call('PUT', '/api/settings', { businessName: 'Bar Uno', defaultVatPct: '10', defaultTargetFoodCostPct: '30' }, leo)).status, 200);
  assert.equal((await call('GET', '/api/backup', undefined, leo)).status, 403, 'copias solo propietario');
  assert.equal((await call('POST', '/api/users', { name: 'Eva', email: 'eva@bar.es', password: PW, role: 'owner' }, leo)).status, 403);
  assert.equal((await call('POST', '/api/users', { name: 'Eva', email: 'eva@bar.es', password: PW, role: 'admin' }, leo)).status, 403);
  assert.equal((await call('POST', '/api/users', { name: 'Eva', email: 'eva@bar.es', password: PW, role: 'manager' }, leo)).status, 201);
  // No puede degradar a la propietaria.
  const members = await call('GET', '/api/tenants/current/members', undefined, leo);
  const anaMember = members.json.find((m: any) => m.email === 'ana@bar.es');
  assert.equal((await call('PUT', `/api/tenants/current/members/${anaMember.userId}`, { role: 'employee' }, leo)).status, 403);
  assert.equal((await call('DELETE', `/api/tenants/current/members/${anaMember.userId}`, undefined, leo)).status, 403);
});

test('invitación: solo el correo invitado puede aceptarla y entra con su rol', async () => {
  // Cambiar a Bar Dos e invitar a Bea (que ya tiene cuenta) como gestora.
  await call('POST', '/api/tenants/switch', { tenantId: secondTenantId }, ana);
  const inv = await call('POST', '/api/tenants/current/invitations', { email: 'bea@bar.es', role: 'manager' }, ana);
  assert.equal(inv.status, 201);
  assert.ok(inv.json.token);
  assert.ok(!('tokenHash' in inv.json.invitation));
  // Duplicada pendiente: 409.
  assert.equal((await call('POST', '/api/tenants/current/invitations', { email: 'bea@bar.es', role: 'manager' }, ana)).status, 409);

  // Leo no puede aceptarla: es para otro correo.
  const leo = cookieOf(await call('POST', '/api/auth/login', { email: 'leo@bar.es', password: PW }));
  assert.equal((await call('POST', '/api/invitations/accept', { token: inv.json.token }, leo)).status, 403);
  assert.equal((await call('POST', '/api/invitations/accept', { token: 'inventado' }, leo)).status, 404);

  // Bea la acepta, cambia a Bar Dos y allí es gestora (puede escribir).
  const bea = cookieOf(await call('POST', '/api/auth/login', { email: 'bea@bar.es', password: PW }));
  const accepted = await call('POST', '/api/invitations/accept', { token: inv.json.token }, bea);
  assert.equal(accepted.status, 200);
  assert.equal(accepted.json.role, 'manager');
  assert.equal((await call('POST', '/api/tenants/switch', { tenantId: secondTenantId }, bea)).status, 200);
  assert.equal((await call('POST', '/api/ingredients', { ...tomato, name: 'Pimiento' }, bea)).status, 201);
  // Reutilizar el código ya no vale.
  assert.equal((await call('POST', '/api/invitations/accept', { token: inv.json.token }, bea)).status, 404);
  // Volver Ana a la empresa histórica para el resto de pruebas.
  await call('POST', '/api/tenants/switch', { tenantId: DEFAULT_TENANT_ID }, ana);
});

test('retirar un miembro le quita el acceso a esa empresa al instante', async () => {
  await call('POST', '/api/tenants/switch', { tenantId: secondTenantId }, ana);
  const members = await call('GET', '/api/tenants/current/members', undefined, ana);
  const beaMember = members.json.find((m: any) => m.email === 'bea@bar.es');
  assert.equal((await call('DELETE', `/api/tenants/current/members/${beaMember.userId}`, undefined, ana)).status, 200);
  const bea = cookieOf(await call('POST', '/api/auth/login', { email: 'bea@bar.es', password: PW }));
  assert.equal((await call('POST', '/api/tenants/switch', { tenantId: secondTenantId }, bea)).status, 403);
  await call('POST', '/api/tenants/switch', { tenantId: DEFAULT_TENANT_ID }, ana);
});

test('con varias empresas, la copia SQLite entera no se descarga desde una empresa', async () => {
  assert.equal((await call('GET', '/api/backup', undefined, ana)).status, 500);
});

test('sin contexto de empresa en modo estricto, el acceso a datos falla de forma segura', async () => {
  setStrictTenantContext(true);
  try {
    assert.throws(() => tenantContext(), TenantContextError);
    await assert.rejects(() => repo.listIngredients(), TenantContextError);
  } finally {
    setStrictTenantContext(false);
  }
});

test('contextos concurrentes de dos empresas no se mezclan', async () => {
  const seen: string[] = [];
  await Promise.all([DEFAULT_TENANT_ID, secondTenantId].map((tenantId) =>
    runWithTenant({ tenantId, userId: null, role: 'owner' }, async () => {
      for (let i = 0; i < 5; i++) {
        await new Promise((r) => setTimeout(r, 2));
        assert.equal(tenantContext().tenantId, tenantId);
        const list = await repo.listIngredients();
        seen.push(`${tenantId}:${list.map((x) => x.name).sort().join(',')}`);
      }
    })));
  assert.ok(seen.filter((s) => s.startsWith(DEFAULT_TENANT_ID)).every((s) => s.endsWith(':Tomate')));
  assert.ok(seen.filter((s) => s.startsWith(secondTenantId)).every((s) => s.endsWith(':Pimiento,Tomate')));
});
