import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SqliteRepository, SCHEMA_VERSION } from '../src/data/sqlite.ts';
import { KitchenService } from '../src/services/kitchenService.ts';
import { PurchasingService } from '../src/services/purchasingService.ts';
import { FinanceService } from '../src/services/financeService.ts';
import { LocationsService } from '../src/services/locationsService.ts';
import { DepositsService } from '../src/services/depositsService.ts';
import { ReportsService, reportFilename, REPORT_IDS } from '../src/services/reportsService.ts';
import { ScheduledReportsService } from '../src/services/scheduledReportsService.ts';
import { reportToCsv } from '../src/services/reportCsv.ts';
import { reportToPdf } from '../src/services/reportPdf.ts';
import { DEFAULT_TENANT_ID, type TenantContext } from '../src/shared/tenancy.ts';
import { runWithTenant } from '../src/tenancy/context.ts';
import type { ServiceResult } from '../src/services/result.ts';
import { MemoryRepository } from '../demo/memoryRepository.ts';

/**
 * Informes por local: los 5 informes (CSV y PDF) aceptan un local concreto o
 * todos; inventario con existencias de ese local; compras/movimientos/
 * resultado solo con lo registrado en él, sin repartir costes comunes;
 * costes de platos compartidos y dichos como tales. Programaciones guardan
 * el local, generan con él y el historial lo muestra. Aislamiento entre
 * locales y empresas; migración SQLite v15→v16.
 */

const NOW = '2026-12-21T08:00:00.000Z';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
function must<T>(r: ServiceResult<T>): T {
  assert.ok(r.ok, r.ok ? '' : `${r.status} ${r.error} ${JSON.stringify(r.errors ?? {})}`);
  return r.value;
}
function failed<T>(r: ServiceResult<T>, status: number): void {
  assert.ok(!r.ok, 'se esperaba un error');
  if (!r.ok) assert.equal(r.status, status, r.error);
}
const owner: TenantContext = { tenantId: DEFAULT_TENANT_ID, userId: null, role: 'owner' };
const inTenant = <T>(fn: () => Promise<T>, tenantId = DEFAULT_TENANT_ID) =>
  runWithTenant({ tenantId, userId: null, role: 'owner' }, fn);

function setup() {
  const repo = new SqliteRepository(':memory:');
  let clock = new Date(NOW);
  const now = () => clock;
  const kitchen = new KitchenService({ repo, now });
  const purchasing = new PurchasingService({ repo, locations: repo, now });
  const finance = new FinanceService({ repo, locations: repo, now });
  const deposits = new DepositsService({ store: repo, locations: repo, now });
  const locations = new LocationsService({
    store: repo, sales: repo, repo, deposits: repo, now,
  });
  void deposits;
  const reports = new ReportsService({ kitchen, purchasing, finance, locations: repo, now });
  const scheduled = new ScheduledReportsService({ store: repo, reports, locations: repo, now });
  return { repo, kitchen, purchasing, finance, locations, reports, scheduled, setClock: (d: Date) => { clock = d; } };
}

/**
 * Centro (principal) y Playa con cifras distintas y exactas:
 * - Compras recibidas dic: Centro 4 kg×20=80, Playa 10 kg×20=200 (+1 pendiente Playa).
 * - Stock: Centro 4 (mín 1), Playa 10 (mín 11 → bajo). Valor 80 / 200 / 280.
 * - Finanzas dic: ingresos 1000/500, gastos 400/100.
 * - Resultado dic: Centro 1000−80−400=520; Playa 500−200−100=200; todos 720.
 */
