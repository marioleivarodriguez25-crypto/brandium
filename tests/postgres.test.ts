import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PgPool } from '../src/data/postgres/types.ts';
import { MIGRATIONS_DIR, MigrationError, loadMigrations, migrate, migrationStatus } from '../src/data/postgres/migrations.ts';
import { PostgresRepository } from '../src/data/postgres/repository.ts';
import { ConfigError, postgresConfigFromEnv, redactConnection } from '../src/data/postgres/config.ts';
import { resolveDriver } from '../src/data/factory.ts';
import { POSTGRES_AVAILABLE, REQUIRE_POSTGRES, createTestDatabase, openPool, type TestDb } from './helpers/pgTestDb.ts';
import * as f from './contract/fixtures.ts';

if (REQUIRE_POSTGRES && !POSTGRES_AVAILABLE) throw new Error('REQUIRE_POSTGRES=1 pero falta BRANDIUM_TEST_DATABASE_URL');
const skip = POSTGRES_AVAILABLE ? false : 'BRANDIUM_TEST_DATABASE_URL no definida';

describe('configuración de PostgreSQL (sin servidor)', () => {
  test('lee variables, aplica valores por defecto y valida', () => {
    const c = postgresConfigFromEnv({ DATABASE_URL: 'postgresql://app:secreto@db.example.com:5432/brandium' });
    assert.equal(c.poolMax, 10); assert.equal(c.statementTimeoutMs, 30_000); assert.equal(c.ssl, false);
    assert.equal(redactConnection(c), 'postgresql://app:***@db.example.com:5432/brandium');
    assert.equal(postgresConfigFromEnv({ DATABASE_URL: 'postgres://u@h/d', BRANDIUM_PG_POOL_MAX: '3', BRANDIUM_PG_SSL: 'verify-full' }).poolMax, 3);
    assert.throws(() => postgresConfigFromEnv({}), ConfigError);
    assert.throws(() => postgresConfigFromEnv({ DATABASE_URL: 'mysql://x' }), ConfigError);
    assert.throws(() => postgresConfigFromEnv({ DATABASE_URL: 'postgres://u@h/d', BRANDIUM_PG_POOL_MAX: '0' }), ConfigError);
    assert.throws(() => postgresConfigFromEnv({ DATABASE_URL: 'postgres://u@h/d', BRANDIUM_PG_SSL: 'raro' }), ConfigError);
  });
  test('la contraseña nunca aparece al describir la conexión', () => {
    assert.ok(!redactConnection(postgresConfigFromEnv({ PGHOST: 'h', PGUSER: 'u', PGPASSWORD: 'topsecret', PGDATABASE: 'd' })).includes('topsecret'));
  });
  test('selección explícita del almacenamiento', () => {
    assert.equal(resolveDriver({}), 'sqlite');
    assert.equal(resolveDriver({ BRANDIUM_DB: 'POSTGRES' }), 'postgres');
    assert.throws(() => resolveDriver({ NODE_ENV: 'production' }), ConfigError);
    assert.equal(resolveDriver({ NODE_ENV: 'production', BRANDIUM_DB: 'postgres' }), 'postgres');
    assert.throws(() => resolveDriver({ BRANDIUM_DB: 'mongo' }), ConfigError);
  });
  test('las migraciones del repositorio son consecutivas y tienen suma de control', () => {
    const m = loadMigrations();
    assert.ok(m.length >= 1);
    m.forEach((x, i) => { assert.equal(x.version, i + 1); assert.match(x.checksum, /^[0-9a-f]{64}$/); });
  });
});

