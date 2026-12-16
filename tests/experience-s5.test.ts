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
import { ExperienceService } from '../src/services/experienceService.ts';
import { createApp } from '../src/server/http.ts';
import { requiredPermission } from '../src/server/permissions.ts';
import { DEFAULT_TENANT_ID, type TenantContext } from '../src/shared/tenancy.ts';
import { runWithTenant } from '../src/tenancy/context.ts';
import type { ServiceResult } from '../src/services/result.ts';

/**
 * S5 · SaaS Experience: onboarding pausable/reanudable, dashboard con datos reales,
 * notificaciones persistentes sin falsos avisos, permisos y aislamiento por empresa.
 */

const PW = 'Clave-segura-2026';
const fastHash = async (p: string) => `fast:${p}`;
const fastVerify = async (p: string, h: string) => h === `fast:${p}`;
function must<T>(r: ServiceResult<T>): T {
  assert.ok(r.ok, r.ok ? '' : `${r.status} ${r.error} ${JSON.stringify(r.errors ?? '')}`);
  return r.value;
}
const ownerCtx = (tenantId = DEFAULT_TENANT_ID): TenantContext =>
  ({ tenantId, userId: 'owner-1', role: 'owner' });

function setup() {
  const repo = new SqliteRepository(':memory:');
  const kitchen = new KitchenService({ repo });
  const purchasing = new PurchasingService({ repo });
  const finance = new FinanceService({ repo });
  const settings = new SettingsService(repo);
  const audit = new AuditService(repo);
  const experience = new ExperienceService({
    store: repo, settings, kitchen, purchasing, finance, audit,
  });
  return { repo, kitchen, purchasing, finance, settings, audit, experience };
}
const inTenant = <T>(fn: () => Promise<T>, tenantId = DEFAULT_TENANT_ID) =>
  runWithTenant({ tenantId, userId: 'owner-1', role: 'owner' }, fn);

// ───── Onboarding: acceso, continuación, recuperación, empresa ─────

test('onboarding nuevo: pendiente en paso 1, sin datos obligatorios', async () => {
  const { repo, experience } = setup();
  const state = await inTenant(() => experience.onboarding());
  assert.equal(state.status, 'pending');
  assert.equal(state.step, 1);
  assert.deepEqual(state.completedSteps, []);
  assert.equal(state.facts.ingredientCount, 0);
  repo.close();
});

test('onboarding: avanzar guarda perfil, pausar y reanudar recupera el paso', async () => {
  const { repo, experience, settings } = setup();
  await inTenant(async () => {
    must(await experience.saveOnboardingStep(ownerCtx(), { step: 1, action: 'next' }));
    const s2 = must(await experience.saveOnboardingStep(ownerCtx(), {
      step: 2, action: 'next',
      settings: {
        businessName: 'Bar Ana', establishmentType: 'bar', address: 'Calle Sol 1',
        country: 'es', currency: 'eur', timezone: 'Europe/Madrid',
      },
    }));
    assert.equal(s2.step, 3);
    assert.deepEqual(s2.completedSteps, [1, 2]);
    const paused = must(await experience.saveOnboardingStep(ownerCtx(), {
      step: 3, action: 'pause', settings: { employeesCount: 4, serviceType: 'mixto' },
    }));
    assert.equal(paused.status, 'in_progress');
    assert.equal(paused.step, 3);
  });
  // "Recargar": el estado persiste por empresa y se reanuda donde se quedó.
  const resumed = await inTenant(() => experience.onboarding());
  assert.equal(resumed.step, 3);
  assert.equal(resumed.settings.businessName, 'Bar Ana');
  assert.equal(resumed.settings.country, 'ES');
  assert.equal(resumed.settings.currency, 'EUR');
  assert.equal(resumed.settings.employeesCount, '4');
  const saved = await inTenant(() => settings.get());
  assert.equal(saved.establishmentType, 'bar');
  repo.close();
});

