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
import { SalesService } from '../src/services/salesService.ts';
import { DepositsService } from '../src/services/depositsService.ts';
import { LocationsService } from '../src/services/locationsService.ts';
import { BillingService } from '../src/services/billingService.ts';
import { billingConfigFromEnv } from '../src/billing/config.ts';
import { UnconfiguredStripeClient } from '../src/billing/stripeClient.ts';
import { requiredPermission } from '../src/server/permissions.ts';
import { PLANS } from '../src/shared/billing.ts';
import { DEFAULT_TENANT_ID, type TenantContext } from '../src/shared/tenancy.ts';
import { runWithTenant } from '../src/tenancy/context.ts';
import type { ServiceResult } from '../src/services/result.ts';
import { MemoryRepository } from '../demo/memoryRepository.ts';

/**
 * Multilocal: locales por empresa, principal automático, asignación de
 * ventas/compras/inventario/finanzas/fianzas, comparativa con cifras
 * exactas, límite Grupo con BILLING_ENFORCE y aislamiento entre empresas.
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
  const finance = new FinanceService({ repo, locations: repo, now });
  const sales = new SalesService({ sales: repo, locations: repo, repo, kitchen, now });
  const deposits = new DepositsService({ store: repo, locations: repo, now });
  const locations = new LocationsService({ store: repo, sales: repo, repo, deposits: repo, now });
  return { repo, kitchen, purchasing, finance, sales, deposits, locations };
}

test('entitlement: multilocal y comparativa disponibles solo en Grupo; Grupo no comprable por defecto', () => {
  assert.equal(SCHEMA_VERSION, 15);
  for (const key of ['multiLocation', 'locationComparison'] as const) {
    assert.deepEqual(
      [PLANS.esencial, PLANS.profesional, PLANS.grupo].map((p) => [p.entitlements[key].included, p.entitlements[key].available]),
      [[false, true], [false, true], [true, true]],
    );
  }
  assert.equal(PLANS.grupo.purchasable, false);
  assert.equal(PLANS.grupo.limits.maxLocations, 3);
  assert.equal(requiredPermission('GET', '/api/locations'), 'business:read');
  assert.equal(requiredPermission('GET', '/api/locations/comparison'), 'business:read');
  assert.equal(requiredPermission('POST', '/api/locations'), 'settings:write');
  assert.equal(requiredPermission('PATCH', '/api/locations/x'), 'settings:write');
});

test('principal automático: empresa histórica, empresa nueva y demo en memoria', async () => {
  const c = setup();
  await inTenant(async () => {
    const list = must(await c.locations.list(ctx('employee'))).locations;
    assert.equal(list.length, 1);
    assert.equal(list[0]!.isPrimary, true);
    assert.equal(list[0]!.active, true);
    // Idempotente: listar otra vez no crea otro principal.
    assert.equal(must(await c.locations.list(ctx('owner'))).locations.length, 1);
  });
  await c.repo.createTenant({
    id: TENANT_B, name: 'Bar Dos', legalName: null, status: 'active', config: {},
    createdAt: NOW, updatedAt: NOW,
  });
  await inTenant(async () => {
    const list = must(await c.locations.list(ctx('owner', TENANT_B))).locations;
    assert.equal(list.length, 1);
    assert.equal(list[0]!.name, 'Bar Dos');
    assert.equal(list[0]!.isPrimary, true);
  }, TENANT_B);

  const memory = new MemoryRepository();
  await inTenant(async () => {
    const list = await memory.listLocations();
    assert.equal(list.length, 1);
    assert.equal(list[0]!.isPrimary, true);
  });
});

test('CRUD y permisos: manager/employee no gestionan; no desactivar principal ni dejar 0 activos', async () => {
  const c = setup();
  await inTenant(async () => {
    failed(await c.locations.create(ctx('manager'), { name: 'Playa' }), 403);
    failed(await c.locations.create(ctx('employee'), { name: 'Playa' }), 403);
    const playa = must(await c.locations.create(ctx('admin'), { name: 'Playa', address: 'Paseo 1' }));
    assert.equal(playa.isPrimary, false);
    const renamed = must(await c.locations.update(ctx('owner'), playa.id, { name: 'Playa Norte' }));
    assert.equal(renamed.name, 'Playa Norte');
    assert.equal(renamed.address, 'Paseo 1');

    const primary = must(await c.locations.list(ctx('owner'))).locations.find((l) => l.isPrimary)!;
    failed(await c.locations.update(ctx('owner'), primary.id, { active: false }), 409);

    // Hacer principal a Playa y desactivar el anterior: válido.
    must(await c.locations.update(ctx('owner'), playa.id, { isPrimary: true }));
    const list = must(await c.locations.list(ctx('owner'))).locations;
    assert.equal(list.filter((l) => l.isPrimary).length, 1);
    assert.equal(list.find((l) => l.isPrimary)!.id, playa.id);
    must(await c.locations.update(ctx('owner'), primary.id, { active: false }));
    // Ahora Playa es el único activo (y principal): no se puede desactivar.
    failed(await c.locations.update(ctx('owner'), playa.id, { active: false }), 409);
    // Reactivar el anterior funciona.
    must(await c.locations.update(ctx('owner'), primary.id, { active: true }));
    failed(await c.locations.create(ctx('owner'), { name: '' }), 400);
    failed(await c.locations.update(ctx('owner'), '99999999-9999-4999-8999-999999999999', { name: 'X' }), 404);
  });
});

test('asignación y filtros: ventas, compras, inventario, finanzas y fianzas por local', async () => {
  const c = setup();
  await inTenant(async () => {
    const centro = must(await c.locations.list(ctx('owner'))).locations[0]!;
    const playa = must(await c.locations.create(ctx('owner'), { name: 'Playa' }));

    const ingredient = must(await c.kitchen.createIngredient({
      name: 'Salmón', category: 'Pescado', supplier: null, purchasePrice: '20',
      purchaseQuantity: '1', purchaseUnit: 'kg', consumptionUnit: 'kg', wastePct: '0',
    }));
    const recipe = must(await c.kitchen.createRecipe({
      name: 'Salmón plancha', description: '', category: 'Platos', servings: 1,
      vatRatePct: '10', sellingPriceGross: '22', targetFoodCostPct: '30',
      lines: [{ ingredientId: ingredient.id, quantity: '0.2', unit: 'kg' }],
    }));

    // Venta sin local -> principal; con local -> Playa; local inexistente -> 400.
    const s1 = must(await c.sales.create(ctx('manager'), {
      date: '2026-12-10', recipeId: recipe.id, quantity: '10', unitPriceGross: '22',
    }));
    assert.equal(s1.locationId, centro.id);
    const s2 = must(await c.sales.create(ctx('manager'), {
      date: '2026-12-10', recipeId: recipe.id, quantity: '5', unitPriceGross: '22', locationId: playa.id,
    }));
    assert.equal(s2.locationId, playa.id);
    failed(await c.sales.create(ctx('manager'), {
      date: '2026-12-10', recipeId: recipe.id, quantity: '1', unitPriceGross: '22',
      locationId: '99999999-9999-4999-8999-999999999999',
    }), 400);
    assert.equal(must(await c.sales.list(ctx('employee'), { locationId: playa.id })).count, 1);
    assert.equal(must(await c.sales.list(ctx('employee'), {})).count, 2);
    assert.equal(must(await c.sales.summary(ctx('employee'), {
      from: '2026-12-01', to: '2026-12-31', locationId: playa.id,
    })).totals.records, 1);

    // Importación de ventas con local indicado y sin indicar (principal).
    const csv = 'fecha;producto;unidades;precio;iva;descuento_pct;tipo;id_externo;receta\n'
      + '2026-12-11;Salmón plancha;2;22;10;0;venta;TPV-P1;\n';
    const imported = must(await c.sales.importSales(ctx('manager'), {
      filename: 'ventas.csv', format: 'csv', content: csv, locationId: playa.id,
    }));
    assert.equal(imported.imported, 1);
    assert.equal(must(await c.sales.list(ctx('owner'), { locationId: playa.id })).count, 2);

    // Compra recibida en Playa: el movimiento hereda el local.
    const supplier = must(await c.purchasing.createSupplier({ name: 'Pescados Sur' }));
    const purchase = must(await c.purchasing.createPurchase({
      supplierId: supplier.id, date: '2026-12-05', locationId: playa.id, receiveNow: true,
      lines: [{ ingredientId: ingredient.id, quantity: '10', unit: 'kg', unitPrice: '20', discountPct: '0', vatPct: '10' }],
    })).purchase;
    assert.equal(purchase.locationId, playa.id);
    assert.equal(must(await c.purchasing.listPurchases({ locationId: playa.id })).totals.count, 1);
    assert.equal(must(await c.purchasing.listPurchases({ locationId: centro.id })).totals.count, 0);
    const movesPlaya = must(await c.purchasing.listMovements(ingredient.id, 200, playa.id));
    assert.equal(movesPlaya.length, 1);
    assert.equal(movesPlaya[0]!.locationId, playa.id);
    // Stock por local: en Centro no hay salmón (la compra fue a Playa), así
    // que una merma allí dejaría negativo ese local y se bloquea (409).
    failed(await c.purchasing.registerMovement(ingredient.id, {
      type: 'waste', quantity: '0.5', unit: 'kg', reason: 'Merma', locationId: centro.id,
    }), 409);
    const manual = must(await c.purchasing.registerMovement(ingredient.id, {
      type: 'waste', quantity: '0.5', unit: 'kg', reason: 'Merma', locationId: playa.id,
    }));
    assert.equal(manual.movement.locationId, playa.id);
    assert.equal(manual.row.stock, '9.5');
    assert.equal((await c.purchasing.recentMovements(50, playa.id)).length, 2);
    assert.equal((await c.purchasing.recentMovements(50, centro.id)).length, 0);

    // Finanzas y fianzas.
    const entry = must(await c.finance.createEntry({
      kind: 'expense', date: '2026-12-03', category: 'Alquiler', description: 'Alquiler Playa',
      net: '1000', vatPct: '21', paymentMethod: 'transfer', notes: '', locationId: playa.id,
    }));
    assert.equal(entry.locationId, playa.id);
    assert.equal(must(await c.finance.listEntries({ locationId: playa.id })).totals.count, 1);
    assert.equal(must(await c.finance.listEntries({})).totals.count, 1);
    const deposit = must(await c.deposits.create(ctx('manager'), {
      concept: 'rent', counterparty: 'Arrendador', amount: '2000',
      deliveredAt: '2026-01-15', dueAt: null, notes: '', locationId: playa.id,
    }));
    assert.equal(deposit.locationId, playa.id);
    assert.equal((await c.deposits.overview(playa.id)).summary.activeTotal, '2000');
    assert.equal((await c.deposits.overview(centro.id)).summary.activeTotal, '0');

    // Local desactivado no admite registros nuevos.
    const temp = must(await c.locations.create(ctx('owner'), { name: 'Temporal' }));
    must(await c.locations.update(ctx('owner'), temp.id, { active: false }));
    failed(await c.sales.create(ctx('manager'), {
      date: '2026-12-10', recipeId: recipe.id, quantity: '1', unitPriceGross: '22', locationId: temp.id,
    }), 400);
  });
});

test('comparativa: cifras exactas por local, sin coste avisado y local sin datos con ceros', async () => {
  const c = setup();
  await inTenant(async () => {
    const centro = must(await c.locations.list(ctx('owner'))).locations[0]!;
    const playa = must(await c.locations.create(ctx('owner'), { name: 'Playa' }));
    const vacio = must(await c.locations.create(ctx('owner'), { name: 'Vacío' }));

    const ingredient = must(await c.kitchen.createIngredient({
      name: 'Salmón', category: 'Pescado', supplier: null, purchasePrice: '20',
      purchaseQuantity: '1', purchaseUnit: 'kg', consumptionUnit: 'kg', wastePct: '0',
    }));
    const recipe = must(await c.kitchen.createRecipe({
      name: 'Salmón plancha', description: '', category: 'Platos', servings: 1,
      vatRatePct: '10', sellingPriceGross: '22', targetFoodCostPct: '30',
      lines: [{ ingredientId: ingredient.id, quantity: '0.2', unit: 'kg' }],
    })); // coste por ración = 4

    // Centro: 10 × 22 € con IVA 10% -> bruto 220, base 200, IVA 20, coste 40.
    must(await c.sales.create(ctx('manager'), {
      date: '2026-12-10', recipeId: recipe.id, quantity: '10', unitPriceGross: '22',
    }));
    // Playa: 5 vinculadas (bruto 110, base 100, coste 20) + 1 sin vincular (11 bruto).
    must(await c.sales.create(ctx('manager'), {
      date: '2026-12-10', recipeId: recipe.id, quantity: '5', unitPriceGross: '22', locationId: playa.id,
    }));
    must(await c.sales.create(ctx('manager'), {
      date: '2026-12-10', productName: 'Producto TPV', quantity: '1', unitPriceGross: '11',
      vatRatePct: '10', locationId: playa.id,
    }));
    // Fuera de periodo: no cuenta.
    must(await c.sales.create(ctx('manager'), {
      date: '2026-11-30', recipeId: recipe.id, quantity: '100', unitPriceGross: '22', locationId: playa.id,
    }));

    const supplier = must(await c.purchasing.createSupplier({ name: 'Pescados Sur' }));
    must(await c.purchasing.createPurchase({
      supplierId: supplier.id, date: '2026-12-05', locationId: playa.id, receiveNow: true,
      lines: [{ ingredientId: ingredient.id, quantity: '10', unit: 'kg', unitPrice: '20', discountPct: '0', vatPct: '10' }],
    })); // base 200, total 220
    must(await c.finance.createEntry({
      kind: 'income', date: '2026-12-02', category: 'Ventas en sala', description: '',
      net: '500', vatPct: '10', paymentMethod: null, notes: '', locationId: playa.id,
    }));
    must(await c.finance.createEntry({
      kind: 'expense', date: '2026-12-03', category: 'Alquiler', description: '',
      net: '300', vatPct: '21', paymentMethod: null, notes: '', locationId: playa.id,
    }));
    must(await c.deposits.create(ctx('manager'), {
      concept: 'rent', counterparty: '', amount: '2000', deliveredAt: '2026-01-15',
      dueAt: null, notes: '', locationId: playa.id,
    }));

    const cmp = must(await c.locations.comparison(ctx('employee'), { from: '2026-12-01', to: '2026-12-31' }));
    const byId = new Map(cmp.rows.map((r) => [r.location.id, r]));
    const rc = byId.get(centro.id)!;
    assert.equal(rc.sales.gross, '220');
    assert.equal(rc.sales.netBase, '200');
    assert.equal(rc.sales.vatAmount, '20');
    assert.equal(rc.sales.estimatedCost, '40');
    assert.equal(rc.sales.grossMarginEstimated, '160');
    assert.equal(rc.sales.foodCostPct, '20');
    const rp = byId.get(playa.id)!;
    assert.equal(rp.sales.records, 2);
    assert.equal(rp.sales.gross, '121');
    assert.equal(rp.sales.netBase, '110');
    assert.equal(rp.sales.uncostedRecords, 1);
    assert.equal(rp.sales.uncostedGross, '11');
    assert.equal(rp.sales.costedNetBase, '100');
    assert.equal(rp.sales.estimatedCost, '20');
    assert.equal(rp.sales.grossMarginEstimated, '80');
    assert.equal(rp.sales.foodCostPct, '20');
    assert.ok(rp.notes.some((n) => n.includes('sin coste')));
    assert.equal(rp.purchases.receivedNet, '200');
    assert.equal(rp.purchases.receivedTotal, '220');
    assert.equal(rp.finance.income, '500');
    assert.equal(rp.finance.expenses, '300');
    assert.equal(rp.finance.result, '200');
    assert.equal(rp.deposits.immobilized, '2000');
    const rv = byId.get(vacio.id)!;
    assert.equal(rv.sales.gross, '0');
    assert.equal(rv.sales.estimatedCost, null);
    assert.equal(rv.sales.foodCostPct, null);
    assert.equal(rv.finance.result, '0');
    failed(await c.locations.comparison(ctx('owner'), { from: '2026-12-31', to: '2026-12-01' }), 400);
  });
});

test('límite de locales: solo con BILLING_ENFORCE; Grupo máx 3 activos, inactivos no cuentan', async () => {
  const c = setup();
  const billing = new BillingService({
    store: c.repo, stripe: new UnconfiguredStripeClient(),
    config: billingConfigFromEnv({ BILLING_ENFORCE: '1' }),
    countMembers: async () => 1, now: () => new Date(NOW),
  });
  const limited = new LocationsService({
    store: c.repo, sales: c.repo, repo: c.repo, deposits: c.repo, now: () => new Date(NOW),
    assertCanAddLocation: (tenantId, activeCount) => billing.assertCanAddLocation(tenantId, activeCount),
  });
  await inTenant(async () => {
    // Sin plan (base Esencial, 1 local): crear el segundo bloquea con 402.
    failed(await limited.create(ctx('owner'), { name: 'Segundo' }), 402);
    // Prueba Grupo vigente: caben hasta 3 activos.
    await c.repo.upsertTrial({
      tenantId: DEFAULT_TENANT_ID, planId: 'grupo', startedAt: NOW,
      endsAt: '2027-01-04T08:00:00.000Z', emailHash: 'x', convertedAt: null,
      createdAt: NOW, updatedAt: NOW,
    });
    must(await limited.create(ctx('owner'), { name: 'Segundo' }));
    const tercero = must(await limited.create(ctx('owner'), { name: 'Tercero' }));
    failed(await limited.create(ctx('owner'), { name: 'Cuarto' }), 402);
    // Desactivar libera plaza; reactivar vuelve a contar.
    must(await limited.update(ctx('owner'), tercero.id, { active: false }));
    must(await limited.create(ctx('owner'), { name: 'Cuarto' }));
    failed(await limited.update(ctx('owner'), tercero.id, { active: true }), 402);
  });
  // Sin enforce no bloquea aunque no haya plan.
  const off = new BillingService({
    store: c.repo, stripe: new UnconfiguredStripeClient(),
    config: billingConfigFromEnv({}), countMembers: async () => 1, now: () => new Date(NOW),
  });
  assert.equal((await off.assertCanAddLocation(DEFAULT_TENANT_ID, 99)).ok, true);
});

test('aislamiento entre empresas: locales y registros de B no se ven ni se pueden usar en A', async () => {
  const c = setup();
  await c.repo.createTenant({
    id: TENANT_B, name: 'Bar Dos', legalName: null, status: 'active', config: {},
    createdAt: NOW, updatedAt: NOW,
  });
  let playaB = '';
  await inTenant(async () => {
    playaB = must(await c.locations.create(ctx('owner', TENANT_B), { name: 'Playa B' })).id;
  }, TENANT_B);
  await inTenant(async () => {
    const list = must(await c.locations.list(ctx('owner'))).locations;
    assert.ok(!list.some((l) => l.id === playaB));
    assert.equal(await c.repo.getLocation(playaB), null);
    failed(await c.locations.update(ctx('owner'), playaB, { name: 'Robado' }), 404);
    const entry = await c.finance.createEntry({
      kind: 'expense', date: '2026-12-03', category: 'Alquiler', description: '',
      net: '10', vatPct: '21', paymentMethod: null, notes: '', locationId: playaB,
    });
    failed(entry, 400);
  });
});

test('migración SQLite v13→v14: histórico asignado al principal, datos intactos', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'brandium-multilocal-'));
  const path = join(dir, 'brandium.db');
  try {
    const first = new SqliteRepository(path);
    const finance = new FinanceService({ repo: first });
    await inTenant(async () => {
      must(await finance.createEntry({
        kind: 'income', date: '2026-12-02', category: 'Ventas en sala', description: 'Histórico',
        net: '123.45', vatPct: '10', paymentMethod: null, notes: '',
      }));
    });
    first.close();
    // Simula una base v13: sin locations ni location_id.
    const raw = new DatabaseSync(path);
    raw.exec(`DROP INDEX idx_sales_records_tenant_location;
      DROP INDEX idx_purchases_tenant_location;
      DROP INDEX idx_inventory_movements_tenant_location;
      DROP INDEX idx_finance_entries_tenant_location;
      DROP INDEX idx_deposits_tenant_location;
      ALTER TABLE sales_records DROP COLUMN location_id;
      ALTER TABLE purchases DROP COLUMN location_id;
      ALTER TABLE inventory_movements DROP COLUMN location_id;
      ALTER TABLE finance_entries DROP COLUMN location_id;
      ALTER TABLE deposits DROP COLUMN location_id;
      DROP TABLE locations; PRAGMA user_version = 13;`);
    raw.close();
    const upgraded = new SqliteRepository(path);
    assert.equal(upgraded.schemaVersion(), 15);
    await inTenant(async () => {
      const locations = await upgraded.listLocations();
      assert.equal(locations.length, 1);
      assert.equal(locations[0]!.isPrimary, true);
      const entries = await upgraded.listFinanceEntries();
      assert.equal(entries.length, 1);
      assert.equal(entries[0]!.net, '123.45');
      assert.equal(entries[0]!.locationId, locations[0]!.id);
    });
    upgraded.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
