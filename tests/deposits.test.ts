import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { SqliteRepository, SCHEMA_VERSION } from '../src/data/sqlite.ts';
import { DepositsService } from '../src/services/depositsService.ts';
import { FinanceService } from '../src/services/financeService.ts';
import { KitchenService } from '../src/services/kitchenService.ts';
import { PurchasingService } from '../src/services/purchasingService.ts';
import { SettingsService } from '../src/services/settingsService.ts';
import { ExperienceService } from '../src/services/experienceService.ts';
import { requiredPermission } from '../src/server/permissions.ts';
import { PLANS } from '../src/shared/billing.ts';
import { DEFAULT_TENANT_ID, type TenantContext } from '../src/shared/tenancy.ts';
import { runWithTenant } from '../src/tenancy/context.ts';
import type { ServiceResult } from '../src/services/result.ts';

/**
 * Fianzas: dinero inmovilizado recuperable. No es gasto ni ingreso: no toca
 * el resultado mensual. Cierre con ajuste explícito y trazable, avisos de
 * vencimiento sin duplicado y aislamiento entre empresas.
 */

function must<T>(r: ServiceResult<T>): T {
  assert.ok(r.ok, r.ok ? '' : `${r.status} ${r.error} ${JSON.stringify(r.errors ?? '')}`);
  return r.value;
}

const owner: TenantContext = { tenantId: DEFAULT_TENANT_ID, userId: null, role: 'owner' };
const manager: TenantContext = { tenantId: DEFAULT_TENANT_ID, userId: null, role: 'manager' };
const employee: TenantContext = { tenantId: DEFAULT_TENANT_ID, userId: null, role: 'employee' };
const asOwner = <T>(fn: () => Promise<T>): Promise<T> => runWithTenant(owner, fn);

function setup() {
  const repo = new SqliteRepository(':memory:');
  let clock = new Date('2026-12-21T08:00:00.000Z'); // lunes 09:00 en Madrid
  const now = () => clock;
  const deposits = new DepositsService({ store: repo, now });
  const finance = new FinanceService({ repo, now });
  return { repo, deposits, finance, now, setClock: (d: Date) => { clock = d; } };
}

const rent = {
  concept: 'rent', counterparty: 'Arrendador', amount: '1800.10',
  deliveredAt: '2026-01-15', dueAt: '2027-01-15', notes: 'Dos meses de alquiler',
};

test('entitlement: fianzas disponibles en Profesional y Grupo, no en Esencial', () => {
  assert.equal(SCHEMA_VERSION, 17);
  assert.deepEqual(
    [PLANS.esencial.entitlements.deposits, PLANS.profesional.entitlements.deposits, PLANS.grupo.entitlements.deposits]
      .map((e) => [e.included, e.available]),
    [[false, true], [true, true], [true, true]],
  );
  assert.equal(requiredPermission('GET', '/api/deposits'), 'business:read');
  assert.equal(requiredPermission('POST', '/api/deposits'), 'business:write');
  assert.equal(requiredPermission('POST', '/api/deposits/x/close'), 'business:write');
});

test('crear, validar y permisos: employee lee, manager y owner escriben', async () => {
  const c = setup();
  await asOwner(async () => {
    const denied = await c.deposits.create(employee, rent);
    assert.ok(!denied.ok && denied.status === 403);
    for (const bad of [
      { ...rent, concept: 'nada' },
      { ...rent, amount: '0' },
      { ...rent, amount: '-5' },
      { ...rent, amount: 'mucho' },
      { ...rent, deliveredAt: '15/01/2026' },
      { ...rent, dueAt: '2026-01-01' }, // vencimiento antes de la entrega
      { ...rent, counterparty: 'x'.repeat(161) },
    ]) {
      const r = await c.deposits.create(owner, bad);
      assert.ok(!r.ok && r.status === 400, JSON.stringify(bad));
    }
    const d = must(await c.deposits.create(manager, rent));
    assert.equal(d.status, 'active');
    assert.equal(d.amount, '1800.1');
    assert.equal(d.immobilizedAmount, '1800.1');
    assert.equal(d.overdue, false);
    assert.equal(d.events.length, 1);
    assert.equal(d.events[0]?.type, 'created');
    const overview = await c.deposits.overview();
    assert.equal(overview.summary.activeTotal, '1800.1');
    assert.equal(overview.summary.activeCount, 1);
  });
  c.repo.close();
});

test('una fianza no contamina el resultado mensual ni crea apuntes', async () => {
  const c = setup();
  await asOwner(async () => {
    must(await c.finance.createEntry({
      kind: 'income', date: '2026-12-10', category: 'Ventas en sala', description: '',
      net: '1000', vatPct: '10', paymentMethod: 'card', notes: '',
    }));
    const before = must(await c.finance.summary({ month: '2026-12', months: 2 }));
    const d = must(await c.deposits.create(owner, { ...rent, deliveredAt: '2026-12-05', dueAt: null }));
    must(await c.deposits.close(owner, d.id, { returnedAmount: '1500', returnedAt: '2026-12-20', note: 'Pintura' }));
    const after = must(await c.finance.summary({ month: '2026-12', months: 2 }));
    assert.equal(after.current.result, before.current.result);
    assert.equal(after.current.expenses, before.current.expenses);
    assert.equal(after.current.income, before.current.income);
    assert.equal(must(await c.finance.listEntries()).totals.count, 1, 'sin apuntes inventados');
  });
  c.repo.close();
});

