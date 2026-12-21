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
 * Fianzas sobre PostgreSQL REAL: migraciones 0011 y 0015 (proveedor),
 * RLS + FORCE en deposits, importes NUMERIC exactos, coherencia de cierre,
 * FK compuesta al proveedor (otra empresa imposible) y aislamiento.
 */

if (REQUIRE_POSTGRES && !POSTGRES_AVAILABLE) throw new Error('REQUIRE_POSTGRES=1 pero falta BRANDIUM_TEST_DATABASE_URL');
const skip = POSTGRES_AVAILABLE ? false : 'BRANDIUM_TEST_DATABASE_URL no definida';

describe('fianzas en PostgreSQL real', { skip }, () => {
  let db: TestDb;
  let admin: PgPool;
  let app: PgPool;
  let repo: PostgresRepository;
  const tenantB = randomUUID();
  const now = '2026-12-21T08:00:00.000Z';
  const depositId = randomUUID();

  const asTenant = <T>(tenantId: string, fn: () => Promise<T>): Promise<T> =>
    runWithTenant({ tenantId, userId: null, role: 'owner' }, fn);

  before(async () => {
    db = await createTestDatabase();
    admin = await openPool(db.url, 4);
    const applied = await migrate(admin);
    assert.ok(applied.includes(11), 'la migración 0011 de fianzas se aplica');
    assert.ok(applied.includes(15), 'la migración 0015 de fianzas-proveedor se aplica');
    await admin.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'brandium_app_deposits_test') THEN
        CREATE ROLE brandium_app_deposits_test LOGIN PASSWORD 'test-only' NOBYPASSRLS INHERIT;
      END IF;
    END $$`);
    await admin.query('GRANT brandium_app TO brandium_app_deposits_test');
    const appUrl = db.url.replace(/\/\/[^@]+@/, '//brandium_app_deposits_test:test-only@');
    app = await openPool(appUrl, 4);
    repo = new PostgresRepository(app);
    await asTenant(tenantB, () => repo.createTenant({
      id: tenantB, name: 'Bar Dos', legalName: null, status: 'active', config: {},
      createdAt: now, updatedAt: now,
    }));
    await asTenant(DEFAULT_TENANT_ID, () => repo.createDeposit({
      id: depositId, tenantId: DEFAULT_TENANT_ID, concept: 'rent', counterparty: 'Arrendador',
      amount: '1800.10', deliveredAt: '2026-01-15', dueAt: '2027-01-15', status: 'active',
      returnedAmount: '0', retainedAmount: '0', returnedAt: null, notes: '',
      events: [{ at: now, type: 'created', amount: '1800.10', returnedAmount: null, retainedAmount: null, status: 'active', note: 'Fianza registrada' }],
      createdBy: null, createdAt: now, updatedAt: now,
    }));
  });

  after(async () => {
    await app?.end().catch(() => {});
    await admin?.query('DROP OWNED BY brandium_app_deposits_test').catch(() => {});
    await admin?.query('DROP ROLE IF EXISTS brandium_app_deposits_test').catch(() => {});
    await admin?.end().catch(() => {});
    await db?.drop();
  });

  test('RLS + FORCE RLS activos en deposits', async () => {
    const r = await admin.query(
      `SELECT relrowsecurity, relforcerowsecurity FROM pg_class
        WHERE relnamespace = 'public'::regnamespace AND relname = 'deposits'`);
    assert.equal(r.rows.length, 1);
    assert.equal(r.rows[0]!.relrowsecurity, true);
    assert.equal(r.rows[0]!.relforcerowsecurity, true);
  });

  test('importe exacto y cierre parcial con ajuste; B no ve ni toca nada', async () => {
    await asTenant(DEFAULT_TENANT_ID, async () => {
      const d = await repo.getDeposit(depositId);
      assert.equal(d?.amount, '1800.10');
      assert.equal(d?.dueAt, '2027-01-15');
      assert.equal(d?.events.length, 1);
      assert.ok(await repo.updateDeposit({
        ...d!, status: 'partially_returned', returnedAmount: '1500.05',
        retainedAmount: '300.05', returnedAt: '2026-12-20', updatedAt: now,
      }));
      const closed = await repo.getDeposit(depositId);
      assert.equal(closed?.returnedAmount, '1500.05');
      assert.equal(closed?.retainedAmount, '300.05');
    });
    await asTenant(tenantB, async () => {
      assert.equal((await repo.listDeposits()).length, 0);
      assert.equal(await repo.getDeposit(depositId), null);
      assert.equal(await repo.deleteDeposit(depositId), false);
    });
    const direct = await app.query('SELECT count(*)::int AS n FROM deposits');
    assert.equal(direct.rows[0]!.n, 0);
  });

  test('vínculo a proveedor: FK compuesta, otra empresa imposible y borrado RESTRICT', async () => {
    const supplierA = randomUUID();
    const supplierB = randomUUID();
    const linkedId = randomUUID();
    const supplier = (id: string, name: string) => ({
      id, name, taxId: null, contactName: null, phone: null, email: null,
      address: null, notes: '', active: true, createdAt: now, updatedAt: now,
    });
    await asTenant(DEFAULT_TENANT_ID, () => repo.createSupplier(supplier(supplierA, 'Pescados del Mar')));
    await asTenant(tenantB, () => repo.createSupplier(supplier(supplierB, 'Proveedor de B')));
    const linked = {
      id: linkedId, tenantId: DEFAULT_TENANT_ID, concept: 'supplier' as const,
      supplierId: supplierA, counterparty: '', amount: '600.25',
      deliveredAt: '2026-06-01', dueAt: null, status: 'active' as const,
      returnedAmount: '0', retainedAmount: '0', returnedAt: null, notes: '',
      events: [], createdBy: null, createdAt: now, updatedAt: now,
    };
    await asTenant(DEFAULT_TENANT_ID, async () => {
      await repo.createDeposit(linked);
      assert.equal((await repo.getDeposit(linkedId))?.supplierId, supplierA);
      assert.deepEqual(await repo.supplierDependencies(supplierA),
        { ingredients: 0, purchases: 0, deposits: 1 });
      // Proveedor de otra empresa: la FK compuesta lo rechaza en la BD.
      await assert.rejects(
        () => repo.createDeposit({ ...linked, id: randomUUID(), supplierId: supplierB }),
        /foreign key|violates/i);
      // Borrar el proveedor vinculado: RESTRICT, la fianza no se pierde.
      await assert.rejects(() => repo.deleteSupplier(supplierA), /foreign key|violates/i);
      assert.equal((await repo.getDeposit(linkedId))?.supplierId, supplierA);
      // Desvincular a texto libre sí permite borrarlo.
      const d = await repo.getDeposit(linkedId);
      assert.ok(await repo.updateDeposit({ ...d!, supplierId: null, counterparty: 'Pescados del Mar' }));
      assert.equal(await repo.deleteSupplier(supplierA), true);
      assert.equal((await repo.getDeposit(linkedId))?.counterparty, 'Pescados del Mar');
    });
    await asTenant(tenantB, async () => {
      assert.equal(await repo.getDeposit(linkedId), null, 'B no ve la fianza vinculada de A');
    });
  });

  test('la BD rechaza un cierre incoherente (devuelto + retenido ≠ entregado)', async () => {
    await asTenant(DEFAULT_TENANT_ID, async () => {
      const d = await repo.getDeposit(depositId);
      await assert.rejects(() => repo.updateDeposit({
        ...d!, status: 'partially_returned', returnedAmount: '1000',
        retainedAmount: '100', returnedAt: '2026-12-20', updatedAt: now,
      }));
    });
  });
});
