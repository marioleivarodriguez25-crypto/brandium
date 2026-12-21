import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { PgPool } from '../src/data/postgres/types.ts';
import { migrate } from '../src/data/postgres/migrations.ts';
import { PostgresRepository } from '../src/data/postgres/repository.ts';
import { DEFAULT_TENANT_ID } from '../src/shared/tenancy.ts';
import { runWithTenant } from '../src/tenancy/context.ts';
import { POSTGRES_AVAILABLE, REQUIRE_POSTGRES, createTestDatabase, openPool, type TestDb } from './helpers/pgTestDb.ts';

/**
 * Multilocal sobre PostgreSQL REAL: migración 0012, RLS + FORCE en
 * locations, principal automático, FK compuesta (tenant_id, location_id)
 * que rechaza el local de otra empresa y aislamiento entre empresas.
 */

if (REQUIRE_POSTGRES && !POSTGRES_AVAILABLE) throw new Error('REQUIRE_POSTGRES=1 pero falta BRANDIUM_TEST_DATABASE_URL');
const skip = POSTGRES_AVAILABLE ? false : 'BRANDIUM_TEST_DATABASE_URL no definida';

describe('multilocal en PostgreSQL real', { skip }, () => {
  let db: TestDb;
  let admin: PgPool;
  let app: PgPool;
  let repo: PostgresRepository;
  const tenantB = randomUUID();
  const now = '2026-12-21T08:00:00.000Z';
  let playaId = '';
  let playaBId = '';

  const asTenant = <T>(tenantId: string, fn: () => Promise<T>): Promise<T> =>
    runWithTenant({ tenantId, userId: null, role: 'owner' }, fn);

  before(async () => {
    db = await createTestDatabase();
    admin = await openPool(db.url, 4);
    const applied = await migrate(admin);
    assert.ok(applied.includes(12), 'la migración 0012 de multilocal se aplica');
    await admin.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'brandium_app_multilocal_test') THEN
        CREATE ROLE brandium_app_multilocal_test LOGIN PASSWORD 'test-only' NOBYPASSRLS INHERIT;
      END IF;
    END $$`);
    await admin.query('GRANT brandium_app TO brandium_app_multilocal_test');
    const appUrl = db.url.replace(/\/\/[^@]+@/, '//brandium_app_multilocal_test:test-only@');
    app = await openPool(appUrl, 4);
    repo = new PostgresRepository(app);
    await asTenant(tenantB, () => repo.createTenant({
      id: tenantB, name: 'Bar Dos', legalName: null, status: 'active', config: {},
      createdAt: now, updatedAt: now,
    }));
  });

  after(async () => {
    await app?.end().catch(() => {});
    await admin?.query('DROP OWNED BY brandium_app_multilocal_test').catch(() => {});
    await admin?.query('DROP ROLE IF EXISTS brandium_app_multilocal_test').catch(() => {});
    await admin?.end().catch(() => {});
    await db?.drop();
  });

  test('RLS + FORCE RLS activos en locations y location_id NOT NULL en operativas', async () => {
    const r = await admin.query(
      `SELECT relrowsecurity, relforcerowsecurity FROM pg_class
        WHERE relnamespace = 'public'::regnamespace AND relname = 'locations'`);
    assert.equal(r.rows.length, 1);
    assert.equal(r.rows[0]!.relrowsecurity, true);
    assert.equal(r.rows[0]!.relforcerowsecurity, true);
    const cols = await admin.query(
      `SELECT table_name, is_nullable FROM information_schema.columns
        WHERE table_schema = 'public' AND column_name = 'location_id' ORDER BY table_name`);
    assert.deepEqual(cols.rows.map((x) => [x.table_name, x.is_nullable]), [
      ['deposits', 'NO'], ['finance_entries', 'NO'], ['ingredient_location_stock', 'NO'],
      ['inventory_movements', 'NO'], ['purchases', 'NO'], ['sales_records', 'NO'],
    ]);
  });

  test('principal automático para la empresa semilla y para la creada; único principal', async () => {
    await asTenant(DEFAULT_TENANT_ID, async () => {
      const list = await repo.listLocations();
      assert.equal(list.length, 1);
      assert.equal(list[0]!.isPrimary, true);
      playaId = randomUUID();
      await repo.createLocation({
        id: playaId, tenantId: DEFAULT_TENANT_ID, name: 'Playa', address: null,
        isPrimary: false, active: true, createdAt: now, updatedAt: now,
      });
      // La BD rechaza un segundo principal en la misma empresa.
      await assert.rejects(() => repo.createLocation({
        id: randomUUID(), tenantId: DEFAULT_TENANT_ID, name: 'Otro principal', address: null,
        isPrimary: true, active: true, createdAt: now, updatedAt: now,
      }));
    });
    await asTenant(tenantB, async () => {
      const list = await repo.listLocations();
      assert.equal(list.length, 1);
      assert.equal(list[0]!.name, 'Bar Dos');
      assert.equal(list[0]!.isPrimary, true);
      playaBId = randomUUID();
      await repo.createLocation({
        id: playaBId, tenantId: tenantB, name: 'Playa B', address: null,
        isPrimary: false, active: true, createdAt: now, updatedAt: now,
      });
    });
  });

  test('registro sin local cae en el principal; FK compuesta rechaza local de otra empresa', async () => {
    await asTenant(DEFAULT_TENANT_ID, async () => {
      const primary = (await repo.listLocations()).find((l) => l.isPrimary)!;
      const entry = {
        id: randomUUID(), kind: 'income' as const, date: '2026-12-02', category: 'Ventas en sala',
        description: '', net: '100', vatPct: '10', paymentMethod: null, notes: '',
        createdAt: now, updatedAt: now,
      };
      await repo.createFinanceEntry(entry);
      assert.equal((await repo.getFinanceEntry(entry.id))?.locationId, primary.id);
      await repo.createFinanceEntry({ ...entry, id: randomUUID(), locationId: playaId });
      await assert.rejects(() => repo.createFinanceEntry({ ...entry, id: randomUUID(), locationId: playaBId }));
    });
  });

  test('aislamiento: B no ve ni toca locales de A; sin contexto no se ve nada', async () => {
    await asTenant(tenantB, async () => {
      const list = await repo.listLocations();
      assert.ok(!list.some((l) => l.id === playaId));
      assert.equal(await repo.getLocation(playaId), null);
      const loc = list[0]!;
      assert.equal(await repo.updateLocation({ ...loc, id: playaId, name: 'Robado' }), false);
    });
    const direct = await app.query('SELECT count(*)::int AS n FROM locations');
    assert.equal(direct.rows[0]!.n, 0);
  });
});