test('cierre: total, parcial con ajuste exacto, retenida y reapertura trazable', async () => {
  const c = setup();
  await asOwner(async () => {
    // Parcial: 1800.10 entregados, 1500.05 devueltos -> ajuste 300.05 exacto.
    const d = must(await c.deposits.create(owner, rent));
    const bad = await c.deposits.close(owner, d.id, { returnedAmount: '2000' });
    assert.ok(!bad.ok && bad.status === 400);
    const closed = must(await c.deposits.close(owner, d.id, {
      returnedAmount: '1500.05', returnedAt: '2026-12-20', note: 'Desperfectos',
    }));
    assert.equal(closed.status, 'partially_returned');
    assert.equal(closed.returnedAmount, '1500.05');
    assert.equal(closed.retainedAmount, '300.05');
    assert.equal(closed.immobilizedAmount, '0');
    assert.match(closed.events.at(-1)?.note ?? '', /ajuste explícito: 300\.05/);
    const again = await c.deposits.close(owner, d.id, { returnedAmount: '0' });
    assert.ok(!again.ok && again.status === 409);
    const editAmount = await c.deposits.update(owner, d.id, { ...rent, amount: '900' });
    assert.ok(!editAmount.ok && editAmount.status === 409, 'cerrada no cambia de importe sin reabrir');

    // Reabrir deshace el ajuste dejando evento; luego devolución íntegra.
    const reopened = must(await c.deposits.reopen(owner, d.id));
    assert.equal(reopened.status, 'active');
    assert.equal(reopened.retainedAmount, '0');
    assert.equal(reopened.events.at(-1)?.type, 'reopened');
    const full = must(await c.deposits.close(owner, d.id, { returnedAmount: '1800.10', returnedAt: '2026-12-21' }));
    assert.equal(full.status, 'returned');
    assert.equal(full.retainedAmount, '0');

    // Retenida entera.
    const e = must(await c.deposits.create(owner, {
      concept: 'supplier', counterparty: 'Proveedor', amount: '250',
      deliveredAt: '2026-06-01', dueAt: null, notes: '',
    }));
    const kept = must(await c.deposits.close(owner, e.id, { returnedAmount: '0', returnedAt: '2026-12-21' }));
    assert.equal(kept.status, 'retained');
    assert.equal(kept.retainedAmount, '250');

    const overview = await c.deposits.overview();
    assert.equal(overview.summary.activeTotal, '0');
    assert.equal(overview.summary.returnedTotal, '1800.1');
    assert.equal(overview.summary.retainedTotal, '250');
    assert.equal(overview.history.length, 2);
  });
  c.repo.close();
});

test('panel: próximas a vencer y vencidas según la fecha de hoy', async () => {
  const c = setup(); // hoy 2026-12-21 en Madrid
  await asOwner(async () => {
    must(await c.deposits.create(owner, { ...rent, dueAt: '2027-01-10' })); // en 20 días
    must(await c.deposits.create(owner, { ...rent, concept: 'utility', dueAt: '2026-12-01' })); // vencida
    must(await c.deposits.create(owner, { ...rent, concept: 'other', dueAt: '2027-06-01' })); // lejos
    must(await c.deposits.create(owner, { ...rent, concept: 'supplier', dueAt: null })); // sin fecha
    const overview = await c.deposits.overview();
    assert.equal(overview.summary.dueSoonCount, 1);
    assert.equal(overview.summary.overdueCount, 1);
    assert.equal(overview.deposits[0]?.overdue, true, 'la vencida va primero');
    const alerts = await c.deposits.dueAlerts();
    assert.equal(alerts.length, 2);
    assert.equal(alerts[0]?.overdue, true);
  });
  c.repo.close();
});

test('notificaciones S5 de vencimiento: reales y sin duplicado', async () => {
  const c = setup();
  const kitchen = new KitchenService({ repo: c.repo, now: c.now });
  const purchasing = new PurchasingService({ repo: c.repo, now: c.now });
  const experience = new ExperienceService({
    store: c.repo, settings: new SettingsService(c.repo), kitchen, purchasing,
    finance: c.finance, deposits: c.deposits, now: c.now,
  });
  await asOwner(async () => {
    must(await c.deposits.create(owner, { ...rent, dueAt: '2027-01-10' }));
    must(await c.deposits.create(owner, { ...rent, concept: 'utility', counterparty: 'Luz', dueAt: '2026-12-01' }));
    const first = await experience.listNotifications(owner);
    const depositNotes = first.notifications.filter((n) => n.dedupeKey.startsWith('deposit-'));
    assert.equal(depositNotes.length, 2);
    assert.ok(depositNotes.some((n) => n.severity === 'bad' && /vencida/.test(n.title)));
    assert.ok(depositNotes.some((n) => n.severity === 'warn' && /próxima a vencer/.test(n.title)));
    assert.ok(depositNotes.every((n) => n.link === '#/finance/deposits'));
    const second = await experience.listNotifications(owner);
    assert.equal(second.notifications.filter((n) => n.dedupeKey.startsWith('deposit-')).length, 2,
      'sincronizar dos veces no duplica');
  });
  c.repo.close();
});

test('aislamiento entre empresas en SQLite', async () => {
  const c = setup();
  const other = randomUUID();
  await asOwner(async () => {
    must(await c.deposits.create(owner, rent));
  });
  await runWithTenant({ tenantId: other, userId: null, role: 'owner' }, async () => {
    assert.equal((await c.deposits.overview()).summary.activeCount, 0);
    assert.equal((await c.repo.listDeposits()).length, 0);
  });
  await asOwner(async () => {
    assert.equal((await c.deposits.overview()).summary.activeCount, 1);
  });
  c.repo.close();
});