async function seed(c: ReturnType<typeof setup>) {
  const primary = must(await c.locations.list(owner)).locations[0]!;
  const centro = must(await c.locations.update(owner, primary.id, { name: 'Centro' }));
  const playa = must(await c.locations.create(owner, { name: 'Playa' }));
  const ing = must(await c.kitchen.createIngredient({
    name: 'Salmón', category: 'Pescado', supplier: null, purchasePrice: '20',
    purchaseQuantity: '1', purchaseUnit: 'kg', consumptionUnit: 'kg', wastePct: '0',
  }));
  must(await c.kitchen.createRecipe({
    name: 'Salmón a la plancha', description: '', category: 'Pescados', servings: 1,
    vatRatePct: '10', sellingPriceGross: '22', targetFoodCostPct: '30',
    lines: [{ ingredientId: ing.id, quantity: '200', unit: 'g' }],
  }));
  const sup = must(await c.purchasing.createSupplier({ name: 'Pescados Sur' }));
  const buy = async (locationId: string, quantity: string, doc: string, receive = true, date = '2026-12-05') => {
    const p = must(await c.purchasing.createPurchase({
      supplierId: sup.id, date, documentNumber: doc, locationId,
      lines: [{ ingredientId: ing.id, quantity, unit: 'kg', unitPrice: '20', discountPct: '0', vatPct: '10' }],
    })).purchase;
    if (receive) must(await c.purchasing.receivePurchase(p.id, {}));
    return p;
  };
  await buy(centro.id, '4', 'C-1');
  await buy(playa.id, '10', 'P-1');
  await buy(playa.id, '1', 'P-2', false, '2026-12-06');
  must(await c.purchasing.setMinStock(ing.id, { minStock: '1', unit: 'kg', locationId: centro.id }));
  must(await c.purchasing.setMinStock(ing.id, { minStock: '11', unit: 'kg', locationId: playa.id }));
  const entry = (kind: 'income' | 'expense', locationId: string, net: string, category: string) =>
    c.finance.createEntry({
      kind, date: '2026-12-02', category, description: '', net, vatPct: '10',
      paymentMethod: 'card', notes: '', locationId,
    });
  must(await entry('income', centro.id, '1000', 'Ventas en sala'));
  must(await entry('income', playa.id, '500', 'Ventas en sala'));
  must(await entry('expense', centro.id, '400', 'Alquiler'));
  must(await entry('expense', playa.id, '100', 'Alquiler'));
  return { centro, playa, ing };
}

test('inventario por local: existencias, mínimo, estado y valor de ese local', async () => {
  const c = setup();
  await inTenant(async () => {
    const { centro, playa } = await seed(c);
    const atPlaya = must(await c.reports.build('inventory', { locationId: playa.id }));
    assert.equal(atPlaya.locationId, playa.id);
    assert.equal(atPlaya.locationName, 'Playa');
    assert.match(atPlaya.subtitle, /Playa/);
    const row = atPlaya.rows[0]!;
    assert.equal(row.stock, '10');
    assert.equal(row.minStock, '11');
    assert.equal(row.status, 'Stock bajo');
    assert.equal(row.value, '200');
    assert.equal(atPlaya.totals?.value, '200');
    assert.ok(!atPlaya.columns.some((x) => x.key === 'byLocation'), 'sin desglose: ya es un solo local');
    assert.ok(atPlaya.notes.some((n) => n.includes('solo de este local')));

    const atCentro = must(await c.reports.build('inventory', { locationId: centro.id }));
    assert.equal(atCentro.rows[0]!.stock, '4');
    assert.equal(atCentro.rows[0]!.status, 'Correcto');
    assert.equal(atCentro.totals?.value, '80');

    const all = must(await c.reports.build('inventory'));
    assert.equal(all.locationId, null);
    assert.match(all.subtitle, /Todos los locales/);
    assert.equal(all.rows[0]!.stock, '14');
    assert.equal(all.totals?.value, '280');
    assert.match(all.rows[0]!.byLocation as string, /Centro: 4/);
    assert.match(all.rows[0]!.byLocation as string, /Playa: 10/);
  });
});

