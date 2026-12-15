import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { PgPool } from '../src/data/postgres/types.ts';
import { migrate } from '../src/data/postgres/migrations.ts';
import { PostgresRepository } from '../src/data/postgres/repository.ts';
import { SqliteRepository } from '../src/data/sqlite.ts';
import { importSqliteToPostgres } from '../src/data/importSqlite.ts';
import { DEFAULT_TENANT_ID } from '../src/shared/tenancy.ts';
import { runWithTenant } from '../src/tenancy/context.ts';
import { POSTGRES_AVAILABLE, REQUIRE_POSTGRES, createTestDatabase, openPool, type TestDb } from './helpers/pgTestDb.ts';

/**
 * Aislamiento multi-tenant sobre PostgreSQL REAL (S2), con un usuario de aplicación
 * sin superusuario ni BYPASSRLS: la RLS tiene que proteger incluso consultas directas.
 */

if (REQUIRE_POSTGRES && !POSTGRES_AVAILABLE) throw new Error('REQUIRE_POSTGRES=1 pero falta BRANDIUM_TEST_DATABASE_URL');
const skip = POSTGRES_AVAILABLE ? false : 'BRANDIUM_TEST_DATABASE_URL no definida';

const BUSINESS_TABLES = [
  'suppliers', 'ingredients', 'recipes', 'recipe_lines', 'purchases', 'purchase_lines',
  'ingredient_price_history', 'inventory_movements', 'finance_entries', 'settings', 'audit_log',
  'tenants', 'memberships', 'invitations',
];

