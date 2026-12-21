import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { SqliteRepository, SCHEMA_VERSION } from '../src/data/sqlite.ts';
import { KitchenService } from '../src/services/kitchenService.ts';
import { PurchasingService } from '../src/services/purchasingService.ts';
import { FinanceService } from '../src/services/financeService.ts';
import { AuthService } from '../src/services/authService.ts';
import { SettingsService } from '../src/services/settingsService.ts';
import { AuditService } from '../src/services/auditService.ts';
import { BackupService } from '../src/services/backupService.ts';
import { SalesService } from '../src/services/salesService.ts';
import { reportToCsv } from '../src/services/reportCsv.ts';
import { createApp } from '../src/server/http.ts';
import { requiredPermission } from '../src/server/permissions.ts';
import { PLANS } from '../src/shared/billing.ts';
import { DEFAULT_TENANT_ID, type TenantContext } from '../src/shared/tenancy.ts';
import { runWithTenant } from '../src/tenancy/context.ts';
import type { ServiceResult } from '../src/services/result.ts';
import { MemoryRepository } from '../demo/memoryRepository.ts';

/**
 * Brandium Sales: ventas/devoluciones con coste histórico (snapshot),
 * importación CSV/Excel del TPV con vista previa y anti-duplicados,
 * rentabilidad por plato y clasificaciones. Decimal exacto, sin float.
 */

const NOW = '2026-12-16T12:00:00.000Z';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const fastHash = async (p: string) => `fast:${p}`;
const fastVerify = async (p: string, h: string) => h === `fast:${p}`;
function must<T>(r: ServiceResult<T>): T {
  assert.ok(r.ok, r.ok ? '' : `${r.status} ${r.error} ${JSON.stringify(r.errors ?? {})}`);
  return r.value;
}
const ctx = (role: TenantContext['role'], userId = 'user-1', tenantId = DEFAULT_TENANT_ID): TenantContext =>
  ({ tenantId, userId, role });
const inTenant = <T>(fn: () => Promise<T>, tenantId = DEFAULT_TENANT_ID) =>
  runWithTenant({ tenantId, userId: 'user-1', role: 'owner' }, fn);

function setup(seed = true) {
  const repo = new SqliteRepository(':memory:');
  if (seed) {
    void repo.createTenant({
      id: TENANT_B, name: 'Bar Dos', legalName: null, status: 'active', config: {},
      createdAt: NOW, updatedAt: NOW,
    });
    for (const id of ['user-1', 'user-2']) {
      void repo.createUser({
        id, email: `${id}@bar.es`, name: id, role: 'owner', passwordHash: 'fast:x', active: true,
        emailVerifiedAt: NOW, createdAt: NOW, updatedAt: NOW, lastLoginAt: null,
      }, { skipMembership: true });
    }
  }
  const kitchen = new KitchenService({ repo, now: () => new Date(NOW) });
  const purchasing = new PurchasingService({ repo });
  const finance = new FinanceService({ repo });
  const sales = new SalesService({ sales: repo, repo, kitchen, now: () => new Date(NOW) });
  return { repo, kitchen, purchasing, finance, sales };
}

/** Receta con coste por ración exacto: precio/kg × kg por ración. */
async function makeRecipe(
  kitchen: KitchenService, name: string, pricePerKg: string, kgPerServing: string, sellingPriceGross: string,
) {
  const ingredient = must(await kitchen.createIngredient({
    name: `Ingrediente ${name}`, category: 'General', supplier: null,
    purchasePrice: pricePerKg, purchaseQuantity: '1', purchaseUnit: 'kg',
    consumptionUnit: 'kg', wastePct: '0',
  }));
  const recipe = must(await kitchen.createRecipe({
    name, description: '', category: 'Platos', servings: 1, vatRatePct: '10',
    sellingPriceGross, targetFoodCostPct: '30',
    lines: [{ ingredientId: ingredient.id, quantity: kgPerServing, unit: 'kg' }],
  }));
  return { ingredient, recipe };
}

test('esquema SQLite v11 y entitlement Sales disponible en Profesional/Grupo', () => {
  assert.equal(SCHEMA_VERSION, 17);
  assert.equal(PLANS.profesional.entitlements.salesCsvImport.available, true);
  assert.equal(PLANS.profesional.entitlements.salesCsvImport.included, true);
  assert.equal(PLANS.grupo.entitlements.salesCsvImport.available, true);
  assert.equal(PLANS.grupo.entitlements.salesCsvImport.included, true);
  assert.equal(PLANS.esencial.entitlements.salesCsvImport.included, false);
  assert.match(PLANS.profesional.entitlements.salesCsvImport.label, /Brandium Sales/);
});

