import { test } from 'node:test';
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
import { BetaService } from '../src/services/betaService.ts';
import { createApp } from '../src/server/http.ts';
import { requiredPermission } from '../src/server/permissions.ts';
import { DEFAULT_TENANT_ID, type TenantContext } from '../src/shared/tenancy.ts';
import { runWithTenant } from '../src/tenancy/context.ts';
import type { ServiceResult } from '../src/services/result.ts';

/**
 * S8 · Beta privada: feedback clasificado por empresa sin ver el de otros,
 * permisos de gestión, métricas internas y definición medible de activación.
 * Solo preparación: ningún contacto comercial ni pago real se prueba aquí.
 */

const NOW = '2026-12-15T12:00:00.000Z';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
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

function setup(seed = true) {
  const repo = new SqliteRepository(':memory:');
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
  const kitchen = new KitchenService({ repo });
  const purchasing = new PurchasingService({ repo });
  const finance = new FinanceService({ repo });
  const audit = new AuditService(repo);
  const experience = new ExperienceService({ store: repo, settings, kitchen, purchasing, finance, audit });
  const beta = new BetaService({
    beta: repo, store: repo, repo, experience, now: () => new Date(NOW),
  });
  return { repo, settings, kitchen, purchasing, finance, audit, experience, beta };
}

test('esquema SQLite v11 (beta v9 + ventas v10 + importación v11)', () => {
  assert.equal(SCHEMA_VERSION, 14);
});

test('feedback: crear clasificado, validar y gestionar estados con permisos', async () => {
  const { repo, beta } = setup();
  await inTenant(async () => {
    const created = must(await beta.createFeedback(ctx('employee'), {
      kind: 'usability', module: 'kitchen', severity: 'high',
      title: 'No encuentro el precio de venta', details: 'Busqué en la receta.', satisfaction: 3,
    }));
    assert.equal(created.status, 'open');
    assert.equal(created.tenantId, DEFAULT_TENANT_ID);
    assert.equal(created.satisfaction, 3);

    // Validación: tipo/módulo/prioridad/satisfacción/título fuera de rango.
    for (const bad of [
      { kind: 'queja', title: 'x' },
      { kind: 'problem', module: 'marte', title: 'x' },
      { kind: 'problem', severity: 'urgentísima', title: 'x' },
      { kind: 'rating', title: 'x', satisfaction: 9 },
      { kind: 'problem', title: '' },
      { kind: 'problem', title: 'x'.repeat(161) },
    ]) {
      assert.equal((await beta.createFeedback(ctx('employee'), bad)).ok, false, JSON.stringify(bad));
    }

    // Empleado no gestiona; propietario sí, con resolución y fecha.
    const denied = await beta.updateFeedback(ctx('employee'), created.id, { status: 'resolved' });
    assert.equal(denied.ok, false);
    if (!denied.ok) assert.equal(denied.status, 403);
    const resolved = must(await beta.updateFeedback(ctx('owner'), created.id,
      { status: 'resolved', severity: 'medium', resolution: 'Explicado en Ayuda.' }));
    assert.equal(resolved.status, 'resolved');
    assert.equal(resolved.severity, 'medium');
    assert.ok(resolved.resolvedAt);
    // Reabrir limpia la fecha de resolución.
    const reopened = must(await beta.updateFeedback(ctx('admin'), created.id, { status: 'open' }));
    assert.equal(reopened.resolvedAt, null);
    assert.equal((await beta.updateFeedback(ctx('owner'), 'no-existe', { status: 'open' })).ok, false);
  });
  repo.close();
});

test('feedback: cada miembro ve el suyo; owner/admin todo lo de su empresa; nunca el de otra', async () => {
  const { repo, beta } = setup();
  await inTenant(async () => {
    must(await beta.createFeedback(ctx('employee', 'user-1'), { kind: 'problem', title: 'De user-1' }));
    must(await beta.createFeedback(ctx('employee', 'user-2'), { kind: 'problem', title: 'De user-2' }));
    const mine = await beta.listFeedback(ctx('employee', 'user-1'));
    assert.deepEqual(mine.feedback.map((f) => f.title), ['De user-1']);
    assert.equal(mine.canManage, false);
    const all = await beta.listFeedback(ctx('owner', 'user-1'));
    assert.equal(all.feedback.length, 2);
    assert.equal(all.canManage, true);
  });
  // Otra empresa: ni lista ni gestión cruzada.
  const foreignId = await inTenant(async () => (await repo.listFeedback())[0]!.id);
  await inTenant(async () => {
    assert.equal((await beta.listFeedback(ctx('owner', 'user-1', TENANT_B))).feedback.length, 0);
    assert.equal(await repo.getFeedback(foreignId), null);
    assert.equal((await beta.updateFeedback(ctx('owner', 'user-1', TENANT_B), foreignId, { status: 'closed' })).ok, false);
    must(await beta.createFeedback(ctx('owner', 'user-1', TENANT_B), { kind: 'rating', title: 'Bar Dos opina', satisfaction: 5 }));
    assert.equal((await beta.listFeedback(ctx('owner', 'user-1', TENANT_B))).feedback.length, 1);
  }, TENANT_B);
  await inTenant(async () => {
    assert.equal((await beta.listFeedback(ctx('owner'))).feedback.length, 2);
  });
  repo.close();
});

test('permisos HTTP de la beta: enviar autenticado, gestionar solo beta:manage', () => {
  assert.equal(requiredPermission('POST', '/api/beta/feedback'), 'authenticated');
  assert.equal(requiredPermission('GET', '/api/beta/feedback'), 'authenticated');
  assert.equal(requiredPermission('GET', '/api/beta/metrics'), 'authenticated');
  assert.equal(requiredPermission('PUT', '/api/beta/feedback/123'), 'beta:manage');
});