test('onboarding: saltar, completar y reiniciar; validación de perfil y pasos', async () => {
  const { repo, experience } = setup();
  await inTenant(async () => {
    const skipped = must(await experience.saveOnboardingStep(ownerCtx(), { step: 2, action: 'skip' }));
    assert.equal(skipped.status, 'skipped');
    const restarted = must(await experience.saveOnboardingStep(ownerCtx(), { step: 1, action: 'restart' }));
    assert.equal(restarted.status, 'in_progress');
    assert.equal(restarted.step, 1);
    const done = must(await experience.saveOnboardingStep(ownerCtx(), { step: 6, action: 'complete' }));
    assert.equal(done.status, 'completed');
    assert.ok(done.completedAt);
    const badStep = await experience.saveOnboardingStep(ownerCtx(), { step: 9, action: 'next' });
    assert.equal(badStep.ok, false);
    const badProfile = await experience.saveOnboardingStep(ownerCtx(), {
      step: 2, action: 'next', settings: { timezone: 'Marte/Olympus', currency: 'EURO' },
    });
    assert.equal(badProfile.ok, false);
    if (!badProfile.ok) {
      assert.ok(badProfile.errors?.timezone);
      assert.ok(badProfile.errors?.currency);
    }
  });
  repo.close();
});

test('onboarding: empleado no puede configurar la empresa (403)', async () => {
  const { repo, experience } = setup();
  const r = await inTenant(() => experience.saveOnboardingStep(
    { tenantId: DEFAULT_TENANT_ID, userId: 'emp-1', role: 'employee' },
    { step: 1, action: 'next' },
  ));
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.status, 403);
  repo.close();
});

// ───── Dashboard: vacío honesto y con datos reales, periodos ─────

test('dashboard vacío: sin cifras inventadas, finanzas a cero y onboarding pendiente', async () => {
  const { repo, experience } = setup();
  const dash = must(await inTenant(() => experience.dashboard(ownerCtx(), { months: 6 })));
  assert.equal(dash.recipeCount, 0);
  assert.equal(dash.avgFoodCostPct, null);
  assert.ok(dash.finance);
  assert.equal(dash.finance!.current.income, '0');
  assert.equal(dash.finance!.current.result, '0');
  assert.equal(dash.finance!.months.length, 6);
  assert.equal(dash.onboarding.status, 'pending');
  assert.equal(dash.notifications.unread, 0, 'sin hechos reales no hay notificaciones');
  repo.close();
});

test('dashboard con datos reales: ingresos, gastos, resultado y periodo seleccionable', async () => {
  const { repo, experience, finance } = setup();
  const month = new Date().toISOString().slice(0, 7);
  await inTenant(async () => {
    must(await finance.createEntry({
      kind: 'income', date: `${month}-05`, category: 'Ventas en sala', description: 'Ventas',
      net: '1000', vatPct: '10', paymentMethod: 'card', notes: '',
    }));
    must(await finance.createEntry({
      kind: 'expense', date: `${month}-06`, category: 'Personal', description: 'Nóminas',
      net: '400', vatPct: '0', paymentMethod: 'transfer', notes: '',
    }));
  });
  const dash = must(await inTenant(() => experience.dashboard(ownerCtx(), { month, months: 3 })));
  assert.equal(dash.finance!.month, month);
  assert.equal(dash.finance!.months.length, 3);
  assert.equal(dash.finance!.current.income, '1000');
  assert.equal(dash.finance!.current.expenses, '400');
  assert.equal(dash.finance!.current.result, '600');
  assert.equal(dash.period.month, month);
  repo.close();
});

// ───── Notificaciones: solo hechos reales, persistentes, leído/no leído ─────

