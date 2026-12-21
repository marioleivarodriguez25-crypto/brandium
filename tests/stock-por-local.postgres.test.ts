import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PgPool } from '../src/data/postgres/types.ts';
import { MIGRATIONS_DIR, migrate } from '../src/data/postgres/migrations.ts';
import { PostgresRepository } from '../src/data/postgres/repository.ts';
import { DEFAULT_TENANT_ID } from '../src/shared/tenancy.ts';
import { runWithTenant } from '../src/tenancy/context.ts';
import { POSTGRES_AVAILABLE, REQUIRE_POSTGRES, createTestDatabase, openPool, type TestDb } from './helpers/pgTestDb.ts';

/**
 * Stock por local sobre PostgreSQL REAL: migración 0013 con backfill al
 * principal sin pérdida, RLS + FORCE en ingredient_location_stock, FK
 * compuestas que rechazan ingrediente/local de otra empresa y totales
 * exactos (NUMERIC, sin float).
 */

if (REQUIRE_POSTGRES && !POSTGRES_AVAILABLE) throw new Error('REQUIRE_POSTGRES=1 pero falta BRANDIUM_TEST_DATABASE_URL');
const skip = POSTGRES_AVAILABLE ? false : 'BRANDIUM_TEST_DATABASE_URL no definida';