test('compras, movimientos y resultado por local, sin repartos inventados', async () => {
  const c = setup();
  await inTenant(async () => {
    const { centro, playa } = await seed(c);
    const range = { from: '2026-12-01', to: '2026-12-31' };

    const purchasesPlaya = must(await c.reports.build('purchases', { ...range, locationId: playa.id }));
    assert.deepEqual(purchasesPlaya.rows.map((r) => r.document), ['P-1', 'P-2']);
    assert.ok(purchasesPlaya.rows.every((r) => r.location === 'Playa'));
    assert.equal(purchasesPlaya.totals?.net, '200', 'solo suma recibidas de Playa');
    assert.ok(purchasesPlaya.notes.some((n) => n.includes('ninguna compra común se reparte')));

    const purchasesAll = must(await c.reports.build('purchases', range));
    assert.equal(purchasesAll.rows.length, 3);
    assert.deepEqual(
      [...new Set(purchasesAll.rows.map((r) => r.location))].sort(), ['Centro', 'Playa']);
    assert.equal(purchasesAll.totals?.net, '280');

    const movesCentro = must(await c.reports.build('movements', { ...range, locationId: centro.id }));
    assert.equal(movesCentro.rows.length, 2);
    assert.ok(movesCentro.rows.every((r) => r.location === 'Centro'));
    assert.equal(movesCentro.totals?.net, '600');
    assert.ok(movesCentro.notes.some((n) => n.includes('no se reparten entre locales')));

    const resultPlaya = must(await c.reports.build('result', { month: '2026-12', months: 3, locationId: playa.id }));
    const decPlaya = resultPlaya.rows.at(-1)!;
    assert.equal(decPlaya.income, '500');
    assert.equal(decPlaya.rawMaterials, '200');
    assert.equal(decPlaya.expenses, '100');
    assert.equal(decPlaya.result, '200');
    assert.match(resultPlaya.subtitle, /Playa/);

    const resultAll = must(await c.reports.build('result', { month: '2026-12', months: 3 }));
    assert.equal(resultAll.rows.at(-1)!.result, '720');
    assert.match(resultAll.subtitle, /Todos los locales/);
  });
});

test('costes de platos: compartidos entre locales, dicho en el informe', async () => {
  const c = setup();
  await inTenant(async () => {
    const { playa } = await seed(c);
    const all = must(await c.reports.build('costs'));
    const atPlaya = must(await c.reports.build('costs', { locationId: playa.id }));
    assert.deepEqual(atPlaya.rows, all.rows, 'sin reparto inventado: mismas cifras');
    assert.equal(atPlaya.rows[0]!.costPerServing, '4'); // 200 g × 20 €/kg
    assert.match(atPlaya.subtitle, /Playa/);
    assert.ok(atPlaya.notes.some((n) => n.includes('compartidos entre locales')));
    assert.ok(all.notes.some((n) => n.includes('compartidos entre locales')));
  });
});

test('local desconocido o de otra empresa: 400 en los 5 informes, nunca vacío', async () => {
  const c = setup();
  await inTenant(async () => {
    await seed(c);
    for (const id of REPORT_IDS) {
      failed(await c.reports.build(id, { locationId: 'no-existe' }), 400);
    }
  });
  // Local real pero de la empresa B: en A no existe.
  let foreignId = '';
  await inTenant(async () => {
    await c.repo.createTenant({
      id: TENANT_B, name: 'Bar Dos', legalName: null, status: 'active', config: {},
      createdAt: NOW, updatedAt: NOW,
    });
    const list = must(await c.locations.list({ ...owner, tenantId: TENANT_B })).locations;
    foreignId = list[0]!.id;
  }, TENANT_B);
  await inTenant(async () => {
    failed(await c.reports.build('inventory', { locationId: foreignId }), 400);
    failed(await c.scheduled.create(owner, { reportId: 'inventory', locationId: foreignId }), 400);
  });
});

test('local desactivado: informe histórico consultable y programable', async () => {
  const c = setup();
  await inTenant(async () => {
    const { playa } = await seed(c);
    must(await c.locations.update(owner, playa.id, { active: false }));
    const inv = must(await c.reports.build('inventory', { locationId: playa.id }));
    assert.equal(inv.rows[0]!.stock, '10');
    assert.match(inv.subtitle, /desactivado/);
    const sc = must(await c.scheduled.create(owner, {
      reportId: 'inventory', frequency: 'daily', timeOfDay: '08:00', locationId: playa.id,
    }));
    const run = must(await c.scheduled.runNow(owner, sc.id));
    assert.equal(run.locationId, playa.id);
    assert.equal(run.locationName, 'Playa');
    const stored = await c.repo.getRun(run.id);
    assert.equal(stored?.report?.totals?.value, '200');
  });
});