test('notificaciones: stock agotado real genera aviso una sola vez y se marca leído', async () => {
  const { repo, experience, kitchen } = setup();
  await inTenant(async () => {
    must(await kitchen.createIngredient({
      name: 'Tomate', category: 'verdura', purchasePrice: '2', purchaseQuantity: '1',
      purchaseUnit: 'kg', consumptionUnit: 'g', wastePct: '0',
      stock: '0', minStock: '2',
    }));
    const first = await experience.listNotifications(ownerCtx());
    const stock = first.notifications.filter((n) => n.kind === 'inventory');
    assert.equal(stock.length, 1);
    assert.match(stock[0]!.title, /Tomate/);
    assert.equal(first.unread, first.notifications.length);
    // Sincronizar de nuevo no duplica el mismo hecho.
    const second = await experience.listNotifications(ownerCtx());
    assert.equal(second.notifications.length, first.notifications.length);
    // Marcar leída y marcar todas.
    const read = must(await experience.markRead(stock[0]!.id));
    assert.equal(read.unread, first.unread - 1);
    const all = await experience.markAllRead();
    assert.equal(all.unread, 0);
    const missing = await experience.markRead('00000000-0000-4000-8000-000000000000');
    assert.equal(missing.ok, false);
  });
  repo.close();
});