describe('stock por local en PostgreSQL real', { skip }, () => {
  let db: TestDb;
  let admin: PgPool;
  let app: PgPool;
  let repo: PostgresRepository;
  const tenantB = randomUUID();
  const now = '2026-12-21T08:00:00.000Z';
  const legacyIngredientId = randomUUID();
  let playaId = '';
  let playaBId = '';

  const asTenant = <T>(tenantId: string, fn: () => Promise<T>): Promise<T> =>
    runWithTenant({ tenantId, userId: null, role: 'owner' }, fn);

  before(async () => {
    db = await createTestDatabase();
    admin = await openPool(db.url, 4);
    // Aplica solo hasta 0012, crea un ingrediente histórico con stock y
    // mínimo, y después migra a 0013: el backfill debe moverlos al principal.
    const dir = mkdtempSync(join(tmpdir(), 'brandium-mig-12-'));
    try {
      for (const f of readdirSync(MIGRATIONS_DIR).filter((x) => x.endsWith('.sql')).sort().slice(0, 12)) {
        copyFileSync(join(MIGRATIONS_DIR, f), join(dir, f));
      }
      const applied12 = await migrate(admin, { dir });
      assert.equal(applied12.length, 12);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const client = await admin.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [DEFAULT_TENANT_ID]);
      await client.query(
        `INSERT INTO ingredients (tenant_id, id, name, category, purchase_price, purchase_quantity,
           purchase_unit, consumption_unit, waste_pct, price_updated_at, stock_base, min_stock_base,
           is_demo, created_at, updated_at)
         VALUES ($1::uuid,$2::uuid,'Salmón histórico','Pescado',20,1,'kg','kg',0,$3::timestamptz,
           12500.5,3000,FALSE,$3::timestamptz,$3::timestamptz)`,
        [DEFAULT_TENANT_ID, legacyIngredientId, now],
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
    const applied = await migrate(admin);
    assert.deepEqual(applied, [13], 'la migración 0013 de stock por local se aplica');
    await admin.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'brandium_app_stock_test') THEN
        CREATE ROLE brandium_app_stock_test LOGIN PASSWORD 'test-only' NOBYPASSRLS INHERIT;
      END IF;
    END $$`);
    await admin.query('GRANT brandium_app TO brandium_app_stock_test');
    const appUrl = db.url.replace(/\/\/[^@]+@/, '//brandium_app_stock_test:test-only@');
    app = await openPool(appUrl, 4);
    repo = new PostgresRepository(app);
    await asTenant(tenantB, () => repo.createTenant({
      id: tenantB, name: 'Bar Dos', legalName: null, status: 'active', config: {},
      createdAt: now, updatedAt: now,
    }));
  });

  after(async () => {
    await app?.end().catch(() => {});
    await admin?.query('DROP OWNED BY brandium_app_stock_test').catch(() => {});
    await admin?.query('DROP ROLE IF EXISTS brandium_app_stock_test').catch(() => {});
    await admin?.end().catch(() => {});
    await db?.drop();
  });

  test('backfill 0013: stock y mínimo históricos en el principal, sin pérdida', async () => {
    await asTenant(DEFAULT_TENANT_ID, async () => {
      const primary = (await repo.listLocations()).find((l) => l.isPrimary)!;
      const row = await repo.getLocationStock(legacyIngredientId, null);
      assert.equal(row!.locationId, primary.id);
      assert.equal(row!.stockBase, '12500.5');
      assert.equal(row!.minStockBase, '3000');
      assert.equal((await repo.getIngredient(legacyIngredientId))!.stockBase, '12500.5');
    });
  });

  test('RLS + FORCE activos y FK compuestas en ingredient_location_stock', async () => {
    const r = await admin.query(
      `SELECT relrowsecurity, relforcerowsecurity FROM pg_class
        WHERE relnamespace = 'public'::regnamespace AND relname = 'ingredient_location_stock'`);
    assert.equal(r.rows[0]!.relrowsecurity, true);
    assert.equal(r.rows[0]!.relforcerowsecurity, true);
    const fks = await admin.query(
      `SELECT conname FROM pg_constraint
        WHERE conrelid = 'ingredient_location_stock'::regclass AND contype = 'f'
        ORDER BY conname`);
    assert.deepEqual(fks.rows.map((x) => x.conname), [
      'ingredient_location_stock_ingredient_tenant_fkey',
      'ingredient_location_stock_location_tenant_fkey',
      'ingredient_location_stock_tenant_id_fkey',
    ]);
  });

  test('existencias separadas, totales exactos y aislamiento entre empresas', async () => {
    await asTenant(DEFAULT_TENANT_ID, async () => {
      playaId = randomUUID();
      await repo.createLocation({
        id: playaId, tenantId: DEFAULT_TENANT_ID, name: 'Playa', address: null,
        isPrimary: false, active: true, createdAt: now, updatedAt: now,
      });
      assert.equal(await repo.setLocationStock(legacyIngredientId, playaId, '250.25', now), true);
      assert.equal(await repo.setLocationMinStock(legacyIngredientId, playaId, '100', now), true);
      const ing = await repo.getIngredient(legacyIngredientId);
      assert.equal(ing!.stockBase, '12750.75');
      assert.equal(ing!.minStockBase, '3100');
      assert.equal((await repo.listLocationStock({ ingredientId: legacyIngredientId })).length, 2);
    });
    await asTenant(tenantB, async () => {
      playaBId = randomUUID();
      await repo.createLocation({
        id: playaBId, tenantId: tenantB, name: 'Playa B', address: null,
        isPrimary: false, active: true, createdAt: now, updatedAt: now,
      });
      // B no ve el stock de A ni puede escribir en su ingrediente/local.
      assert.deepEqual(await repo.listLocationStock({ ingredientId: legacyIngredientId }), []);
      assert.equal(await repo.setLocationStock(legacyIngredientId, playaBId, '1', now), false);
      assert.equal(await repo.getLocationStock(legacyIngredientId, playaId), null);
    });
    await asTenant(DEFAULT_TENANT_ID, async () => {
      // Local de otra empresa: false, sin tocar nada.
      assert.equal(await repo.setLocationStock(legacyIngredientId, playaBId, '1', now), false);
      assert.equal((await repo.getIngredient(legacyIngredientId))!.stockBase, '12750.75');
    });
    // Sin contexto de empresa no se ve ninguna fila.
    const direct = await app.query('SELECT count(*)::int AS n FROM ingredient_location_stock');
    assert.equal(direct.rows[0]!.n, 0);
  });
});