test('CSV y PDF por local: datos filtrados y nombre con local y periodo', async () => {
  const c = setup();
  await inTenant(async () => {
    const { playa } = await seed(c);
    const purchases = must(await c.reports.build('purchases', {
      from: '2026-12-01', to: '2026-12-31', locationId: playa.id,
    }));
    const csv = reportToCsv(purchases);
    assert.ok(csv.includes('Local'));
    assert.ok(csv.includes('P-1') && !csv.includes('C-1'));
    assert.equal(reportFilename(purchases, 'csv'), 'brandium-purchases-playa-2026-12-01_2026-12-31.csv');
    const pdf = reportToPdf(purchases);
    assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
    assert.ok(pdf.toString('latin1').includes('Playa'));
    assert.equal(reportFilename(purchases, 'pdf'), 'brandium-purchases-playa-2026-12-01_2026-12-31.pdf');

    const result = must(await c.reports.build('result', { month: '2026-12', months: 3, locationId: playa.id }));
    assert.equal(reportFilename(result, 'csv'), 'brandium-result-playa-2026-10_2026-12.csv');
    const inv = must(await c.reports.build('inventory', { locationId: playa.id }));
    assert.equal(reportFilename(inv, 'csv'), 'brandium-inventory-playa-2026-12-21.csv');
    const all = must(await c.reports.build('inventory'));
    assert.equal(reportFilename(all, 'csv'), 'brandium-inventory-2026-12-21.csv');
  });
});

test('programados por local: guarda, genera con el filtro e historial lo muestra', async () => {
  const c = setup();
  await inTenant(async () => {
    const { centro, playa } = await seed(c);
    const scPlaya = must(await c.scheduled.create(owner, {
      reportId: 'result', format: 'csv', frequency: 'monthly', dayOfMonth: 1,
      timeOfDay: '08:00', locationId: playa.id,
    }));
    assert.equal(scPlaya.locationId, playa.id);
    const scAll = must(await c.scheduled.create(owner, {
      reportId: 'result', format: 'csv', frequency: 'monthly', dayOfMonth: 1, timeOfDay: '08:00',
    }));
    assert.equal(scAll.locationId, null, 'sin local = todos');

    // Editar sin locationId conserva el local; con null pasa a todos.
    const paused = must(await c.scheduled.update(owner, scPlaya.id, { active: false }));
    assert.equal(paused.locationId, playa.id);
    const toAll = must(await c.scheduled.update(owner, scPlaya.id, { locationId: null, active: true }));
    assert.equal(toAll.locationId, null);
    const back = must(await c.scheduled.update(owner, scPlaya.id, { locationId: playa.id }));
    assert.equal(back.locationId, playa.id);

    // Vencimiento 1 ene 2027: resultado de los 6 meses hasta dic, solo Playa.
    c.setClock(new Date('2027-01-01T07:30:00.000Z'));
    assert.equal(await c.scheduled.runDue(), 2);
    const overview = await c.scheduled.overview(owner);
    assert.equal(overview.locations.length, 2);
    const scView = overview.schedules.find((x) => x.id === scPlaya.id)!;
    assert.equal(scView.locationName, 'Playa');
    const runPlaya = overview.runs.find((r) => r.scheduleId === scPlaya.id)!;
    assert.equal(runPlaya.locationId, playa.id);
    assert.equal(runPlaya.locationName, 'Playa');
    const stored = await c.repo.getRun(runPlaya.id);
    assert.equal(stored?.report?.locationName, 'Playa');
    assert.equal(stored?.report?.rows.find((r) => r.month === '2026-12')?.result, '200');
    const file = must(await c.scheduled.download(runPlaya.id));
    assert.match(file.filename, /^brandium-result-playa-2026-07_2026-12\.csv$/);
    assert.ok(file.data.toString('utf8').includes('200,00'));

    const runAll = overview.runs.find((r) => r.scheduleId === scAll.id)!;
    assert.equal(runAll.locationId, null);
    assert.equal(runAll.locationName, null);
    const storedAll = await c.repo.getRun(runAll.id);
    assert.equal(storedAll?.report?.rows.find((r) => r.month === '2026-12')?.result, '720');
    void centro;
  });
});