describe('migraciones sobre PostgreSQL real', { skip }, () => {
  const dbs: TestDb[] = [];
  const pools: PgPool[] = [];
  const fresh = async (): Promise<{ db: TestDb; pool: PgPool }> => {
    const db = await createTestDatabase(); dbs.push(db);
    const pool = await openPool(db.url); pools.push(pool);
    return { db, pool };
  };
  after(async () => { for (const p of pools) await p.end().catch(() => {}); for (const d of dbs) await d.drop(); });

  test('desde una base vacía crea el esquema y registra la versión', async () => {
    const { pool } = await fresh();
    const before = await migrationStatus(pool);
    assert.equal(before.current, 0); assert.equal(before.pending.length, before.latest);
    const done = await migrate(pool);
    assert.deepEqual(done, loadMigrations().map((m) => m.version));
    const st = await migrationStatus(pool);
    assert.equal(st.current, st.latest); assert.deepEqual(st.pending, []);
    assert.equal(st.applied[0]!.name, 'initial'); assert.match(st.applied[0]!.appliedAt, /^\d{4}-\d\d-\d\dT.*Z$/);
    const tables = (await pool.query("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY 1")).rows.map((r) => r.table_name);
    for (const t of ['suppliers', 'ingredients', 'recipes', 'recipe_lines', 'purchases', 'purchase_lines', 'ingredient_price_history', 'inventory_movements', 'finance_entries', 'users', 'sessions', 'settings', 'audit_log', 'schema_migrations']) {
      assert.ok(tables.includes(t), `falta la tabla ${t}`);
    }
  });

  test('es idempotente: volver a ejecutar no aplica nada ni duplica', async () => {
    const { pool } = await fresh();
    await migrate(pool);
    assert.deepEqual(await migrate(pool), []);
    assert.equal(Number((await pool.query('SELECT count(*)::int AS n FROM schema_migrations')).rows[0]!.n), loadMigrations().length);
  });

  test('dos procesos migrando a la vez no se pisan (candado asesor)', async () => {
    const { pool } = await fresh();
    const results = await Promise.all([migrate(pool), migrate(pool), migrate(pool)]);
    assert.equal(results.flat().length, loadMigrations().length, 'cada migración se aplica una sola vez');
    assert.equal((await migrationStatus(pool)).current, loadMigrations().length);
  });

  test('una migración que falla se deshace entera y no se registra; las anteriores se conservan', async () => {
    const { pool } = await fresh();
    const dir = mkdtempSync(join(tmpdir(), 'brandium-mig-'));
    try {
      cpSync(MIGRATIONS_DIR, dir, { recursive: true });
      const n = loadMigrations().length + 1;
      writeFileSync(join(dir, `${String(n).padStart(4, '0')}_rota.sql`), 'CREATE TABLE prueba_rota (id int);\nINSERT INTO tabla_que_no_existe VALUES (1);\n');
      await assert.rejects(migrate(pool, { dir }), (e: unknown) => e instanceof MigrationError && e.version === n && /rota/.test(e.message));
      assert.equal((await pool.query("SELECT to_regclass('public.prueba_rota') AS t")).rows[0]!.t, null, 'la tabla creada antes del fallo no debe existir');
      assert.equal((await migrationStatus(pool, MIGRATIONS_DIR)).current, loadMigrations().length);
      // la conexión queda utilizable y el candado liberado
      assert.deepEqual(await migrate(pool), []);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('detecta una migración aplicada que se modificó después', async () => {
    const { pool } = await fresh();
    await migrate(pool);
    const dir = mkdtempSync(join(tmpdir(), 'brandium-mig-'));
    try {
      cpSync(MIGRATIONS_DIR, dir, { recursive: true });
      const file = join(dir, '0001_initial.sql');
      writeFileSync(file, readFileSync(file, 'utf8') + '\n-- editada\n');
      await assert.rejects(migrate(pool, { dir }), /se modificó después de aplicarse/);
      await assert.rejects(migrationStatus(pool, dir), MigrationError);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('detecta una base más nueva que el código y huecos en el historial', async () => {
    const { pool } = await fresh();
    await migrate(pool);
    const next = loadMigrations().length + 1;
    await pool.query("INSERT INTO schema_migrations (version, name, checksum, execution_ms) VALUES ($1::int, 'futura', 'x', 1)", [next]);
    await assert.rejects(migrate(pool), /no conoce/);
    await pool.query('DELETE FROM schema_migrations WHERE version = $1::int', [next]);
    await pool.query("INSERT INTO schema_migrations (version, name, checksum, execution_ms) VALUES ($1::int, 'salto', 'x', 1)", [next + 1]);
    await assert.rejects(migrationStatus(pool), /huecos/);
  });

  test('rechaza ficheros de migración mal nombrados o con huecos', () => {
    const dir = mkdtempSync(join(tmpdir(), 'brandium-mig-'));
    try {
      writeFileSync(join(dir, '0002_salto.sql'), 'SELECT 1;');
      assert.throws(() => loadMigrations(dir), MigrationError);
      rmSync(join(dir, '0002_salto.sql')); writeFileSync(join(dir, 'raro.sql'), 'SELECT 1;');
      assert.throws(() => loadMigrations(dir), MigrationError);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('PostgreSQL: garantías propias del esquema', { skip }, () => {
  let db: TestDb; let pool: PgPool; let repo: PostgresRepository;
  before(async () => {
    db = await createTestDatabase(); pool = await openPool(db.url);
    await migrate(pool); repo = new PostgresRepository(pool);
  });
  after(async () => { await pool.end(); await db.drop(); });
  const rej = (p: Promise<unknown>, re: RegExp) => assert.rejects(p, (e: Error) => re.test(e.message));

  test('restricciones CHECK: importes negativos, merma, unidades, IVA y estados no válidos', async () => {
    await rej(repo.createIngredient(f.ingredient({ purchasePrice: '-1' })), /CHECK/);
    await rej(repo.createIngredient(f.ingredient({ purchaseQuantity: '0' })), /CHECK/);
    await rej(repo.createIngredient(f.ingredient({ wastePct: '100' })), /CHECK/);
    await rej(repo.createIngredient(f.ingredient({ purchaseUnit: 'lb' as never })), /CHECK/);
    await rej(repo.createIngredient(f.ingredient({ name: '' })), /CHECK/);
    await rej(repo.createRecipe(f.recipe([], { servings: 0 })), /CHECK/);
    await rej(repo.createRecipe(f.recipe([], { vatRatePct: '15' })), /CHECK/);
    await rej(repo.createFinanceEntry(f.finance({ net: '0' })), /CHECK/);
    await rej(repo.createFinanceEntry(f.finance({ vatPct: '7' })), /CHECK/);
    await rej(repo.createUser(f.user({ role: 'dios' as never })), /CHECK/);
  });

  test('tipos: un identificador que no es UUID se trata como inexistente y no rompe la consulta', async () => {
    assert.equal(await repo.getIngredient('no-es-uuid'), null);
    assert.equal(await repo.deleteIngredient("1' OR '1'='1"), false);
    assert.deepEqual(await repo.listPriceHistory('x'), []);
    await rej(repo.createIngredient(f.ingredient({ id: 'no-es-uuid' })), /Valor no válido/);
    await repo.createSupplier(f.supplier());
  });

  test('precisión: NUMERIC sin escala conserva 12 decimales; NUMERIC(14,4) los habría redondeado', async () => {
    const i = f.ingredient({ purchasePrice: '1.234567890123', purchaseQuantity: '3', stockBase: '0.000000000001' });
    await repo.createIngredient(i);
    const g = (await repo.getIngredient(i.id))!;
    assert.equal(g.purchasePrice, '1.234567890123'); assert.equal(g.stockBase, '0.000000000001');
    const rounded = (await pool.query("SELECT ('1.234567890123'::numeric(14,4))::text AS v")).rows[0]!.v;
    assert.equal(rounded, '1.2346', 'demostración: el esquema antiguo de db/schema.postgres.sql perdía precisión');
  });

  test('el libro de movimientos y la auditoría son inmutables (UPDATE y DELETE rechazados por la base)', async () => {
    const i = f.ingredient(); await repo.createIngredient(i);
    const m = f.movement(i.id); await repo.addMovement(m);
    await rej(pool.query('UPDATE inventory_movements SET quantity_base = 5 WHERE id = $1::uuid', [m.id]), /inmutable|no se puede|solo se añaden/i);
    await rej(pool.query('DELETE FROM inventory_movements WHERE id = $1::uuid', [m.id]), /inmutable|no se puede|solo se añaden/i);
    await repo.addAudit({ at: '2026-03-01T00:00:00.000Z', userId: null, userName: 'x', action: 'a', entity: null, entityId: null, detail: 'd' });
    await rej(pool.query('UPDATE audit_log SET detail = $1', ['otro']), /inmutable|no se puede|solo se añaden/i);
    await rej(pool.query('DELETE FROM audit_log'), /inmutable|no se puede|solo se añaden/i);
  });

  test('transacciones: un fallo a mitad no deja filas parciales y libera la conexión al pool', async () => {
    const s = f.supplier(); const bad = f.recipe([{ ingredientId: f.uuid(), quantity: '1', unit: 'g' }]);
    await assert.rejects(repo.transaction(async () => { await repo.createSupplier(s); await repo.createRecipe(bad); }), /FOREIGN KEY/);
    assert.equal(await repo.getSupplier(s.id), null);
    const idle = (await pool.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction'")).rows[0]!.n;
    assert.equal(Number(idle), 0, 'ninguna conexión queda con una transacción abierta');
  });

  test('un identificador inválido dentro de una transacción la aborta sin dejar el pool inutilizable', async () => {
    for (let k = 0; k < 6; k++) await assert.rejects(repo.transaction(async () => { await repo.createIngredient(f.ingredient({ id: 'x' })); }));
    assert.equal((await repo.listSuppliers()).length >= 0, true);
  });

  test('índices para las consultas frecuentes existen', async () => {
    const idx = (await pool.query("SELECT indexname FROM pg_indexes WHERE schemaname = 'public'")).rows.map((r) => r.indexname);
    for (const n of ['idx_purchases_supplier', 'idx_ingredients_supplier', 'idx_movements_key', 'idx_users_email']) assert.ok(idx.includes(n), n);
  });
});

describe('factoría de almacenamiento sobre PostgreSQL real', { skip }, () => {
  test('arranca solo con el esquema al día, describe sin credenciales y cierra el pool', async () => {
    const { openDataLayer } = await import('../src/data/factory.ts');
    const db = await createTestDatabase();
    try {
      const env = { BRANDIUM_DB: 'postgres', DATABASE_URL: db.url.replace('postgres@', 'postgres:topsecret@') };
      const make = async (cfg: { connectionString?: string | null }) => openPool(db.url);
      await assert.rejects(openDataLayer(env, { sqlitePath: ':memory:' }, { createPool: make }), /npm run db:migrate/);
      const pool = await openPool(db.url); await migrate(pool); await pool.end();
      const layer = await openDataLayer(env, { sqlitePath: ':memory:' }, { createPool: make });
      assert.equal(layer.driver, 'postgres');
      assert.ok(!layer.describe.includes('topsecret'), layer.describe);
      assert.equal(layer.backup.status().downloadAvailable, false);
      assert.equal(layer.backup.status().schemaVersion, loadMigrations().length);
      assert.equal((await layer.backup.stageRestore(Buffer.alloc(8))).ok, false);
      await layer.repo.createSupplier(f.supplier());
      await layer.close();
    } finally { await db.drop(); }
  });
  test('sqlite en memoria sigue funcionando por la misma factoría', async () => {
    const { openDataLayer } = await import('../src/data/factory.ts');
    const layer = await openDataLayer({ BRANDIUM_DB: 'sqlite', DB_PATH: ':memory:' }, { sqlitePath: ':memory:' });
    assert.equal(layer.driver, 'sqlite'); assert.equal(layer.backup.status().downloadAvailable, true);
    await layer.close();
  });
});
