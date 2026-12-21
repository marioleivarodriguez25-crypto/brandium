import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SqliteRepository } from '../src/data/sqlite.ts';
import { KitchenService } from '../src/services/kitchenService.ts';
import { PurchasingService } from '../src/services/purchasingService.ts';
import { LocationsService } from '../src/services/locationsService.ts';
import { SalesService } from '../src/services/salesService.ts';
import { SettingsService } from '../src/services/settingsService.ts';
import { SmartImportService } from '../src/services/smartImportService.ts';
import { DepositsService } from '../src/services/depositsService.ts';
import { DEFAULT_TENANT_ID, type TenantContext } from '../src/shared/tenancy.ts';
import { runWithTenant } from '../src/tenancy/context.ts';
import type { ServiceResult } from '../src/services/result.ts';
import { MemoryRepository } from '../demo/memoryRepository.ts';

/**
 * Stock separado por local: existencias y mínimo por (ingrediente, local),
 * compras/movimientos/importación en su local, alertas por local,
 * aislamiento entre locales y empresas, y migración v14→v15 sin pérdida.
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
const ctx = (role: TenantContext['role'], tenantId = DEFAULT_TENANT_ID): TenantContext =>
  ({ tenantId, userId: null, role });
const inTenant = <T>(fn: () => Promise<T>, tenantId = DEFAULT_TENANT_ID) =>
  runWithTenant({ tenantId, userId: null, role: 'owner' }, fn);

function setup() {
  const repo = new SqliteRepository(':memory:');
  const now = () => new Date(NOW);
  const kitchen = new KitchenService({ repo, now });
  const purchasing = new PurchasingService({ repo, locations: repo, now });
  const sales = new SalesService({ sales: repo, locations: repo, repo, kitchen, now });
  const deposits = new DepositsService({ store: repo, locations: repo, now });
  const locations = new LocationsService({ store: repo, sales: repo, repo, deposits: repo, now });
  const settings = new SettingsService(repo, now);
  const smart = new SmartImportService({
    repo, locations: repo, store: repo, salesStore: repo, sales, kitchen, purchasing, settings, now,
  });
  return { repo, kitchen, purchasing, locations, smart };
}

async function twoLocations(c: ReturnType<typeof setup>) {
  const centro = must(await c.locations.list(ctx('owner'))).locations[0]!;
  const playa = must(await c.locations.create(ctx('owner'), { name: 'Playa' }));
  return { centro, playa };
}

async function salmon(c: ReturnType<typeof setup>) {
  return must(await c.kitchen.createIngredient({
    name: 'Salmón', category: 'Pescado', supplier: null, purchasePrice: '20',
    purchaseQuantity: '1', purchaseUnit: 'kg', consumptionUnit: 'kg', wastePct: '0',
  }));
}

async function buy(
  c: ReturnType<typeof setup>, ingredientId: string, locationId: string, quantity: string,
) {
  const supplier = (await c.purchasing.listSuppliers())[0]
    ?? must(await c.purchasing.createSupplier({ name: 'Pescados Sur' }));
  return must(await c.purchasing.createPurchase({
    supplierId: supplier.id, date: '2026-12-05', locationId, receiveNow: true,
    lines: [{ ingredientId, quantity, unit: 'kg', unitPrice: '20', discountPct: '0', vatPct: '10' }],
  })).purchase;
}

test('compras y movimientos afectan solo a su local; vista todos suma y desglosa', async () => {
  const c = setup();
  await inTenant(async () => {
    const { centro, playa } = await twoLocations(c);
    const ing = await salmon(c);
    await buy(c, ing.id, playa.id, '10');
    await buy(c, ing.id, centro.id, '4');

    const waste = must(await c.purchasing.registerMovement(ing.id, {
      type: 'waste', quantity: '1', unit: 'kg', reason: 'Merma', locationId: playa.id,
    }));
    assert.equal(waste.movement.stockBeforeBase, '10000');
    assert.equal(waste.movement.stockAfterBase, '9000');
    assert.equal(waste.movement.locationName, 'Playa');
    assert.equal(waste.row.stock, '9');
    assert.equal(waste.row.locationId, playa.id);

    const all = await c.purchasing.inventory();
    assert.equal(all.locationId, null);
    assert.equal(all.rows[0]!.stock, '13');
    assert.equal(all.rows[0]!.value, '260'); // 13 kg × 20 €
    assert.equal(all.rows[0]!.locations.find((l) => l.locationId === centro.id)!.stock, '4');
    assert.equal(all.rows[0]!.locations.find((l) => l.locationId === playa.id)!.stock, '9');
    const atPlaya = await c.purchasing.inventory(playa.id);
    assert.equal(atPlaya.rows[0]!.stock, '9');
    assert.equal(atPlaya.rows[0]!.locations.length, 1);
    assert.equal(atPlaya.summary.totalValue, '180');
    const atCentro = await c.purchasing.inventory(centro.id);
    assert.equal(atCentro.rows[0]!.stock, '4');

    // Corrección (recuento) en Centro no toca Playa.
    const fix = must(await c.purchasing.registerMovement(ing.id, {
      type: 'correction', quantity: '2', unit: 'kg', reason: 'Recuento', locationId: centro.id,
    }));
    assert.equal(fix.row.stock, '2');
    assert.equal((await c.purchasing.inventory(playa.id)).rows[0]!.stock, '9');
    assert.equal((await c.repo.getIngredient(ing.id))!.stockBase, '11000');
  });
});

test('negativo se juzga por local: stock en otro local no lo cubre', async () => {
  const c = setup();
  await inTenant(async () => {
    const { centro, playa } = await twoLocations(c);
    const ing = await salmon(c);
    await buy(c, ing.id, playa.id, '10');
    // Centro tiene 0 aunque el total sea 10: bloqueado sin autorización.
    failed(await c.purchasing.registerMovement(ing.id, {
      type: 'manual_out', quantity: '1', unit: 'kg', locationId: centro.id,
    }), 409);
    const forced = must(await c.purchasing.registerMovement(ing.id, {
      type: 'manual_out', quantity: '1', unit: 'kg', locationId: centro.id,
      allowNegative: true, negativeReason: 'Se sirvió antes de registrar la entrega',
    }));
    assert.equal(forced.row.stock, '-1');
    assert.equal(forced.row.status, 'out');
    assert.equal((await c.purchasing.inventory(playa.id)).rows[0]!.stock, '10');
    // El valor negativo de Centro vale 0 y no resta el de Playa.
    assert.equal((await c.purchasing.inventory()).summary.totalValue, '200');
  });
});

test('mínimo por local: alertas, resumen y panel por ingrediente×local', async () => {
  const c = setup();
  await inTenant(async () => {
    const { centro, playa } = await twoLocations(c);
    const ing = await salmon(c);
    await buy(c, ing.id, playa.id, '10');
    await buy(c, ing.id, centro.id, '4');

    // Mínimo solo en Playa (11 > 10): alerta allí, Centro correcto.
    const row = must(await c.purchasing.setMinStock(ing.id, {
      minStock: '11', unit: 'kg', locationId: playa.id,
    }));
    assert.equal(row.status, 'low');
    assert.equal(row.minStock, '11');
    const all = await c.purchasing.inventory();
    assert.equal(all.rows[0]!.minStock, '11');
    assert.equal(all.summary.lowCount, 1);
    assert.equal(all.summary.outCount, 0);
    assert.equal(all.rows[0]!.locations.find((l) => l.locationId === centro.id)!.status, 'ok');

    const dash = await c.purchasing.dashboardExtras();
    assert.equal(dash.inventory.attention.length, 1);
    assert.equal(dash.inventory.attention[0]!.locationName, 'Playa');
    assert.equal(dash.inventory.attention[0]!.stock, '10');

    // Sin mínimo ni movimientos en un local nuevo no hay alerta «agotado».
    const nuevo = must(await c.locations.create(ctx('owner'), { name: 'Nuevo' }));
    const withNew = await c.purchasing.inventory();
    const atNew = withNew.rows[0]!.locations.find((l) => l.locationId === nuevo.id)!;
    assert.equal(atNew.stock, '0');
    assert.equal(atNew.tracked, false);
    assert.equal(atNew.status, 'ok');
    assert.equal(withNew.summary.outCount, 0);

    // Mínimo en el local nuevo sí alerta (0 ≤ mínimo).
    must(await c.purchasing.setMinStock(ing.id, { minStock: '2', unit: 'kg', locationId: nuevo.id }));
    const after = await c.purchasing.inventory();
    assert.equal(after.summary.outCount, 1);
    assert.equal(after.summary.lowCount, 1);
    assert.equal(after.rows[0]!.minStock, '13');
  });
});

test('anular una compra revierte solo el local de la compra', async () => {
  const c = setup();
  await inTenant(async () => {
    const { centro, playa } = await twoLocations(c);
    const ing = await salmon(c);
    const purchasePlaya = await buy(c, ing.id, playa.id, '10');
    await buy(c, ing.id, centro.id, '4');
    must(await c.purchasing.voidPurchase(purchasePlaya.id, { reason: 'Albarán duplicado' }));
    assert.equal((await c.purchasing.inventory(playa.id)).rows[0]!.stock, '0');
    assert.equal((await c.purchasing.inventory(centro.id)).rows[0]!.stock, '4');
    const moves = must(await c.purchasing.listMovements(ing.id, 200, playa.id));
    assert.equal(moves[0]!.type, 'void_reversal');
    assert.equal(moves[0]!.stockAfterBase, '0');
  });
});

test('Importación Inteligente: stock inicial por local, defecto principal y reversión', async () => {
  const c = setup();
  await inTenant(async () => {
    const { centro, playa } = await twoLocations(c);
    const ing = await salmon(c);
    must(await c.kitchen.createIngredient({
      name: 'Tomate', category: 'Verdura', supplier: null, purchasePrice: '2',
      purchaseQuantity: '1', purchaseUnit: 'kg', consumptionUnit: 'kg', wastePct: '0',
    }));
    const csv = [
      'ingrediente;cantidad;unidad;modo;stock_minimo;unidad_stock_minimo;local;motivo',
      'Salmón;10;kg;set;3;kg;Playa;Inventario inicial',
      'Salmón;4;kg;set;1;kg;;Inventario inicial',
      'Tomate;12;kg;set;;;;Inventario inicial',
    ].join('\n');
    const preview = must(await c.smart.preview(ctx('manager'), {
      kind: 'initial-stock', filename: 'stock.csv', format: 'csv', content: csv,
    }));
    assert.equal(preview.errors, 0, JSON.stringify(preview.rows));
    const confirmed = must(await c.smart.confirm(ctx('manager'), {
      kind: 'initial-stock', filename: preview.filename, format: preview.format,
      fileSha256: preview.fileSha256, columnMapping: preview.columnMapping,
      duplicateMode: preview.duplicateMode,
      rows: preview.rows.map((r) => ({ row: r.row, include: r.action !== 'skip', values: r.values })),
    }));
    assert.equal(confirmed.imported, 3);
    assert.equal((await c.purchasing.inventory(playa.id)).rows.find((r) => r.ingredientId === ing.id)!.stock, '10');
    assert.equal((await c.purchasing.inventory(playa.id)).rows.find((r) => r.ingredientId === ing.id)!.minStock, '3');
    assert.equal((await c.purchasing.inventory(centro.id)).rows.find((r) => r.ingredientId === ing.id)!.stock, '4');
    assert.equal((await c.purchasing.inventory(centro.id)).rows.find((r) => r.name === 'Tomate')!.stock, '12');
    assert.equal((await c.repo.getIngredient(ing.id))!.stockBase, '14000');

    // Local desconocido en el fichero: error de fila, nada se aplica.
    const bad = must(await c.smart.preview(ctx('manager'), {
      kind: 'initial-stock', filename: 'stock.csv', format: 'csv',
      content: 'ingrediente;cantidad;unidad;local\nSalmón;1;kg;No existe',
    }));
    assert.equal(bad.errors, 1);

    // Revertir devuelve cada local a su estado anterior.
    must(await c.smart.revert(ctx('manager'), confirmed.job.id));
    assert.equal((await c.purchasing.inventory()).rows.find((r) => r.ingredientId === ing.id)!.stock, '0');
    assert.equal((await c.purchasing.inventory()).rows.find((r) => r.ingredientId === ing.id)!.minStock, '0');
    assert.equal((await c.repo.getIngredient(ing.id))!.stockBase, '0');
  });
});

test('aislamiento entre empresas: stock y locales de B no se ven ni se usan en A', async () => {
  const c = setup();
  await c.repo.createTenant({
    id: TENANT_B, name: 'Bar Dos', legalName: null, status: 'active', config: {},
    createdAt: NOW, updatedAt: NOW,
  });
  let playaB = '';
  let ingB = '';
  await inTenant(async () => {
    const { playa } = await twoLocations(c);
    playaB = playa.id;
    const ing = await salmon(c);
    ingB = ing.id;
    await buy(c, ing.id, playa.id, '7');
  }, TENANT_B);
  await inTenant(async () => {
    const ing = await salmon(c);
    assert.equal((await c.purchasing.inventory()).rows.length, 1);
    assert.equal((await c.purchasing.inventory()).rows[0]!.stock, '0');
    assert.deepEqual(await c.repo.listLocationStock({ ingredientId: ingB }), []);
    assert.equal(await c.repo.setLocationStock(ing.id, playaB, '1000', NOW), false);
    failed(await c.purchasing.registerMovement(ing.id, {
      type: 'adjustment', quantity: '1', unit: 'kg', direction: 'in',
      reason: 'Ajuste', locationId: playaB,
    }), 400);
    failed(await c.purchasing.setMinStock(ing.id, { minStock: '1', unit: 'kg', locationId: playaB }), 400);
  });
});

test('demo en memoria: existencias separadas por local', async () => {
  const repo = new MemoryRepository();
  const now = () => new Date(NOW);
  const kitchen = new KitchenService({ repo, now });
  const purchasing = new PurchasingService({ repo, locations: repo, now });
  const deposits = new DepositsService({ store: repo, locations: repo, now });
  const locations = new LocationsService({ store: repo, sales: repo, repo, deposits: repo, now });
  await inTenant(async () => {
    const centro = must(await locations.list(ctx('owner'))).locations[0]!;
    const playa = must(await locations.create(ctx('owner'), { name: 'Playa' }));
    const ing = must(await kitchen.createIngredient({
      name: 'Salmón', category: 'Pescado', supplier: null, purchasePrice: '20',
      purchaseQuantity: '1', purchaseUnit: 'kg', consumptionUnit: 'kg', wastePct: '0',
    }));
    must(await purchasing.registerMovement(ing.id, {
      type: 'correction', quantity: '10', unit: 'kg', reason: 'Recuento', locationId: playa.id,
    }));
    must(await purchasing.registerMovement(ing.id, {
      type: 'correction', quantity: '4', unit: 'kg', reason: 'Recuento', locationId: centro.id,
    }));
    assert.equal((await purchasing.inventory()).rows[0]!.stock, '14');
    assert.equal((await purchasing.inventory(playa.id)).rows[0]!.stock, '10');
    assert.equal((await repo.getIngredient(ing.id))!.stockBase, '14000');
  });
});

test('migración SQLite v14→v15: existencias y mínimo históricos al principal, sin pérdida', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'brandium-stock-local-'));
  const path = join(dir, 'brandium.db');
  try {
    const first = new SqliteRepository(path);
    const kitchen = new KitchenService({ repo: first, now: () => new Date(NOW) });
    const purchasing = new PurchasingService({ repo: first, locations: first, now: () => new Date(NOW) });
    let ingredientId = '';
    await inTenant(async () => {
      const ing = must(await kitchen.createIngredient({
        name: 'Salmón', category: 'Pescado', supplier: null, purchasePrice: '20',
        purchaseQuantity: '1', purchaseUnit: 'kg', consumptionUnit: 'kg', wastePct: '0',
      }));
      ingredientId = ing.id;
      must(await purchasing.registerMovement(ing.id, {
        type: 'correction', quantity: '12.5', unit: 'kg', reason: 'Recuento',
      }));
      must(await purchasing.setMinStock(ing.id, { minStock: '3', unit: 'kg' }));
    });
    first.close();
    // Simula una base v14: sin tabla de stock por local.
    const raw = new DatabaseSync(path);
    raw.exec('DROP TABLE ingredient_location_stock; PRAGMA user_version = 14;');
    raw.close();
    const upgraded = new SqliteRepository(path);
    assert.equal(upgraded.schemaVersion(), 18);
    await inTenant(async () => {
      const primary = (await upgraded.listLocations()).find((l) => l.isPrimary)!;
      const row = await upgraded.getLocationStock(ingredientId, null);
      assert.equal(row!.locationId, primary.id);
      assert.equal(row!.stockBase, '12500');
      assert.equal(row!.minStockBase, '3000');
      assert.equal((await upgraded.getIngredient(ingredientId))!.stockBase, '12500');
    });
    upgraded.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