test('aislamiento: programaciones e historial de A no se ven en B', async () => {
  const c = setup();
  await inTenant(async () => {
    const { playa } = await seed(c);
    const sc = must(await c.scheduled.create(owner, {
      reportId: 'inventory', frequency: 'daily', timeOfDay: '08:00', locationId: playa.id,
    }));
    must(await c.scheduled.runNow(owner, sc.id));
  });
  await inTenant(async () => {
    assert.deepEqual(await c.repo.listSchedules(), []);
    assert.deepEqual(await c.repo.listRuns(), []);
    const overview = await c.scheduled.overview({ ...owner, tenantId: TENANT_B });
    assert.equal(overview.schedules.length, 0);
    assert.equal(overview.runs.length, 0);
  }, TENANT_B);
});

test('demo en memoria: informe y programación por local con FK emulada', async () => {
  const repo = new MemoryRepository();
  const now = () => new Date(NOW);
  const kitchen = new KitchenService({ repo, now });
  const purchasing = new PurchasingService({ repo, locations: repo, now });
  const finance = new FinanceService({ repo, locations: repo, now });
  const locations = new LocationsService({ store: repo, sales: repo, repo, deposits: repo, now });
  const reports = new ReportsService({ kitchen, purchasing, finance, locations: repo, now });
  const scheduled = new ScheduledReportsService({ store: repo, reports, locations: repo, now });
  await inTenant(async () => {
    const centro = must(await locations.list(owner)).locations[0]!;
    const playa = must(await locations.create(owner, { name: 'Playa' }));
    must(await finance.createEntry({
      kind: 'income', date: '2026-12-02', category: 'Ventas en sala', description: '',
      net: '500', vatPct: '10', paymentMethod: 'card', notes: '', locationId: playa.id,
    }));
    must(await finance.createEntry({
      kind: 'income', date: '2026-12-02', category: 'Ventas en sala', description: '',
      net: '1000', vatPct: '10', paymentMethod: 'card', notes: '', locationId: centro.id,
    }));
    const moves = must(await reports.build('movements', {
      from: '2026-12-01', to: '2026-12-31', locationId: playa.id,
    }));
    assert.equal(moves.rows.length, 1);
    assert.equal(moves.totals?.net, '500');
    const sc = must(await scheduled.create(owner, {
      reportId: 'movements', frequency: 'daily', timeOfDay: '08:00', locationId: playa.id,
    }));
    const run = must(await scheduled.runNow(owner, sc.id));
    assert.equal(run.locationName, 'Playa');
    // FK emulada: un local inventado no entra ni saltando el servicio.
    await assert.rejects(repo.createSchedule({ ...sc, id: 'x-1', locationId: 'inventado' }));
  });
});

test('migración SQLite v15→v16: programaciones existentes quedan en «todos»', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'brandium-reports-loc-'));
  const path = join(dir, 'v15.db');
  try {
    const repo = new SqliteRepository(path);
    await inTenant(async () => {
      const now = () => new Date(NOW);
      const kitchen = new KitchenService({ repo, now });
      const purchasing = new PurchasingService({ repo, locations: repo, now });
      const finance = new FinanceService({ repo, locations: repo, now });
      const reports = new ReportsService({ kitchen, purchasing, finance, locations: repo, now });
      const scheduled = new ScheduledReportsService({ store: repo, reports, locations: repo, now });
      must(await scheduled.create(owner, { reportId: 'costs', frequency: 'daily', timeOfDay: '08:00' }));
    });
    repo.close();
    // Se simula una base v15: fuera columnas nuevas y user_version=15.
    const raw = new DatabaseSync(path);
    raw.exec('DROP INDEX IF EXISTS idx_report_schedules_tenant_location');
    raw.exec('DROP INDEX IF EXISTS idx_report_runs_tenant_location');
    raw.exec('ALTER TABLE report_schedules DROP COLUMN location_id');
    raw.exec('ALTER TABLE report_runs DROP COLUMN location_id');
    raw.exec('ALTER TABLE report_runs DROP COLUMN location_name');
    raw.exec('PRAGMA user_version = 15');
    raw.close();

    const upgraded = new SqliteRepository(path);
    assert.equal(upgraded.schemaVersion(), 18);
    assert.equal(SCHEMA_VERSION, 18);
    await inTenant(async () => {
      const schedules = await upgraded.listSchedules();
      assert.equal(schedules.length, 1);
      assert.equal(schedules[0]!.locationId, null, 'existente = todos los locales');
    });
    upgraded.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
