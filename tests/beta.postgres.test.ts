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
 * Beta privada (S8) sobre PostgreSQL REAL: migración 0007, RLS + FORCE en
 * beta_feedback y aislamiento total entre empresas (ni ver ni tocar el
 * feedback privado de otro establecimiento).
 */

if (REQUIRE_POSTGRES && !POSTGRES_AVAILABLE) throw new Error('REQUIRE_POSTGRES=1 pero falta BRANDIUM_TEST_DATABASE_URL');
const skip = POSTGRES_AVAILABLE ? false : 'BRANDIUM_TEST_DATABASE_URL no definida';

describe('beta S8 en PostgreSQL real', { skip }, () => {
  let db: TestDb;
  let admin: PgPool;
  let app: PgPool;
  let repo: PostgresRepository;
  const tenantB = randomUUID();
  const userA = randomUUID();
  const now = '2026-12-15T12:00:00.000Z';
  const feedbackId = randomUUID();

  const asTenant = <T>(tenantId: string, fn: () => Promise<T>): Promise<T> =>
    runWithTenant({ tenantId, userId: null, role: 'owner' }, fn);

  before(async () => {
    db = await createTestDatabase();
    admin = await openPool(db.url, 4);
    const applied = await migrate(admin);
    assert.ok(applied.includes(7), 'la migración 0007 de beta se aplica');
    await admin.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'brandium_app_beta_test') THEN
        CREATE ROLE brandium_app_beta_test LOGIN PASSWORD 'test-only' NOBYPASSRLS INHERIT;
      END IF;
    END $$`);
    await admin.query('GRANT brandium_app TO brandium_app_beta_test');
    const appUrl = db.url.replace(/\/\/[^@]+@/, '//brandium_app_beta_test:test-only@');
    app = await openPool(appUrl, 4);
    repo = new PostgresRepository(app);
    await asTenant(tenantB, () => repo.createTenant({
      id: tenantB, name: 'Bar Dos', legalName: null, status: 'active', config: {},
      createdAt: now, updatedAt: now,
    }));
    await asTenant(DEFAULT_TENANT_ID, () => repo.createUser({
      id: userA, email: 'a@bar.es', name: 'a@bar.es', role: 'owner', passwordHash: 'x', active: true,
      emailVerifiedAt: now, createdAt: now, updatedAt: now, lastLoginAt: null,
    }, { skipMembership: true }));
    await asTenant(DEFAULT_TENANT_ID, () => repo.createFeedback({
      id: feedbackId, tenantId: DEFAULT_TENANT_ID, authorUserId: userA,
      kind: 'technical_error', severity: 'critical', module: 'kitchen', status: 'open',
      title: 'Falla al guardar la receta', details: '', satisfaction: null,
      resolution: null, createdAt: now, updatedAt: now, resolvedAt: null,
    }));
  });

  after(async () => {
    await app?.end().catch(() => {});
    await admin?.query('DROP OWNED BY brandium_app_beta_test').catch(() => {});
    await admin?.query('DROP ROLE IF EXISTS brandium_app_beta_test').catch(() => {});
    await admin?.end().catch(() => {});
    await db?.drop();
  });

  test('RLS + FORCE RLS activos en beta_feedback', async () => {
    const r = await admin.query(
      `SELECT relrowsecurity, relforcerowsecurity FROM pg_class
        WHERE relnamespace = 'public'::regnamespace AND relname = 'beta_feedback'`);
    assert.equal(r.rows.length, 1);
    assert.equal(r.rows[0]!.relrowsecurity, true);
    assert.equal(r.rows[0]!.relforcerowsecurity, true);
  });

  test('la empresa A ve y gestiona su feedback', async () => {
    await asTenant(DEFAULT_TENANT_ID, async () => {
      const list = await repo.listFeedback();
      assert.equal(list.length, 1);
      assert.equal(list[0]!.severity, 'critical');
      const current = await repo.getFeedback(feedbackId);
      assert.ok(current);
      assert.equal(await repo.updateFeedback({
        ...current, status: 'resolved', resolution: 'Corregido', resolvedAt: now, updatedAt: now,
      }), true);
      assert.equal((await repo.getFeedback(feedbackId))!.status, 'resolved');
    });
  });

  test('la empresa B no ve ni toca el feedback de A, ni sin contexto', async () => {
    await asTenant(tenantB, async () => {
      assert.equal((await repo.listFeedback()).length, 0);
      assert.equal(await repo.getFeedback(feedbackId), null);
      const foreign = {
        id: feedbackId, tenantId: tenantB, authorUserId: userA,
        kind: 'problem' as const, severity: 'low' as const, module: 'other' as const,
        status: 'closed' as const, title: 'x', details: '', satisfaction: null,
        resolution: null, createdAt: now, updatedAt: now, resolvedAt: now,
      };
      assert.equal(await repo.updateFeedback(foreign), false);
    });
    // SQL directo como usuario de aplicación sin contexto de empresa: nada.
    const direct = await app.query('SELECT count(*)::int AS n FROM beta_feedback');
    assert.equal(direct.rows[0]!.n, 0);
  });
});
