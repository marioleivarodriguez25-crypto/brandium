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
 * Experiencia SaaS (S5) sobre PostgreSQL REAL: migración 0005, notificaciones
 * persistentes con RLS + FORCE, deduplicación por empresa y aislamiento total
 * entre empresas (ni ver ni marcar leídas las de otra).
 */

if (REQUIRE_POSTGRES && !POSTGRES_AVAILABLE) throw new Error('REQUIRE_POSTGRES=1 pero falta BRANDIUM_TEST_DATABASE_URL');
const skip = POSTGRES_AVAILABLE ? false : 'BRANDIUM_TEST_DATABASE_URL no definida';

describe('experiencia S5 en PostgreSQL real', { skip }, () => {
  let db: TestDb;
  let admin: PgPool;
  let app: PgPool;
  let repo: PostgresRepository;
  const tenantB = randomUUID();
  const now = '2026-12-15T12:00:00.000Z';
  const noteId = randomUUID();

  const asTenant = <T>(tenantId: string, fn: () => Promise<T>): Promise<T> =>
    runWithTenant({ tenantId, userId: null, role: 'owner' }, fn);

  before(async () => {
    db = await createTestDatabase();
    admin = await openPool(db.url, 4);
    const applied = await migrate(admin);
    assert.ok(applied.includes(5), 'la migración 0005 de experiencia se aplica');
    await admin.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'brandium_app_test') THEN
        CREATE ROLE brandium_app_test LOGIN PASSWORD 'test-only' NOBYPASSRLS INHERIT;
      END IF;
    END $$`);
    await admin.query('GRANT brandium_app TO brandium_app_test');
    const appUrl = db.url.replace(/\/\/[^@]+@/, '//brandium_app_test:test-only@');
    app = await openPool(appUrl, 4);
    repo = new PostgresRepository(app);
    await asTenant(tenantB, () => repo.createTenant({
      id: tenantB, name: 'Bar Dos', legalName: null, status: 'active', config: {},
      createdAt: now, updatedAt: now,
    }));
    await asTenant(DEFAULT_TENANT_ID, async () => {
      const created = await repo.createNotification({
        id: noteId, tenantId: DEFAULT_TENANT_ID, dedupeKey: 'stock:tomate:0',
        kind: 'inventory', severity: 'bad', title: 'Sin existencias: Tomate',
        body: 'Este ingrediente está agotado.', link: '#/inventory',
        readAt: null, createdAt: now,
      });
      assert.equal(created, true);
      // Mismo hecho otra vez: deduplicado, no se crea segunda notificación.
      const again = await repo.createNotification({
        id: randomUUID(), tenantId: DEFAULT_TENANT_ID, dedupeKey: 'stock:tomate:0',
        kind: 'inventory', severity: 'bad', title: 'Sin existencias: Tomate',
        body: '', link: '#/inventory', readAt: null, createdAt: now,
      });
      assert.equal(again, false);
    });
  });

  after(async () => {
    await app?.end().catch(() => {});
    await admin?.query('DROP OWNED BY brandium_app_test').catch(() => {});
    await admin?.query('DROP ROLE IF EXISTS brandium_app_test').catch(() => {});
    await admin?.end().catch(() => {});
    await db?.drop();
  });

  test('RLS + FORCE RLS activos en notifications', async () => {
    const r = await admin.query(
      `SELECT relrowsecurity, relforcerowsecurity FROM pg_class
        WHERE relnamespace = 'public'::regnamespace AND relname = 'notifications'`);
    assert.equal(r.rows.length, 1);
    const row = r.rows[0] as Record<string, unknown>;
    assert.equal(row.relrowsecurity, true);
    assert.equal(row.relforcerowsecurity, true);
  });

  test('aislamiento: B no ve, no cuenta ni marca leídas las notificaciones de A', async () => {
    assert.deepEqual(await asTenant(tenantB, () => repo.listNotifications(10)), []);
    assert.equal(await asTenant(tenantB, () => repo.countUnreadNotifications()), 0);
    assert.equal(await asTenant(tenantB, () => repo.markNotificationRead(noteId, now)), false);
    assert.equal(await asTenant(tenantB, () => repo.markAllNotificationsRead(now)), 0);
    // La de A sigue sin leer.
    assert.equal(await asTenant(DEFAULT_TENANT_ID, () => repo.countUnreadNotifications()), 1);
  });

  test('leído/no leído dentro de la empresa y progreso de onboarding en settings', async () => {
    await asTenant(DEFAULT_TENANT_ID, async () => {
      const list = await repo.listNotifications(10);
      assert.equal(list.length, 1);
      assert.equal(list[0]!.readAt, null);
      assert.equal(await repo.markNotificationRead(noteId, now), true);
      assert.equal(await repo.countUnreadNotifications(), 0);
      await repo.setSettings({ 'onboarding.status': 'in_progress', 'onboarding.step': '3' }, now);
    });
    const settingsB = await asTenant(tenantB, () => repo.getSettings());
    assert.equal(settingsB['onboarding.status'], undefined, 'el progreso de A no existe en B');
    const settingsA = await asTenant(DEFAULT_TENANT_ID, () => repo.getSettings());
    assert.equal(settingsA['onboarding.step'], '3');
  });
});