describe('multi-tenant en PostgreSQL real', { skip }, () => {
  let db: TestDb;
  let admin: PgPool;
  let app: PgPool;
  let repo: PostgresRepository;
  const tenantB = randomUUID();
  const now = new Date().toISOString();
  let ingredientA = '';

  const asTenant = <T>(tenantId: string, fn: () => Promise<T>): Promise<T> =>
    runWithTenant({ tenantId, userId: null, role: 'owner' }, fn);

  const ingredient = (name: string) => ({
    id: randomUUID(), name, category: 'Verdura', supplier: '', supplierId: null,
    purchasePrice: '2', purchaseQuantity: '1', purchaseUnit: 'kg' as const, consumptionUnit: 'g' as const,
    wastePct: '0', priceUpdatedAt: now, stockBase: '0', minStockBase: '0', isDemo: false,
    createdAt: now, updatedAt: now,
  });

  before(async () => {
    db = await createTestDatabase();
    admin = await openPool(db.url, 4);
    await migrate(admin);
    // Usuario de aplicación realista: login propio, hereda brandium_app, sin privilegios.
    await admin.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'brandium_app_test') THEN
        CREATE ROLE brandium_app_test LOGIN PASSWORD 'test-only' NOBYPASSRLS INHERIT;
      END IF;
    END $$`);
    await admin.query('GRANT brandium_app TO brandium_app_test');
    const appUrl = db.url.replace(/\/\/[^@]+@/, '//brandium_app_test:test-only@');
    app = await openPool(appUrl, 4);
    repo = new PostgresRepository(app);

    // Empresa B y un ingrediente en cada empresa, a través del repositorio con contexto.
    await asTenant(tenantB, () => repo.createTenant({
      id: tenantB, name: 'Bar Dos', legalName: null, status: 'active', config: {}, createdAt: now, updatedAt: now,
    }));
    const a = ingredient('Tomate A');
    ingredientA = a.id;
    await asTenant(DEFAULT_TENANT_ID, () => repo.createIngredient(a));
    await asTenant(tenantB, () => repo.createIngredient(ingredient('Tomate B')));
  });

  after(async () => {
    await app?.end().catch(() => {});
    await admin?.query('DROP OWNED BY brandium_app_test').catch(() => {});
    await admin?.query('DROP ROLE IF EXISTS brandium_app_test').catch(() => {});
    await admin?.end().catch(() => {});
    await db?.drop();
  });

  test('RLS + FORCE RLS activos en todas las tablas de empresa', async () => {
    const r = await admin.query(
      `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
        WHERE relnamespace = 'public'::regnamespace AND relname = ANY($1::text[])`,
      [BUSINESS_TABLES],
    );
    assert.equal(r.rows.length, BUSINESS_TABLES.length);
    for (const row of r.rows as Array<Record<string, unknown>>) {
      assert.equal(row.relrowsecurity, true, `${row.relname} sin RLS`);
      assert.equal(row.relforcerowsecurity, true, `${row.relname} sin FORCE RLS`);
    }
    const policies = await admin.query(
      `SELECT tablename, cmd FROM pg_policies WHERE schemaname = 'public' AND tablename = ANY($1::text[])`,
      [BUSINESS_TABLES],
    );
    for (const table of BUSINESS_TABLES) {
      const cmds = new Set((policies.rows as Array<Record<string, unknown>>).filter((p) => p.tablename === table).map((p) => p.cmd));
      for (const cmd of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
        assert.ok(cmds.has(cmd), `${table} sin política ${cmd}`);
      }
    }
    const role = await admin.query(
      `SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'brandium_app_test'`,
    );
    assert.equal((role.rows[0] as Record<string, unknown>).rolsuper, false);
    assert.equal((role.rows[0] as Record<string, unknown>).rolbypassrls, false);
  });

  test('dos empresas no se leen entre sí por el repositorio', async () => {
    const listA = await asTenant(DEFAULT_TENANT_ID, () => repo.listIngredients());
    const listB = await asTenant(tenantB, () => repo.listIngredients());
    assert.deepEqual(listA.map((i) => i.name), ['Tomate A']);
    assert.deepEqual(listB.map((i) => i.name), ['Tomate B']);
    // ID manipulado de la otra empresa: no existe.
    assert.equal(await asTenant(tenantB, () => repo.getIngredient(ingredientA)), null);
    assert.equal(await asTenant(tenantB, () => repo.deleteIngredient(ingredientA)), false);
    const still = await asTenant(DEFAULT_TENANT_ID, () => repo.getIngredient(ingredientA));
    assert.equal(still?.name, 'Tomate A');
  });

  test('RLS protege consultas directas con el usuario de aplicación', async () => {
    const client = await app.connect();
    try {
      await client.query('BEGIN');
      // Sin contexto de empresa: no se ve nada y no se puede insertar.
      const none = await client.query('SELECT count(*)::int AS n FROM ingredients');
      assert.equal((none.rows[0] as Record<string, unknown>).n, 0);
      await assert.rejects(
        client.query(
          `INSERT INTO ingredients (id, tenant_id, name, category, purchase_price, purchase_quantity, purchase_unit, consumption_unit, waste_pct, price_updated_at, stock_base, min_stock_base, created_at, updated_at)
           VALUES ($1, $2, 'Intruso', 'X', 1, 1, 'kg', 'g', 0, now(), 0, 0, now(), now())`,
          [randomUUID(), DEFAULT_TENANT_ID],
        ),
        /row-level security/i,
      );
      await client.query('ROLLBACK');

      await client.query('BEGIN');
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantB]);
      const seen = await client.query('SELECT name FROM ingredients');
      assert.deepEqual((seen.rows as Array<Record<string, unknown>>).map((r) => r.name), ['Tomate B']);
      // Ni actualizar ni borrar lo de la otra empresa, aunque se conozca el id.
      const upd = await client.query("UPDATE ingredients SET name = 'Robado' WHERE id = $1 RETURNING id", [ingredientA]);
      assert.equal(upd.rows.length, 0);
      const del = await client.query('DELETE FROM ingredients WHERE id = $1 RETURNING id', [ingredientA]);
      assert.equal(del.rows.length, 0);
      // Ni insertar filas a nombre de la otra empresa.
      await assert.rejects(
        client.query(
          `INSERT INTO ingredients (id, tenant_id, name, category, purchase_price, purchase_quantity, purchase_unit, consumption_unit, waste_pct, price_updated_at, stock_base, min_stock_base, created_at, updated_at)
           VALUES ($1, $2, 'Intruso', 'X', 1, 1, 'kg', 'g', 0, now(), 0, 0, now(), now())`,
          [randomUUID(), DEFAULT_TENANT_ID],
        ),
        /row-level security/i,
      );
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });

  test('FK compuestas: una línea no puede apuntar a datos de otra empresa', async () => {
    // Receta en B que intenta usar el ingrediente de A: la FK (tenant_id, ingredient_id) lo impide
    // incluso saltándose la aplicación (admin = superusuario de la base de pruebas).
    const recipeId = randomUUID();
    await admin.query(
      `INSERT INTO recipes (id, tenant_id, name, category, servings, vat_rate_pct, target_food_cost_pct, created_at, updated_at) VALUES ($1, $2, 'Receta B', 'X', 1, 10, 30, now(), now())`,
      [recipeId, tenantB],
    );
    await assert.rejects(
      admin.query(
        `INSERT INTO recipe_lines (tenant_id, recipe_id, position, ingredient_id, quantity, unit)
         VALUES ($1, $2, 0, $3, 100, 'g')`,
        [tenantB, recipeId, ingredientA],
      ),
      /foreign key/i,
    );
    await admin.query('DELETE FROM recipes WHERE id = $1', [recipeId]);
  });

  test('transacciones concurrentes de dos empresas no mezclan el contexto', async () => {
    const results = await Promise.all([DEFAULT_TENANT_ID, tenantB].map((tenantId) =>
      asTenant(tenantId, async () => {
        const names: string[] = [];
        for (let i = 0; i < 4; i++) {
          const list = await repo.listIngredients();
          names.push(...list.map((x) => x.name));
          await new Promise((r) => setTimeout(r, 5));
        }
        return names;
      })));
    assert.ok(results[0]!.every((n) => n === 'Tomate A'));
    assert.ok(results[1]!.every((n) => n === 'Tomate B'));
  });

  test('importación SQLite → PostgreSQL: conserva relaciones, asigna empresa y no duplica', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'brandium-import-test-'));
    try {
      const sqlitePath = join(dir, 'origen.db');
      const src = new SqliteRepository(sqlitePath);
      const userId = randomUUID();
      await asTenant(DEFAULT_TENANT_ID, async () => {
        await src.createUser({
          id: userId, email: 'importada@bar.es', name: 'Importada', role: 'owner',
          passwordHash: 'fast:x', active: true, emailVerifiedAt: now, createdAt: now, updatedAt: now, lastLoginAt: null,
        });
        const ing = ingredient('Lechuga importada');
        await src.createIngredient(ing);
        await src.createRecipe({
          id: randomUUID(), name: 'Ensalada importada', description: '', category: 'Ensaladas', servings: 1, sellingPriceGross: '9',
          targetFoodCostPct: '30', vatRatePct: '10', isDemo: false, createdAt: now, updatedAt: now,
          lines: [{ ingredientId: ing.id, quantity: '100', unit: 'g' }],
        });
        await src.setSettings({ businessName: 'Bar Importado' }, now);
      });
      src.close();

      const first = await importSqliteToPostgres(sqlitePath, admin);
      assert.ok(first.totalInserted > 0);
      const second = await importSqliteToPostgres(sqlitePath, admin);
      assert.equal(second.totalInserted, 0, 'la segunda importación no duplica nada');
      assert.ok(second.totalSkipped >= first.totalInserted - 1);

      const list = await asTenant(DEFAULT_TENANT_ID, () => repo.listIngredients());
      assert.ok(list.some((i) => i.name === 'Lechuga importada'));
      const recipes = await asTenant(DEFAULT_TENANT_ID, () => repo.listRecipes());
      const salad = recipes.find((r) => r.name === 'Ensalada importada');
      assert.ok(salad);
      assert.equal(salad.lines.length, 1, 'la relación receta→ingrediente se conserva');
      const members = await repo.listMembers(DEFAULT_TENANT_ID);
      assert.ok(members.some((m) => m.email === 'importada@bar.es' && m.role === 'owner'));
      // Y nada de esto aparece en la empresa B.
      const listB = await asTenant(tenantB, () => repo.listIngredients());
      assert.ok(!listB.some((i) => i.name === 'Lechuga importada'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