test('migración SQLite v9→v10 con copia previa y datos intactos', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'brandium-sales-'));
  const path = join(dir, 'brandium.db');
  try {
    const first = new SqliteRepository(path);
    await inTenant(async () => {
      await first.createIngredient({
        id: '11111111-1111-4111-8111-111111111111', name: 'Tomate', category: 'Verdura',
        supplier: null, supplierId: null, purchasePrice: '2', purchaseQuantity: '1',
        purchaseUnit: 'kg', consumptionUnit: 'kg', wastePct: '0', priceUpdatedAt: NOW,
        stockBase: '0', minStockBase: '0', isDemo: false, createdAt: NOW, updatedAt: NOW,
      });
    });
    first.close();
    // Simula una base v9: sin tablas de ventas y user_version 9.
    const raw = new DatabaseSync(path);
    raw.exec('DROP TABLE sales_history; DROP TABLE sales_product_mappings; DROP TABLE sales_records; PRAGMA user_version = 9;');
    raw.close();
    const upgraded = new SqliteRepository(path);
    assert.equal(upgraded.schemaVersion(), 17);
    assert.ok(readdirSync(dir).some((f) => f.includes('.pre-v10-') && f.endsWith('.bak')),
      'copia de seguridad previa a la migración v10');
    await inTenant(async () => {
      assert.equal((await upgraded.listIngredients()).length, 1);
      assert.deepEqual(await upgraded.listSales(), []);
    });
    upgraded.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('venta manual vinculada: bruto tras descuento, base, IVA, coste y margen exactos', async () => {
  const { repo, kitchen, sales } = setup();
  await inTenant(async () => {
    const { recipe } = await makeRecipe(kitchen, 'Salmón a la plancha', '20', '0.2', '22');
    assert.equal(recipe.costPerServing, '4');
    const sale = must(await sales.create(ctx('manager'), {
      date: '2026-12-10', recipeId: recipe.id, quantity: '10',
      unitPriceGross: '22', discountPct: '10', externalId: 'TPV-100',
    }));
    assert.equal(sale.productName, 'Salmón a la plancha');
    assert.equal(sale.costPerServingSnapshot, '4');
    assert.equal(sale.vatRatePct, '10'); // heredado de la receta
    assert.equal(sale.pendingLink, false);
    // Bruto 10×22×0,9=198; base 198/1,1=180; IVA 18; coste 40; margen 140 (77,777…%).
    assert.equal(sale.amounts.gross, '198');
    assert.equal(sale.amounts.netBase, '180');
    assert.equal(sale.amounts.vatAmount, '18');
    assert.equal(sale.amounts.estimatedCost, '40');
    assert.equal(sale.amounts.grossMargin, '140');
    assert.ok(sale.amounts.grossMarginPct?.startsWith('77.777'));

    const returned = must(await sales.create(ctx('manager'), {
      date: '2026-12-11', recipeId: recipe.id, kind: 'return',
      quantity: '2', unitPriceGross: '22',
    }));
    assert.equal(returned.amounts.signedQuantity, '-2');
    assert.equal(returned.amounts.gross, '-44');
    assert.equal(returned.amounts.netBase, '-40');
    assert.equal(returned.amounts.estimatedCost, '-8');
    assert.equal(returned.amounts.grossMargin, '-32');

    // Sin vincular: facturación sí, coste/margen null (nunca 0 inventado).
    const pending = must(await sales.create(ctx('owner'), {
      date: '2026-12-11', productName: 'Café solo', quantity: '20', unitPriceGross: '1.65',
    }));
    assert.equal(pending.pendingLink, true);
    assert.equal(pending.amounts.gross, '33');
    assert.equal(pending.amounts.estimatedCost, null);
    assert.equal(pending.amounts.grossMargin, null);
    assert.equal(pending.amounts.grossMarginPct, null);

    // Validación y duplicado de id externo.
    for (const bad of [
      { date: '2026-12-17', productName: 'X', quantity: '1', unitPriceGross: '1' }, // futura
      { date: '2026-12-10', productName: 'X', quantity: '0', unitPriceGross: '1' },
      { date: '2026-12-10', productName: 'X', quantity: '1', unitPriceGross: '-1' },
      { date: '2026-12-10', productName: 'X', quantity: '1', unitPriceGross: '1', discountPct: '101' },
      { date: '2026-12-10', quantity: '1', unitPriceGross: '1' }, // sin producto ni receta
      { date: '10/12/2026', productName: 'X', quantity: '1', unitPriceGross: '1' },
    ]) {
      assert.equal((await sales.create(ctx('owner'), bad)).ok, false, JSON.stringify(bad));
    }
    const dup = await sales.create(ctx('owner'), {
      date: '2026-12-12', productName: 'Otro', quantity: '1', unitPriceGross: '1', externalId: 'TPV-100',
    });
    assert.equal(dup.ok, false);
    if (!dup.ok) assert.equal(dup.status, 409);

    // Permisos: empleado lee pero no escribe.
    const denied = await sales.create(ctx('employee'), {
      date: '2026-12-10', productName: 'X', quantity: '1', unitPriceGross: '1',
    });
    assert.equal(denied.ok, false);
    if (!denied.ok) assert.equal(denied.status, 403);
    const list = must(await sales.list(ctx('employee'), { pending: true }));
    assert.equal(list.count, 1);
    assert.equal(list.pendingCount, 1);
    assert.equal(requiredPermission('GET', '/api/sales'), 'business:read');
    assert.equal(requiredPermission('GET', '/api/sales/summary'), 'business:read');
    assert.equal(requiredPermission('POST', '/api/sales'), 'business:write');
    assert.equal(requiredPermission('POST', '/api/sales/import/preview'), 'business:write');
    assert.equal(requiredPermission('POST', '/api/sales/import'), 'business:write');
    assert.equal(requiredPermission('PUT', '/api/sales/mappings'), 'business:write');
    assert.equal(requiredPermission('DELETE', '/api/sales/abc'), 'business:write');
  });
  repo.close();
});

test('coste histórico: subir el ingrediente no altera ventas pasadas; vincular captura el coste vigente', async () => {
  const { repo, kitchen, sales } = setup();
  await inTenant(async () => {
    const { ingredient, recipe } = await makeRecipe(kitchen, 'Salmón a la plancha', '20', '0.2', '22');
    const old = must(await sales.create(ctx('owner'), {
      date: '2026-12-01', recipeId: recipe.id, quantity: '10', unitPriceGross: '22',
    }));
    assert.equal(old.costPerServingSnapshot, '4');

    // El salmón se duplica: coste por ración pasa de 4 a 8.
    must(await kitchen.updateIngredient(ingredient.id, {
      name: ingredient.name, category: ingredient.category, supplier: null, supplierId: null,
      purchasePrice: '40', purchaseQuantity: '1', purchaseUnit: 'kg',
      consumptionUnit: 'kg', wastePct: '0',
    }));
    const summary = must(await sales.summary(ctx('owner'), { from: '2026-12-01', to: '2026-12-16' }));
    assert.equal(summary.totals.estimatedCost, '40'); // snapshot antiguo, no 80
    assert.equal(summary.totals.grossMargin, '160');

    // Editar unidades conserva el snapshot; una venta nueva captura el coste nuevo.
    const edited = must(await sales.update(ctx('owner'), old.id, { quantity: '5' }));
    assert.equal(edited.costPerServingSnapshot, '4');
    const fresh = must(await sales.create(ctx('owner'), {
      date: '2026-12-15', recipeId: recipe.id, quantity: '10', unitPriceGross: '22',
    }));
    assert.equal(fresh.costPerServingSnapshot, '8');

    // Pendiente → vincular captura el coste vigente y guarda el mapping TPV.
    const pending = must(await sales.create(ctx('owner'), {
      date: '2026-12-14', productName: 'SALMON PLANCHA', quantity: '3', unitPriceGross: '22',
    }));
    const linked = must(await sales.link(ctx('manager'), pending.id, { recipeId: recipe.id }));
    assert.equal(linked.recipeId, recipe.id);
    assert.equal(linked.costPerServingSnapshot, '8');
    assert.equal(linked.amounts.estimatedCost, '24');
    const mappings = must(await sales.mappings(ctx('employee'))).mappings;
    assert.equal(mappings.length, 1);
    assert.equal(mappings[0]?.normalizedName, 'salmon plancha');
    assert.equal(mappings[0]?.recipeId, recipe.id);

    // Historial trazable: create + link con antes/después.
    const history = must(await sales.historyOf(ctx('owner'), pending.id));
    assert.deepEqual(history.map((h) => h.action), ['create', 'link']);
    assert.equal(history[1]?.before?.recipeId, null);
    assert.equal(history[1]?.after?.recipeId, recipe.id);
    assert.equal(history[1]?.userId, 'user-1');
  });
  repo.close();
});

test('borrado suave con historial y reutilización del id externo', async () => {
  const { repo, sales } = setup();
  await inTenant(async () => {
    const sale = must(await sales.create(ctx('owner'), {
      date: '2026-12-10', productName: 'Menú del día', quantity: '5',
      unitPriceGross: '13.2', externalId: 'TPV-9',
    }));
    const deleted = must(await sales.remove(ctx('owner'), sale.id));
    assert.ok(deleted.deletedAt);
    assert.equal((await sales.get(ctx('owner'), sale.id)).ok, false);
    assert.equal(must(await sales.list(ctx('owner'))).count, 0);
    const history = must(await sales.historyOf(ctx('owner'), sale.id));
    assert.deepEqual(history.map((h) => h.action), ['create', 'delete']);
    // Tras borrar, el mismo id externo puede volver a registrarse.
    const again = must(await sales.create(ctx('owner'), {
      date: '2026-12-10', productName: 'Menú del día', quantity: '5',
      unitPriceGross: '13.2', externalId: 'TPV-9',
    }));
    assert.notEqual(again.id, sale.id);
    assert.equal((await sales.remove(ctx('employee'), again.id)).ok, false);
  });
  repo.close();
});

test('aislamiento entre empresas: ni ver, ni tocar, ni mappings cruzados', async () => {
  const { repo, kitchen, sales } = setup();
  let saleId = '';
  let recipeId = '';
  await inTenant(async () => {
    const { recipe } = await makeRecipe(kitchen, 'Salmón a la plancha', '20', '0.2', '22');
    recipeId = recipe.id;
    const sale = must(await sales.create(ctx('owner'), {
      date: '2026-12-10', recipeId, quantity: '10', unitPriceGross: '22',
    }));
    saleId = sale.id;
    must(await sales.putMappings(ctx('owner'), {
      mappings: [{ externalName: 'SALMON', recipeId }],
    }));
  });
  await inTenant(async () => {
    const other = ctx('owner', 'user-1', TENANT_B);
    assert.equal(must(await sales.list(other)).count, 0);
    assert.equal((await sales.get(other, saleId)).ok, false);
    assert.equal((await sales.update(other, saleId, { quantity: '1' })).ok, false);
    assert.equal((await sales.remove(other, saleId)).ok, false);
    assert.equal((await sales.link(other, saleId, { recipeId })).ok, false);
    assert.equal(must(await sales.mappings(other)).mappings.length, 0);
    const summary = must(await sales.summary(other, { from: '2026-12-01', to: '2026-12-16' }));
    assert.equal(summary.totals.records, 0);
    assert.equal(summary.totals.grossRevenue, '0');
  }, TENANT_B);
  await inTenant(async () => {
    assert.equal(must(await sales.list(ctx('owner'))).count, 1);
  });
  repo.close();
});

test('resumen, comparativa, evolución y rentabilidad con clasificaciones', async () => {
  const { repo, kitchen, sales } = setup();
  await inTenant(async () => {
    const salmon = (await makeRecipe(kitchen, 'Salmón', '20', '0.2', '22')).recipe; // coste 4
    const tortilla = (await makeRecipe(kitchen, 'Tortilla', '2', '0.5', '11')).recipe; // coste 1
    const ensalada = (await makeRecipe(kitchen, 'Ensalada', '6', '0.1', '8.8')).recipe; // coste 0,6
    const sopa = (await makeRecipe(kitchen, 'Sopa', '10', '0.25', '5.5')).recipe; // coste 2,5
    const add = (date: string, recipeId: string | null, productName: string, quantity: string, unitPriceGross: string) =>
      sales.create(ctx('owner'), { date, recipeId, productName, quantity, unitPriceGross }).then(must);
    // Periodo anterior equivalente (15-30 nov): salmón 50 × 22.
    await add('2026-11-20', salmon.id, 'Salmón', '50', '22');
    // Periodo actual (1-16 dic).
    await add('2026-12-02', salmon.id, 'Salmón', '100', '22');
    await add('2026-12-03', tortilla.id, 'Tortilla', '80', '11');
    await add('2026-12-04', ensalada.id, 'Ensalada', '10', '8.8');
    await add('2026-12-05', sopa.id, 'Sopa', '60', '5.5');
    await add('2026-12-06', null, 'Café solo', '200', '2.2');

    const summary = must(await sales.summary(ctx('owner'), { from: '2026-12-01', to: '2026-12-16' }));
    // Bruto: 2200+880+88+330+440=3938. Base: 2000+800+80+300+400=3580.
    assert.equal(summary.totals.grossRevenue, '3938');
    assert.equal(summary.totals.netBase, '3580');
    assert.equal(summary.totals.vatAmount, '358');
    assert.equal(summary.totals.netUnits, '450');
    assert.equal(summary.totals.unlinkedRecords, 1);
    assert.equal(summary.totals.unlinkedGrossRevenue, '440');
    // Coste solo vinculado: 400+80+6+150=636; margen 3180-636=2544 sobre base con coste.
    assert.equal(summary.totals.estimatedCost, '636');
    assert.equal(summary.totals.costedNetBase, '3180');
    assert.equal(summary.totals.grossMargin, '2544');
    assert.equal(summary.totals.grossMarginPct, '80');
    assert.ok(summary.warnings.some((w) => w.includes('sin vincular')));
    assert.ok(summary.notes.some((n) => n.includes('No es beneficio neto')));
    // Comparativa con 15-30 nov (bruto 1100).
    assert.deepEqual(summary.previousPeriod, { from: '2026-11-15', to: '2026-11-30' });
    assert.equal(summary.previousTotals.grossRevenue, '1100');
    assert.equal(summary.deltas.grossRevenue.absolute, '2838');
    assert.ok(summary.deltas.grossRevenue.pct?.startsWith('258'));
    assert.equal(summary.deltas.grossMarginPct.absolute, '0'); // 80% en ambos
    assert.equal(summary.deltas.grossMarginPct.pct, null);
    // Evolución diaria/semanal/mensual con huecos a cero.
    assert.equal(summary.evolution.length, 16);
    const weekly = must(await sales.summary(ctx('owner'), { from: '2026-12-01', to: '2026-12-16', groupBy: 'week' }));
    assert.deepEqual(weekly.evolution.map((b) => b.period), ['2026-11-30', '2026-12-07', '2026-12-14']);
    const monthly = must(await sales.summary(ctx('owner'), { from: '2026-12-01', to: '2026-12-16', groupBy: 'month' }));
    assert.deepEqual(monthly.evolution.map((b) => b.period), ['2026-12']);
    assert.equal(monthly.evolution[0]?.grossRevenue, '3938');

    const products = must(await sales.products(ctx('owner'), { from: '2026-12-01', to: '2026-12-16' }));
    assert.equal(products.products.length, 5);
    const salmonRow = products.products.find((p) => p.productName === 'Salmón');
    assert.equal(salmonRow?.netUnits, '100');
    assert.equal(salmonRow?.averagePriceGross, '22');
    assert.equal(salmonRow?.grossMargin, '1600');
    assert.equal(salmonRow?.marginPerUnit, '16');
    assert.ok(salmonRow?.contributionPct?.startsWith('62.89'));
    assert.equal(salmonRow?.evolution.length, 16);
    const cafe = products.products.find((p) => p.productName === 'Café solo');
    assert.equal(cafe?.pendingLink, true);
    assert.equal(cafe?.grossMargin, null);
    const c = products.classifications;
    assert.deepEqual(c.bestSellers.map((e) => e.productName), ['Café solo', 'Salmón', 'Tortilla', 'Sopa', 'Ensalada']);
    assert.deepEqual(c.mostProfitablePerUnit.map((e) => e.productName), ['Salmón', 'Tortilla', 'Ensalada', 'Sopa']);
    assert.deepEqual(c.highestContribution.map((e) => e.productName), ['Salmón', 'Tortilla', 'Sopa', 'Ensalada']);
    assert.deepEqual(c.lowestPerformance.map((e) => e.productName), ['Ensalada', 'Sopa', 'Tortilla', 'Salmón']);
    assert.deepEqual(c.highVolumeLowMargin.map((e) => e.productName), ['Salmón']);
    assert.deepEqual(c.lowVolume.map((e) => e.productName), ['Ensalada', 'Sopa']);
    assert.ok(products.classificationRules.bestSellers);
  });
  repo.close();
});

test('importación CSV: vista previa, errores por fila, duplicados y pendientes', async () => {
  const { repo, kitchen, sales } = setup();
  await inTenant(async () => {
    const { recipe } = await makeRecipe(kitchen, 'Salmón a la plancha', '20', '0.2', '22');
    must(await sales.putMappings(ctx('owner'), {
      mappings: [{ externalName: 'SALMÓN PLANCHA', recipeId: recipe.id }],
    }));
    const csv = '﻿fecha;producto;unidades;precio;iva;descuento_pct;tipo;id_externo;receta\r\n'
      + '2026-12-10;SALMÓN PLANCHA;10;22,00;10;0;venta;TPV-1;\r\n'
      + '10/12/2026;"Menú; del día";5;13,20;10;10;venta;;\r\n'
      + '2026-12-11;Salmón a la plancha;2;22.00;10;0;devolucion;TPV-2;\r\n'
      + '2026-12-12;SALMÓN PLANCHA;1;22,00;10;0;venta;TPV-1;\r\n'
      + '10/12/2026;"Menú; del día";5;13,20;10;10;venta;;\r\n'
      + '2026-12-20;Café solo;20;1,65;10;0;venta;TPV-3;\r\n'
      + '2026-12-12;Café solo;abc;1,65;10;0;venta;TPV-4;\r\n'
      + '2026-12-12;Café solo;20;1,65;10;0;venta;TPV-5;Receta inexistente\r\n';

    const preview = must(await sales.importPreview(ctx('manager'), { filename: 'tpv.csv', content: csv }));
    assert.equal(preview.format, 'csv');
    assert.equal(preview.total, 8);
    assert.equal(preview.valid, 4);
    assert.equal(preview.errors, 2);
    assert.equal(preview.duplicates, 2);
    assert.equal(preview.pending, 2);
    assert.equal(preview.linked, 2);
    assert.equal(preview.rows[0]?.recipeName, 'Salmón a la plancha'); // mapping guardado
    assert.equal(preview.rows[1]?.data?.productName, 'Menú; del día'); // comillas con ;
    assert.equal(preview.rows[1]?.data?.date, '2026-12-10'); // DD/MM/YYYY
    assert.equal(preview.rows[2]?.data?.kind, 'return');
    assert.equal(preview.rows[3]?.status, 'duplicate'); // id externo repetido
    assert.equal(preview.rows[4]?.status, 'duplicate'); // huella exacta repetida
    assert.ok(preview.rows[5]?.errors.some((e) => e.includes('futura')));
    assert.ok(preview.rows[7]?.warnings.some((e) => e.includes('pendiente')));
    // La vista previa no importa nada.
    assert.equal(must(await sales.list(ctx('owner'))).count, 0);
    // Empleado no importa ni previsualiza.
    assert.equal((await sales.importPreview(ctx('employee'), { content: csv })).ok, false);

    const result = must(await sales.importSales(ctx('manager'), { filename: 'tpv.csv', content: csv }));
    assert.equal(result.imported, 4);
    assert.equal(result.rejected, 2);
    assert.equal(result.duplicates, 2);
    assert.equal(result.pending, 2);
    const list = must(await sales.list(ctx('owner'), { limit: 50 }));
    assert.equal(list.count, 4);
    assert.equal(list.pendingCount, 2);
    const imported = list.sales.find((s) => s.externalId === 'TPV-1');
    assert.equal(imported?.source, 'csv');
    assert.equal(imported?.costPerServingSnapshot, '4');
    const history = must(await sales.historyOf(ctx('owner'), imported?.id as string));
    assert.deepEqual(history.map((h) => h.action), ['import']);

    // Reimportar el mismo fichero: todo duplicado o error, nada nuevo.
    const again = must(await sales.importSales(ctx('manager'), { filename: 'tpv.csv', content: csv }));
    assert.equal(again.imported, 0);
    assert.equal(again.duplicates, 6);
    assert.equal(again.rejected, 2);

    // CSV con comas y decimales con punto.
    const commaCsv = 'fecha,producto,unidades,precio,iva,tipo\n'
      + '2026-12-13,"Sopa, grande",4,12.50,10,venta\n';
    const comma = must(await sales.importSales(ctx('owner'), { content: commaCsv }));
    assert.equal(comma.imported, 1);
    assert.equal(comma.pending, 1);

    // Cabecera incompleta y fichero vacío: error claro, sin importar.
    assert.equal((await sales.importPreview(ctx('owner'), { content: 'fecha;producto\n2026-12-10;X\n' })).ok, false);
    assert.equal((await sales.importPreview(ctx('owner'), { content: '   ' })).ok, false);
  });
  repo.close();
});

test('mapping explícito en la importación se guarda y manda sobre el nombre', async () => {
  const { repo, kitchen, sales } = setup();
  await inTenant(async () => {
    const { recipe } = await makeRecipe(kitchen, 'Tortilla española', '2', '0.5', '11');
    const csv = 'fecha;producto;unidades;precio;iva\n2026-12-10;PLATO ESTRELLA;30;11,00;10\n';
    const result = must(await sales.importSales(ctx('owner'), {
      filename: 'tpv.csv', content: csv,
      mappings: [{ externalName: 'PLATO ESTRELLA', recipeId: recipe.id }],
    }));
    assert.equal(result.imported, 1);
    assert.equal(result.linked, 1);
    assert.equal(result.pending, 0);
    const mappings = must(await sales.mappings(ctx('owner'))).mappings;
    assert.equal(mappings[0]?.normalizedName, 'plato estrella');
    // Borrar la correspondencia con recipeId null.
    must(await sales.putMappings(ctx('owner'), {
      mappings: [{ externalName: 'PLATO ESTRELLA', recipeId: null }],
    }));
    assert.equal(must(await sales.mappings(ctx('owner'))).mappings.length, 0);
    // Mapping a receta inexistente: error.
    assert.equal((await sales.putMappings(ctx('owner'), {
      mappings: [{ externalName: 'X', recipeId: '99999999-9999-4999-8999-999999999999' }],
    })).ok, false);
  });
  repo.close();
});

// ───── XLSX generado en el test (ZIP deflate + sharedStrings + inlineStr) ─────

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();
const crc32 = (data: Uint8Array): number => {
  let crc = 0xffffffff;
  for (const byte of data) crc = (CRC_TABLE[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
};

function zipDeflated(files: Array<{ name: string; content: string }>): Uint8Array {
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const file of files) {
    const name = encoder.encode(file.name);
    const data = encoder.encode(file.content);
    const compressed = deflateRawSync(data);
    const crc = crc32(data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true);
    local.setUint16(8, 8, true); // deflate
    local.setUint32(14, crc, true);
    local.setUint32(18, compressed.length, true);
    local.setUint32(22, data.length, true);
    local.setUint16(26, name.length, true);
    chunks.push(new Uint8Array(local.buffer), name, compressed);
    const cen = new DataView(new ArrayBuffer(46));
    cen.setUint32(0, 0x02014b50, true);
    cen.setUint16(4, 20, true);
    cen.setUint16(6, 20, true);
    cen.setUint16(8, 0x0800, true);
    cen.setUint16(10, 8, true);
    cen.setUint32(16, crc, true);
    cen.setUint32(20, compressed.length, true);
    cen.setUint32(24, data.length, true);
    cen.setUint16(28, name.length, true);
    cen.setUint32(42, offset, true);
    central.push(new Uint8Array(cen.buffer), name);
    offset += 30 + name.length + compressed.length;
  }
  const centralSize = central.reduce((n, c) => n + c.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);
  const all = [...chunks, ...central, new Uint8Array(end.buffer)];
  const out = new Uint8Array(all.reduce((n, c) => n + c.length, 0));
  let pos = 0;
  for (const c of all) { out.set(c, pos); pos += c.length; }
  return out;
}

function makeXlsx(): Uint8Array {
  const shared = ['fecha', 'producto', 'unidades', 'precio', 'iva', 'descuento_pct', 'tipo', 'id_externo', 'receta',
    'Salmón a la plancha', 'venta', 'XLSX-1'];
  const sharedXml = `<?xml version="1.0" encoding="UTF-8"?>`
    + `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${shared.length}" uniqueCount="${shared.length}">`
    + shared.map((s) => `<si><t>${s}</t></si>`).join('') + '</sst>';
  const header = shared.slice(0, 9)
    .map((_, i) => `<c r="${String.fromCharCode(65 + i)}1" t="s"><v>${i}</v></c>`).join('');
  const serial = Math.round((Date.UTC(2026, 11, 10) - Date.UTC(1899, 11, 30)) / 86_400_000);
  // Fila 2: fecha serial Excel, producto compartido, precio con fórmula cacheada.
  const row2 = `<row r="2"><c r="A2"><v>${serial}</v></c><c r="B2" t="s"><v>9</v></c>`
    + '<c r="C2"><v>10</v></c><c r="D2"><f>11*2</f><v>22</v></c><c r="E2"><v>10</v></c>'
    + '<c r="F2"><v>0</v></c><c r="G2" t="s"><v>10</v></c><c r="H2" t="s"><v>11</v></c></row>';
  // Fila 3: inlineStr pendiente, fecha texto DD/MM/YYYY, decimal exacto.
  const row3 = '<row r="3"><c r="A3" t="inlineStr"><is><t>11/12/2026</t></is></c>'
    + '<c r="B3" t="inlineStr"><is><t>Café solo</t></is></c>'
    + '<c r="C3"><v>20</v></c><c r="D3"><v>1.65</v></c><c r="E3"><v>10</v></c></row>';
  const sheet = `<?xml version="1.0" encoding="UTF-8"?>`
    + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + `<sheetData><row r="1">${header}</row>${row2}${row3}</sheetData></worksheet>`;
  return zipDeflated([
    { name: '[Content_Types].xml', content: '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>' },
    {
      name: 'xl/workbook.xml',
      content: '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
        + 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
        + '<sheets><sheet name="Ventas" sheetId="1" r:id="rId1"/></sheets></workbook>',
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      content: '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
    },
    { name: 'xl/sharedStrings.xml', content: sharedXml },
    { name: 'xl/worksheets/sheet1.xml', content: sheet },
  ]);
}

test('importación XLSX real: deflate, sharedStrings, inlineStr, serial Excel y fórmula cacheada', async () => {
  const { repo, kitchen, sales } = setup();
  await inTenant(async () => {
    await makeRecipe(kitchen, 'Salmón a la plancha', '20', '0.2', '22');
    const contentBase64 = Buffer.from(makeXlsx()).toString('base64');
    const preview = must(await sales.importPreview(ctx('owner'), { filename: 'tpv.xlsx', contentBase64 }));
    assert.equal(preview.format, 'xlsx');
    assert.equal(preview.total, 2);
    assert.equal(preview.valid, 2);
    assert.equal(preview.linked, 1);
    assert.equal(preview.pending, 1);
    assert.equal(preview.rows[0]?.data?.date, '2026-12-10'); // serial Excel
    assert.equal(preview.rows[0]?.data?.unitPriceGross, '22'); // valor cacheado de la fórmula
    assert.equal(preview.rows[1]?.data?.date, '2026-12-11');
    assert.equal(preview.rows[1]?.data?.unitPriceGross, '1.65');
    const result = must(await sales.importSales(ctx('owner'), { filename: 'tpv.xlsx', contentBase64 }));
    assert.equal(result.imported, 2);
    const list = must(await sales.list(ctx('owner')));
    assert.ok(list.sales.every((s) => s.source === 'xlsx'));
    // XLSX corrupto: error claro.
    const bad = Buffer.from('no soy un xlsx').toString('base64');
    assert.equal((await sales.importPreview(ctx('owner'), { filename: 'x.xlsx', contentBase64: bad })).ok, false);
  });
  repo.close();
});

test('plantillas CSV y XLSX descargables y reimportables', async () => {
  const { repo, sales } = setup();
  await inTenant(async () => {
    const csv = sales.templateCsv();
    assert.ok(csv.startsWith('﻿fecha;producto;unidades;precio;iva;descuento_pct;tipo;id_externo;receta'));
    const csvPreview = must(await sales.importPreview(ctx('owner'), { filename: 'plantilla.csv', content: csv }));
    assert.equal(csvPreview.total, 0);
    const xlsx = sales.templateXlsx();
    assert.equal(xlsx[0], 0x50); // PK
    assert.equal(xlsx[1], 0x4b);
    const xlsxPreview = must(await sales.importPreview(ctx('owner'), {
      filename: 'plantilla.xlsx', contentBase64: Buffer.from(xlsx).toString('base64'),
    }));
    assert.equal(xlsxPreview.format, 'xlsx');
    assert.equal(xlsxPreview.total, 0);
  });
  repo.close();
});

test('informes CSV de ventas, rentabilidad, evolución, contribución y bajo rendimiento', async () => {
  const { repo, kitchen, sales } = setup();
  await inTenant(async () => {
    const { recipe } = await makeRecipe(kitchen, 'Salmón', '20', '0.2', '22');
    must(await sales.create(ctx('owner'), {
      date: '2026-12-10', recipeId: recipe.id, quantity: '10', unitPriceGross: '22',
    }));
    must(await sales.create(ctx('owner'), {
      date: '2026-12-10', productName: '=SUM(A1:A9)', quantity: '1', unitPriceGross: '5.5',
    }));
    const params = { from: '2026-12-01', to: '2026-12-16' };
    for (const type of ['sales', 'products', 'evolution', 'contribution', 'low-performance']) {
      const report = must(await sales.report(ctx('employee'), type, params));
      assert.ok(report.columns.length > 0, type);
      const text = reportToCsv(report);
      assert.ok(text.startsWith('﻿'), `${type}: BOM`);
      assert.ok(text.includes(';'), `${type}: separador ;`);
    }
    const salesCsv = reportToCsv(must(await sales.report(ctx('owner'), 'sales', params)));
    assert.ok(salesCsv.includes('220,00'), 'decimales con coma');
    assert.ok(salesCsv.includes("'=SUM(A1:A9)"), 'inyección de fórmulas neutralizada');
    assert.ok(salesCsv.includes('TOTAL'));
    const evolution = must(await sales.report(ctx('owner'), 'evolution', params));
    assert.equal(evolution.rows.length, 16);
    assert.equal((await sales.report(ctx('owner'), 'inventado', params)).ok, false);
  });
  repo.close();
});

test('memoria demo: ventas aisladas por empresa', async () => {
  const repo = new MemoryRepository();
  const record = {
    id: '33333333-3333-4333-8333-333333333333', tenantId: DEFAULT_TENANT_ID,
    date: '2026-12-10', recipeId: null, productName: 'Café solo', externalId: 'D-1',
    source: 'manual' as const, kind: 'sale' as const, quantity: '2', unitPriceGross: '1.65',
    vatRatePct: '10', discountPct: '0', costPerServingSnapshot: null, notes: '',
    createdBy: null, createdAt: NOW, updatedAt: NOW, deletedAt: null,
  };
  await inTenant(async () => {
    await repo.createSale(record);
    assert.equal((await repo.listSales()).length, 1);
    await assert.rejects(() => repo.createSale({ ...record, id: '44444444-4444-4444-8444-444444444444' }));
  });
  await inTenant(async () => {
    assert.equal((await repo.listSales()).length, 0);
    assert.equal(await repo.getSale(record.id), null);
  }, TENANT_B);
  assert.equal(repo.schemaVersion(), 17);
});

test('HTTP Sales: CRUD, resumen, plantillas, informe e importación; empleado solo lee', async () => {
  const { repo, kitchen, purchasing, finance, sales } = setup(false);
  const auth = new AuthService({ store: repo, hash: fastHash, verify: fastVerify });
  const settings = new SettingsService(repo);
  const audit = new AuditService(repo);
  const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'web');
  const server: Server = createApp(kitchen, webRoot, purchasing, finance, undefined, undefined, {
    auth, settings, audit, backup: new BackupService({ store: repo, dbPath: ':memory:' }), sales,
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const login = async (email: string, password: string) => {
    const res = await fetch(`${base}/api/auth/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    assert.equal(res.status, 200, `login ${email}`);
    const cookies = res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    const csrf = /brandium_csrf=([^;]+)/.exec(cookies)?.[1] ?? '';
    return { 'content-type': 'application/json', cookie: cookies, 'x-csrf-token': decodeURIComponent(csrf) };
  };
  try {
    assert.equal((await fetch(`${base}/api/sales`)).status, 401);
    const setupRes = await fetch(`${base}/api/auth/setup`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Dueña', email: 'duena@bar.es', password: 'Clave-segura-2026', businessName: 'Bar Sales' }),
    });
    assert.ok([200, 201].includes(setupRes.status));
    const cookies = setupRes.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    const csrf = /brandium_csrf=([^;]+)/.exec(cookies)?.[1] ?? '';
    const headers = { 'content-type': 'application/json', cookie: cookies, 'x-csrf-token': decodeURIComponent(csrf) };

    const created = await fetch(`${base}/api/sales`, {
      method: 'POST', headers,
      body: JSON.stringify({ date: '2026-12-10', productName: 'Café solo', quantity: '20', unitPriceGross: '1.65' }),
    });
    assert.equal(created.status, 201);
    const sale = await created.json() as { id: string; pendingLink: boolean };
    assert.equal(sale.pendingLink, true);

    const summary = await (await fetch(`${base}/api/sales/summary?from=2026-12-01&to=2026-12-16`, { headers })).json() as
      { totals: { grossRevenue: string; unlinkedRecords: number } };
    assert.equal(summary.totals.grossRevenue, '33');
    assert.equal(summary.totals.unlinkedRecords, 1);

    const template = await fetch(`${base}/api/sales/template.csv`, { headers });
    assert.equal(template.status, 200);
    assert.match(template.headers.get('content-disposition') ?? '', /attachment/);
    assert.match(await template.text(), /fecha;producto/);
    const templateXlsx = await fetch(`${base}/api/sales/template.xlsx`, { headers });
    assert.equal(templateXlsx.status, 200);
    const xlsxBytes = new Uint8Array(await templateXlsx.arrayBuffer());
    assert.deepEqual([...xlsxBytes.slice(0, 2)], [0x50, 0x4b]);

    const report = await fetch(`${base}/api/sales/report.csv?type=sales&from=2026-12-01&to=2026-12-16`, { headers });
    assert.equal(report.status, 200);
    assert.match(report.headers.get('content-type') ?? '', /text\/csv/);
    assert.match(await report.text(), /Café solo/);

    const csv = 'fecha;producto;unidades;precio;iva\n2026-12-11;Café solo;10;1,65;10\n';
    const preview = await (await fetch(`${base}/api/sales/import/preview`, {
      method: 'POST', headers, body: JSON.stringify({ filename: 'tpv.csv', content: csv }),
    })).json() as { valid: number };
    assert.equal(preview.valid, 1);
    const imported = await (await fetch(`${base}/api/sales/import`, {
      method: 'POST', headers, body: JSON.stringify({ filename: 'tpv.csv', content: csv }),
    })).json() as { imported: number };
    assert.equal(imported.imported, 1);

    const updated = await fetch(`${base}/api/sales/${sale.id}`, {
      method: 'PUT', headers, body: JSON.stringify({ quantity: '25' }),
    });
    assert.equal(updated.status, 200);
    const history = await (await fetch(`${base}/api/sales/${sale.id}/history`, { headers })).json() as unknown[];
    assert.equal(history.length, 2);
    const deleted = await fetch(`${base}/api/sales/${sale.id}`, { method: 'DELETE', headers });
    assert.equal(deleted.status, 204);

    // Empleado (viewer): lee, no escribe ni importa.
    const userRes = await fetch(`${base}/api/users`, {
      method: 'POST', headers,
      body: JSON.stringify({ name: 'Empleado', email: 'empleado@bar.es', password: 'Clave-segura-2026', role: 'viewer' }),
    });
    assert.ok([200, 201].includes(userRes.status), `crear empleado ${userRes.status}`);
    const employeeHeaders = await login('empleado@bar.es', 'Clave-segura-2026');
    assert.equal((await fetch(`${base}/api/sales`, { headers: employeeHeaders })).status, 200);
    assert.equal((await fetch(`${base}/api/sales`, {
      method: 'POST', headers: employeeHeaders,
      body: JSON.stringify({ date: '2026-12-10', productName: 'X', quantity: '1', unitPriceGross: '1' }),
    })).status, 403);
    assert.equal((await fetch(`${base}/api/sales/import/preview`, {
      method: 'POST', headers: employeeHeaders, body: JSON.stringify({ content: csv }),
    })).status, 403);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    repo.close();
  }
});