test('métricas: empresa vacía no activada, sin cifras inventadas', async () => {
  const { repo, beta } = setup();
  await inTenant(async () => {
    const m = await beta.metrics(ctx('owner'));
    assert.equal(m.activated, false);
    assert.equal(m.counts.ingredients, 0);
    assert.equal(m.feedback.total, 0);
    assert.equal(m.feedback.satisfactionAvg, null);
    assert.equal(m.referencePriceEur, 49);
    assert.ok(m.objectives.length >= 5);
    assert.match(m.definition, /activado/i);
    assert.ok(m.checklist.every((c) => !c.done));
  });
  repo.close();
});

test('métricas: activación completa con datos reales y actividad en 2 días', async () => {
  const { repo, beta, experience } = setup();
  await inTenant(async () => {
    // Onboarding completado.
    must(await experience.saveOnboardingStep(ctx('owner'), { step: 6, action: 'complete' }));
    // 5 ingredientes, 3 recetas con precio, 1 proveedor, 1 apunte financiero.
    for (let i = 1; i <= 5; i++) {
      await repo.createIngredient({
        id: `ing-${i}`, name: `Ingrediente ${i}`, category: 'General', supplier: null, supplierId: null,
        purchasePrice: '1', purchaseQuantity: '1', purchaseUnit: 'kg', consumptionUnit: 'kg',
        wastePct: '0', priceUpdatedAt: NOW, stockBase: '0', minStockBase: '0', isDemo: false,
        createdAt: NOW, updatedAt: NOW,
      });
    }
    for (let i = 1; i <= 3; i++) {
      await repo.createRecipe({
        id: `rec-${i}`, name: `Plato ${i}`, description: '', category: 'General', servings: 1,
        vatRatePct: '10', sellingPriceGross: '11', targetFoodCostPct: '30',
        lines: [{ ingredientId: 'ing-1', quantity: '0.1', unit: 'kg' }],
        isDemo: false, createdAt: NOW, updatedAt: NOW,
      });
    }
    await repo.createSupplier({
      id: 'sup-1', name: 'Proveedor Uno', taxId: null, contactName: null, phone: null,
      email: null, address: null, notes: '', active: true, createdAt: NOW, updatedAt: NOW,
    });
    await repo.createFinanceEntry({
      id: 'fin-1', kind: 'income', date: '2026-12-15', category: 'Ventas', description: 'Ventas',
      net: '100', vatPct: '10', paymentMethod: 'card', notes: '', createdAt: NOW, updatedAt: NOW,
    });
    // Actividad en dos días distintos dentro de la ventana.
    await repo.addAudit({ at: '2026-12-14T10:00:00.000Z', userId: 'user-1', userName: 'user-1', action: 'Crear ingrediente', entity: 'ingrediente', entityId: 'ing-1', detail: '' });
    await repo.addAudit({ at: '2026-12-15T10:00:00.000Z', userId: 'user-1', userName: 'user-1', action: 'Crear receta', entity: 'receta', entityId: 'rec-1', detail: '' });
    must(await beta.createFeedback(ctx('owner'), { kind: 'rating', title: 'Muy claro', satisfaction: 5 }));
    must(await beta.createFeedback(ctx('owner'), { kind: 'technical_error', severity: 'critical', title: 'Falla al guardar' }));

    const m = await beta.metrics(ctx('owner'));
    assert.equal(m.activated, true, JSON.stringify(m.checklist));
    assert.equal(m.counts.pricedRecipes, 3);
    assert.equal(m.feedback.openCritical, 1);
    assert.equal(m.feedback.satisfactionAvg, 5);
  });
  repo.close();
});

test('HTTP beta: registro, feedback y métricas con sesión; sin sesión 401', async () => {
  const { repo, settings, kitchen, purchasing, finance, audit, experience, beta } = setup(false);
  const auth = new AuthService({ store: repo, hash: fastHash, verify: fastVerify });
  const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'web');
  const server: Server = createApp(kitchen, webRoot, purchasing, finance, undefined, undefined, {
    auth, settings, audit, backup: new BackupService({ store: repo, dbPath: ':memory:' }),
    experience, beta,
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const anon = await fetch(`${base}/api/beta/feedback`);
    assert.equal(anon.status, 401);

    const setupRes = await fetch(`${base}/api/auth/setup`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Piloto', email: 'piloto@bar.es', password: 'Clave-segura-2026', businessName: 'Bar Piloto' }),
    });
    assert.ok([200, 201].includes(setupRes.status), `setup ${setupRes.status}`);
    const cookies = setupRes.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    const csrf = /brandium_csrf=([^;]+)/.exec(cookies)?.[1] ?? '';
    const headers = { 'content-type': 'application/json', cookie: cookies, 'x-csrf-token': decodeURIComponent(csrf) };

    const created = await fetch(`${base}/api/beta/feedback`, {
      method: 'POST', headers,
      body: JSON.stringify({ kind: 'problem', module: 'finance', severity: 'medium', title: 'Duda con la materia prima' }),
    });
    assert.equal(created.status, 201);
    const list = await (await fetch(`${base}/api/beta/feedback`, { headers })).json() as { feedback: unknown[]; canManage: boolean };
    assert.equal(list.feedback.length, 1);
    assert.equal(list.canManage, true);
    const metrics = await (await fetch(`${base}/api/beta/metrics`, { headers })).json() as { activated: boolean; feedback: { total: number } };
    assert.equal(metrics.activated, false);
    assert.equal(metrics.feedback.total, 1);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    repo.close();
  }
});