test('notificaciones: resultado negativo e invitación pendiente son hechos reales', async () => {
  const { repo, experience, finance } = setup();
  const month = new Date().toISOString().slice(0, 7);
  await inTenant(async () => {
    must(await finance.createEntry({
      kind: 'expense', date: `${month}-06`, category: 'Alquiler', description: 'Alquiler',
      net: '900', vatPct: '21', paymentMethod: 'transfer', notes: '',
    }));
    await repo.createInvitation({
      id: 'inv-1', tenantId: DEFAULT_TENANT_ID, email: 'nuevo@bar.es', role: 'employee',
      tokenHash: 'hash-inv-1', status: 'pending', invitedBy: null,
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      acceptedAt: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    const list = await experience.listNotifications(ownerCtx());
    assert.ok(list.notifications.some((n) => n.kind === 'finance' && /negativo/.test(n.title)));
    assert.ok(list.notifications.some((n) => n.kind === 'invitation'));
  });
  repo.close();
});

// ───── Aislamiento multi-tenant y esquema ─────

test('aislamiento: onboarding y notificaciones de una empresa no se ven en otra', async () => {
  const { repo, experience, kitchen } = setup();
  const other = '11111111-1111-4111-8111-111111111111';
  const now = new Date().toISOString();
  await repo.createTenant({
    id: other, name: 'Otra empresa', legalName: null, status: 'active', config: {},
    createdAt: now, updatedAt: now,
  });
  await inTenant(async () => {
    must(await experience.saveOnboardingStep(ownerCtx(), {
      step: 2, action: 'next', settings: { businessName: 'Bar Ana' },
    }));
    must(await kitchen.createIngredient({
      name: 'Tomate', category: 'verdura', purchasePrice: '2', purchaseQuantity: '1',
      purchaseUnit: 'kg', consumptionUnit: 'g', wastePct: '0', stock: '0', minStock: '1',
    }));
    await experience.listNotifications(ownerCtx());
  });
  const otherState = await inTenant(() => experience.onboarding(), other);
  assert.equal(otherState.status, 'pending');
  assert.notEqual(otherState.settings.businessName, 'Bar Ana');
  const otherNotes = await inTenant(
    () => experience.listNotifications(ownerCtx(other)), other);
  assert.equal(otherNotes.notifications.length, 0);
  assert.equal(SCHEMA_VERSION, 10);
  repo.close();
});

test('permisos S5: rutas clasificadas, nada abierto por olvido', () => {
  assert.equal(requiredPermission('GET', '/api/onboarding'), 'business:read');
  assert.equal(requiredPermission('PUT', '/api/onboarding'), 'settings:write');
  assert.equal(requiredPermission('GET', '/api/notifications'), 'authenticated');
  assert.equal(requiredPermission('POST', '/api/notifications/read-all'), 'authenticated');
  assert.equal(requiredPermission('POST', '/api/account/close'), 'tenant:admin');
});

// ───── HTTP: navegación/cuenta/perfil/cierre con sesiones reales ─────

describe('S5 por HTTP', () => {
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
    const admin = {
      auth: new AuthService({ store: repo, hash: fastHash, verify: fastVerify }),
      settings, audit,
      backup: new BackupService({ store: repo, dbPath: ':memory:' }),
      experience: new ExperienceService({
        store: repo, settings, kitchen, purchasing, finance, audit,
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
    try { json = text ? JSON.parse(text) : null; } catch { /* sin JSON */ }
    return { status: res.status, json, headers: res.headers };
  }
  const cookieOf = (r: { headers: Headers }) =>
    r.headers.getSetCookie().map((c) => c.split(';')[0]!).join('; ');

  test('flujo: onboarding, dashboard por periodo, perfil, empleado limitado y cierre', async () => {
    const setupRes = await call('POST', '/api/auth/setup',
      { name: 'Ana', email: 'ana@bar.es', password: PW, companyName: 'Bar Ana' });
    assert.equal(setupRes.status, 201);
    const owner = cookieOf(setupRes);

    const onboarding = await call('GET', '/api/onboarding', undefined, owner);
    assert.equal(onboarding.status, 200);
    assert.equal(onboarding.json.status, 'pending');

    const saved = await call('PUT', '/api/onboarding',
      { step: 2, action: 'next', settings: { businessName: 'Bar Ana', establishmentType: 'bar' } }, owner);
    assert.equal(saved.status, 200);
    assert.equal(saved.json.step, 3);

    const dash = await call('GET', '/api/dashboard?months=3', undefined, owner);
    assert.equal(dash.status, 200);
    assert.equal(dash.json.finance.months.length, 3);
    assert.equal(dash.json.onboarding.step, 3);
    const badMonths = await call('GET', '/api/dashboard?months=99', undefined, owner);
    assert.equal(badMonths.status, 400);

    const notes = await call('GET', '/api/notifications', undefined, owner);
    assert.equal(notes.status, 200);
    assert.equal(notes.json.unread, 0);
    const readAll = await call('POST', '/api/notifications/read-all', {}, owner);
    assert.equal(readAll.status, 200);

    const profile = await call('PUT', '/api/auth/profile', { name: 'Ana García', role: 'owner' }, owner);
    assert.equal(profile.status, 200);
    assert.equal(profile.json.name, 'Ana García');

    // Empleado: lee onboarding/notificaciones, no configura ni cierra.
    const created = await call('POST', '/api/users',
      { name: 'Eva', email: 'eva@bar.es', password: PW, role: 'viewer' }, owner);
    assert.equal(created.status, 201);
    const login = await call('POST', '/api/auth/login', { email: 'eva@bar.es', password: PW });
    const employee = cookieOf(login);
    assert.equal((await call('GET', '/api/notifications', undefined, employee)).status, 200);
    assert.equal((await call('PUT', '/api/onboarding', { step: 1, action: 'next' }, employee)).status, 403);
    assert.equal((await call('POST', '/api/account/close', { confirmName: 'Bar Ana' }, employee)).status, 403);

    // Cierre: exige nombre exacto; al cerrar, la sesión deja de valer.
    const wrong = await call('POST', '/api/account/close', { confirmName: 'Otro' }, owner);
    assert.equal(wrong.status, 400);
    const closed = await call('POST', '/api/account/close', { confirmName: 'Bar Ana' }, owner);
    assert.equal(closed.status, 200);
    assert.equal(closed.json.status, 'suspended');
    const afterClose = await call('GET', '/api/dashboard', undefined, owner);
    assert.equal(afterClose.status, 401);

    const anon = await call('GET', '/api/onboarding');
    assert.equal(anon.status, 401);
  });
});
