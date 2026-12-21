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
 * Informes programados sobre PostgreSQL REAL: migración 0010, RLS + FORCE en
 * report_schedules/report_runs, aislamiento entre empresas y la función
 * estrecha de vencimientos (solo ids) para el temporizador.
 */

if (REQUIRE_POSTGRES && !POSTGRES_AVAILABLE) throw new Error('REQUIRE_POSTGRES=1 pero falta BRANDIUM_TEST_DATABASE_URL');
const skip = POSTGRES_AVAILABLE ? false : 'BRANDIUM_TEST_DATABASE_URL no definida';

describe('informes programados en PostgreSQL real', { skip }, () => {
  let db: TestDb;
  let admin: PgPool;
  let app: PgPool;
  let repo: PostgresRepository;
  const tenantB = randomUUID();
  const now = '2026-12-21T08:00:00.000Z';
  const scheduleId = randomUUID();
  const runId = randomUUID();

  const asTenant = <T>(tenantId: string, fn: () => Promise<T>): Promise<T> =>
    runWithTenant({ tenantId, userId: null, role: 'owner' }, fn);

  before(async () => {
    db = await createTestDatabase();
    admin = await openPool(db.url, 4);
    const applied = await migrate(admin);
    assert.ok(applied.includes(10), 'la migración 0010 de informes programados se aplica');
    await admin.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'brandium_app_reports_test') THEN
        CREATE ROLE brandium_app_reports_test LOGIN PASSWORD 'test-only' NOBYPASSRLS INHERIT;
      END IF;
    END $$`);
    await admin.query('GRANT brandium_app TO brandium_app_reports_test');
    const appUrl = db.url.replace(/\/\/[^@]+@/, '//brandium_app_reports_test:test-only@');
    app = await openPool(appUrl, 4);
    repo = new PostgresRepository(app);
    await asTenant(tenantB, () => repo.createTenant({
      id: tenantB, name: 'Bar Dos', legalName: null, status: 'active', config: {},
      createdAt: now, updatedAt: now,
    }));
    await asTenant(DEFAULT_TENANT_ID, async () => {
      await repo.createSchedule({
        id: scheduleId, tenantId: DEFAULT_TENANT_ID, reportId: 'result', format: 'pdf',
        frequency: 'monthly', dayOfWeek: null, dayOfMonth: 1, timeOfDay: '08:00',
        timezone: 'Europe/Madrid', recipients: ['gestoria@ejemplo.es'], active: true,
        lastRunAt: null, nextRunAt: '2026-12-01T07:00:00.000Z', createdBy: null,
        createdAt: now, updatedAt: now,
      });
      await repo.createRun({
        id: runId, tenantId: DEFAULT_TENANT_ID, scheduleId, reportId: 'result', format: 'pdf',
        status: 'email_unavailable', deliveryStatus: 'unavailable',
        recipients: ['gestoria@ejemplo.es'], scheduledFor: '2026-12-01T07:00:00.000Z',
        generatedAt: now, report: null, errorMessage: 'Sin proveedor', createdAt: now,
      });
    });
  });

  after(async () => {
    await app?.end().catch(() => {});
    await admin?.query('DROP OWNED BY brandium_app_reports_test').catch(() => {});
    await admin?.query('DROP ROLE IF EXISTS brandium_app_reports_test').catch(() => {});
    await admin?.end().catch(() => {});
    await db?.drop();
  });

  test('RLS + FORCE RLS activos en las dos tablas', async () => {
    const r = await admin.query(
      `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
        WHERE relnamespace = 'public'::regnamespace AND relname IN ('report_schedules','report_runs')`);
    assert.equal(r.rows.length, 2);
    for (const row of r.rows) {
      assert.equal(row.relrowsecurity, true, String(row.relname));
      assert.equal(row.relforcerowsecurity, true, String(row.relname));
    }
  });

  test('la empresa A ve su programación e historial; B no ve ni toca nada', async () => {
    await asTenant(DEFAULT_TENANT_ID, async () => {
      assert.equal((await repo.listSchedules()).length, 1);
      assert.equal((await repo.listRuns()).length, 1);
      assert.equal((await repo.getSchedule(scheduleId))?.reportId, 'result');
    });
    await asTenant(tenantB, async () => {
      assert.equal((await repo.listSchedules()).length, 0);
      assert.equal((await repo.listRuns()).length, 0);
      assert.equal(await repo.getSchedule(scheduleId), null);
      assert.equal(await repo.deleteSchedule(scheduleId), false);
    });
    const direct = await app.query('SELECT count(*)::int AS n FROM report_schedules');
    assert.equal(direct.rows[0]!.n, 0);
  });

  test('la función de vencimientos solo devuelve ids de empresas debidas', async () => {
    assert.deepEqual(await repo.listDueTenantIds(now), [DEFAULT_TENANT_ID]);
    assert.deepEqual(await repo.listDueTenantIds('2026-11-01T00:00:00.000Z'), []);
  });
});
