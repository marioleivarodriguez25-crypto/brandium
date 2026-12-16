import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { PgPool } from '../src/data/postgres/types.ts';
import { migrate } from '../src/data/postgres/migrations.ts';
import { PostgresRepository } from '../src/data/postgres/repository.ts';
import { KitchenService } from '../src/services/kitchenService.ts';
import { SalesService } from '../src/services/salesService.ts';
import { DEFAULT_TENANT_ID } from '../src/shared/tenancy.ts';
import { runWithTenant } from '../src/tenancy/context.ts';
import { POSTGRES_AVAILABLE, REQUIRE_POSTGRES, createTestDatabase, openPool, type TestDb } from './helpers/pgTestDb.ts';

/**
 * Brandium Sales sobre PostgreSQL REAL: migración 0008, RLS + FORCE en
 * sales_records / sales_product_mappings / sales_history, aislamiento total
 * entre empresas y único parcial de id externo entre registros activos.
 */

if (REQUIRE_POSTGRES && !POSTGRES_AVAILABLE) throw new Error('REQUIRE_POSTGRES=1 pero falta BRANDIUM_TEST_DATABASE_URL');
const skip = POSTGRES_AVAILABLE ? false : 'BRANDIUM_TEST_DATABASE_URL no definida';

describe('Brandium Sales en PostgreSQL real', { skip }, () => {
  let db: TestDb;
  let admin: PgPool;
  let app: PgPool;
  let repo: PostgresRepository;
  const tenantB = randomUUID();
  const userA = randomUUID();
  const ingredientId = randomUUID();
  const recipeId = randomUUID();
  const saleId = randomUUID();
  const now = '2026-12-15T12:00:00.000Z';

  const asTenant = <T>(tenantId: string, fn: () => Promise<T>): Promise<T> =>
    runWithTenant({ tenantId, userId: userA, role: 'owner' }, fn);

  const sale = (id: string, externalId: string | null) => ({
    id, tenantId: DEFAULT_TENANT_ID, date: '2026-12-10', recipeId,
    productName: 'Salmón a la plancha', externalId,
    source: 'csv' as const, kind: 'sale' as const, quantity: '10',
    unitPriceGross: '22', vatRatePct: '10', discountPct: '0',
    costPerServingSnapshot: '4', notes: '', createdBy: userA,
    createdAt: now, updatedAt: now, deletedAt: null,
  });

  before(async () => {
    db = await createTestDatabase();
    admin = await openPool(db.url, 4);
    const applied = await migrate(admin);
    assert.ok(applied.includes(8), 'la migración 0008 de ventas se aplica');
    await admin.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'brandium_app_sales_test') THEN
        CREATE ROLE brandium_app_sales_test LOGIN PASSWORD 'test-only' NOBYPASSRLS INHERIT;
      END IF;
    END $$`);
    await admin.query('GRANT brandium_app TO brandium_app_sales_test');
    const appUrl = db.url.replace(/\/\/[^@]+@/, '//brandium_app_sales_test:test-only@');
    app = await openPool(appUrl, 4);
    repo = new PostgresRepository(app);
    await asTenant(tenantB, () => repo.createTenant({
      id: tenantB, name: 'Bar Dos', legalName: null, status: 'active', config: {},
      createdAt: now, updatedAt: now,
    }));
    await asTenant(DEFAULT_TENANT_ID, async () => {
      await repo.createUser({
        id: userA, email: 'a@bar.es', name: 'a@bar.es', role: 'owner', passwordHash: 'x', active: true,
        emailVerifiedAt: now, createdAt: now, updatedAt: now, lastLoginAt: null,
      }, { skipMembership: true });
      await repo.createIngredient({
        id: ingredientId, name: 'Salmón', category: 'Pescado', supplier: null, supplierId: null,
        purchasePrice: '20', purchaseQuantity: '1', purchaseUnit: 'kg', consumptionUnit: 'kg',
        wastePct: '0', priceUpdatedAt: now, stockBase: '0', minStockBase: '0', isDemo: false,
        createdAt: now, updatedAt: now,
      });
      await repo.createRecipe({
        id: recipeId, name: 'Salmón a la plancha', description: '', category: 'Platos',
        servings: 1, vatRatePct: '10', sellingPriceGross: '22', targetFoodCostPct: '30',
        lines: [{ ingredientId, quantity: '0.2', unit: 'kg' }],
        isDemo: false, createdAt: now, updatedAt: now,
      });
      await repo.createSale(sale(saleId, 'TPV-PG-1'));
      await repo.upsertMapping({
        id: randomUUID(), tenantId: DEFAULT_TENANT_ID, externalName: 'SALMON PLANCHA',
        normalizedName: 'salmon plancha', recipeId, createdAt: now, updatedAt: now,
      });
      await repo.createHistory({
        id: randomUUID(), tenantId: DEFAULT_TENANT_ID, saleId, action: 'import',
        before: null, after: sale(saleId, 'TPV-PG-1'), userId: userA, createdAt: now,
      });
    });
  });

  after(async () => {
    await app?.end().catch(() => {});
    await admin?.query('DROP OWNED BY brandium_app_sales_test').catch(() => {});
    await admin?.query('DROP ROLE IF EXISTS brandium_app_sales_test').catch(() => {});
    await admin?.end().catch(() => {});
    await db?.drop();
  });

  test('RLS + FORCE RLS activos en las tres tablas de ventas', async () => {
    const r = await admin.query(
      `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
        WHERE relnamespace = 'public'::regnamespace
          AND relname IN ('sales_records','sales_product_mappings','sales_history')
        ORDER BY relname`);
    assert.equal(r.rows.length, 3);
    for (const row of r.rows) {
      assert.equal(row.relrowsecurity, true, String(row.relname));
      assert.equal(row.relforcerowsecurity, true, String(row.relname));
    }
  });

  test('la empresa A ve y gestiona sus ventas, mappings e historial', async () => {
    await asTenant(DEFAULT_TENANT_ID, async () => {
      const list = await repo.listSales();
      assert.equal(list.length, 1);
      assert.equal(list[0]?.quantity, '10');
      assert.equal(list[0]?.costPerServingSnapshot, '4');
      assert.equal(list[0]?.date, '2026-12-10');
      const mappings = await repo.listMappings();
      assert.equal(mappings.length, 1);
      assert.equal(mappings[0]?.recipeId, recipeId);
      const history = await repo.listHistory(saleId);
      assert.equal(history.length, 1);
      assert.equal(history[0]?.action, 'import');
      assert.equal(history[0]?.after?.externalId, 'TPV-PG-1');
      const current = await repo.getSale(saleId);
      assert.ok(current);
      assert.equal(await repo.updateSale({ ...current, quantity: '12' }), true);
      assert.equal((await repo.getSale(saleId))?.quantity, '12');
    });
  });

  test('id externo único entre activos; tras borrado suave se puede reutilizar', async () => {
    await asTenant(DEFAULT_TENANT_ID, async () => {
      await assert.rejects(() => repo.createSale(sale(randomUUID(), 'TPV-PG-1')));
      const current = await repo.getSale(saleId);
      assert.ok(current);
      assert.equal(await repo.updateSale({ ...current, deletedAt: now }), true);
      assert.equal(await repo.getSale(saleId), null);
      assert.ok(await repo.getSale(saleId, true));
      await repo.createSale(sale(randomUUID(), 'TPV-PG-1'));
      assert.equal((await repo.listSales()).length, 1);
    });
  });

  test('la empresa B no ve ni toca las ventas de A, ni sin contexto', async () => {
    await asTenant(tenantB, async () => {
      assert.equal((await repo.listSales({ includeDeleted: true })).length, 0);
      assert.equal(await repo.getSale(saleId, true), null);
      assert.equal(await repo.updateSale({ ...sale(saleId, 'TPV-PG-1'), quantity: '99' }), false);
      assert.equal((await repo.listMappings()).length, 0);
      assert.equal((await repo.listHistory()).length, 0);
      assert.equal(await repo.deleteMapping('salmon plancha'), false);
    });
    for (const table of ['sales_records', 'sales_product_mappings', 'sales_history']) {
      const direct = await app.query(`SELECT count(*)::int AS n FROM ${table}`);
      assert.equal(direct.rows[0]?.n, 0, table);
    }
  });

  test('servicio Sales sobre PG: resumen con snapshot y aislamiento', async () => {
    const kitchen = new KitchenService({ repo, now: () => new Date(now) });
    const sales = new SalesService({ sales: repo, repo, kitchen, now: () => new Date(now) });
    await asTenant(DEFAULT_TENANT_ID, async () => {
      const summary = await sales.summary(
        { tenantId: DEFAULT_TENANT_ID, userId: userA, role: 'owner' },
        { from: '2026-12-01', to: '2026-12-15' },
      );
      assert.ok(summary.ok);
      if (summary.ok) {
        assert.equal(summary.value.totals.grossRevenue, '220');
        assert.equal(summary.value.totals.netBase, '200');
        assert.equal(summary.value.totals.estimatedCost, '40');
        assert.equal(summary.value.totals.grossMargin, '160');
      }
    });
    await asTenant(tenantB, async () => {
      const summary = await sales.summary(
        { tenantId: tenantB, userId: userA, role: 'owner' },
        { from: '2026-12-01', to: '2026-12-15' },
      );
      assert.ok(summary.ok);
      if (summary.ok) assert.equal(summary.value.totals.records, 0);
    });
  });
});
