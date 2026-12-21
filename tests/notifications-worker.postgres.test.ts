import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { PgPool } from '../src/data/postgres/types.ts';
import { migrate } from '../src/data/postgres/migrations.ts';
import { PostgresRepository } from '../src/data/postgres/repository.ts';
import { KitchenService } from '../src/services/kitchenService.ts';
import { PurchasingService } from '../src/services/purchasingService.ts';
import { FinanceService } from '../src/services/financeService.ts';
import { SettingsService } from '../src/services/settingsService.ts';
import { DepositsService } from '../src/services/depositsService.ts';
import { ExperienceService } from '../src/services/experienceService.ts';
import { DEFAULT_TENANT_ID } from '../src/shared/tenancy.ts';
import { runWithTenant } from '../src/tenancy/context.ts';
import { POSTGRES_AVAILABLE, REQUIRE_POSTGRES, createTestDatabase, openPool, type TestDb } from './helpers/pgTestDb.ts';

/**
 * Worker de notificaciones sobre PostgreSQL REAL: migración 0017 (función
 * estrecha SECURITY DEFINER que solo devuelve ids de empresas activas),
 * pasada por empresa bajo RLS + FORCE sin consultar la pantalla, sin
 * duplicados en pasadas repetidas ni concurrentes entre instancias, y
 * aislamiento total entre empresas.
 */

if (REQUIRE_POSTGRES && !POSTGRES_AVAILABLE) throw new Error('REQUIRE_POSTGRES=1 pero falta BRANDIUM_TEST_DATABASE_URL');
const skip = POSTGRES_AVAILABLE ? false : 'BRANDIUM_TEST_DATABASE_URL no definida';

describe('worker de notificaciones en PostgreSQL real', { skip }, () => {
  let db: TestDb;
  let admin: PgPool;
  let app: PgPool;
  let repo: PostgresRepository;
  let experience: ExperienceService;
  const tenantB = randomUUID();
  const tenantC = randomUUID(); // suspendida
  const now = new Date('2026-12-21T08:00:00.000Z');
  const stamp = now.toISOString();

  const asTenant = <T>(tenantId: string, fn: () => Promise<T>): Promise<T> =>
    runWithTenant({ tenantId, userId: null, role: 'owner' }, fn);

  before(async () => {
    db = await createTestDatabase();
    admin = await openPool(db.url, 4);
    const applied = await migrate(admin);
    assert.ok(applied.includes(17), 'la migración 0017_notificaciones_worker se aplica');
    await admin.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'brandium_app_test') THEN
        CREATE ROLE brandium_app_test LOGIN PASSWORD 'test-only' NOBYPASSRLS INHERIT;
      END IF;
    END $$`);
    await admin.query('GRANT brandium_app TO brandium_app_test');
    const appUrl = db.url.replace(/\/\/[^@]+@/, '//brandium_app_test:test-only@');
    app = await openPool(appUrl, 4);
    repo = new PostgresRepository(app);
    const kitchen = new KitchenService({ repo, now: () => now });
    const purchasing = new PurchasingService({ repo, locations: repo, now: () => now });
    const finance = new FinanceService({ repo, now: () => now });
    const deposits = new DepositsService({ store: repo, locations: repo, now: () => now });
    experience = new ExperienceService({
      store: repo, settings: new SettingsService(repo, () => now),
      kitchen, purchasing, finance, deposits, now: () => now,
    });

    await repo.createTenant({
      id: tenantB, name: 'Bar Dos', legalName: null, status: 'active', config: {},
      createdAt: stamp, updatedAt: stamp,
    });
    await repo.createTenant({
      id: tenantC, name: 'Bar Cerrado', legalName: null, status: 'suspended', config: {},
      createdAt: stamp, updatedAt: stamp,
    });
    // Hechos reales: stock agotado en A y en B (y en la suspendida C),
    // fianza por vencer en A. Nadie consulta notificaciones.
    const ingredient = (name: string) => kitchen.createIngredient({
      name, category: 'verdura', purchasePrice: '2', purchaseQuantity: '1',
      purchaseUnit: 'kg', consumptionUnit: 'g', wastePct: '0', stock: '0', minStock: '2',
    });
    await asTenant(DEFAULT_TENANT_ID, async () => {
      assert.ok((await ingredient('Tomate')).ok);
      const dep = await deposits.create(
        { tenantId: DEFAULT_TENANT_ID, userId: null, role: 'owner' },
        {
          concept: 'rent', counterparty: 'Arrendador', amount: '1800',
          deliveredAt: '2026-01-15', dueAt: '2026-12-28', notes: '',
        });
      assert.ok(dep.ok, dep.ok ? '' : dep.error);
    });
    await asTenant(tenantB, async () => { assert.ok((await ingredient('Lechuga')).ok); });
    await asTenant(tenantC, async () => { assert.ok((await ingredient('Pepino')).ok); });
  });

  after(async () => {
    await app?.end().catch(() => {});
    await admin?.query('DROP OWNED BY brandium_app_test').catch(() => {});
    await admin?.query('DROP ROLE IF EXISTS brandium_app_test').catch(() => {});
    await admin?.end().catch(() => {});
    await db?.drop();
  });

  test('0017: función estrecha solo-ids, sin acceso público; RLS intacta', async () => {
    const fn = await admin.query(
      `SELECT p.prosecdef AS secdef,
              has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec,
              has_function_privilege('brandium_app', p.oid, 'EXECUTE') AS app_exec
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.proname = 'brandium_active_tenants'`);
    assert.equal(fn.rows.length, 1);
    assert.equal(fn.rows[0]!.secdef, true);
    assert.equal(fn.rows[0]!.public_exec, false);
    assert.equal(fn.rows[0]!.app_exec, true);
    const rls = await admin.query(
      `SELECT relrowsecurity, relforcerowsecurity FROM pg_class
        WHERE relnamespace = 'public'::regnamespace AND relname = 'notifications'`);
    assert.deepEqual([rls.rows[0]!.relrowsecurity, rls.rows[0]!.relforcerowsecurity], [true, true]);
    // Como usuario de aplicación (sin BYPASSRLS): solo ids activos.
    const ids = await repo.listActiveTenantIds();
    assert.deepEqual([...ids].sort(), [DEFAULT_TENANT_ID, tenantB].sort());
  });

  test('la pasada genera por empresa bajo RLS; repetida y concurrente no duplica', async () => {
    // Dos "instancias" a la vez sobre la misma BD: el dedupe UNIQUE manda.
    const [p1, p2] = await Promise.all([
      experience.syncNotificationsAllTenants(),
      experience.syncNotificationsAllTenants(),
    ]);
    assert.equal(p1.tenants, 2);
    assert.equal(p1.failed + p2.failed, 0);
    assert.equal(p1.created + p2.created, 3, 'stock A + fianza A + stock B, una sola vez');
    const again = await experience.syncNotificationsAllTenants();
    assert.equal(again.created, 0);

    const a = await asTenant(DEFAULT_TENANT_ID, () => repo.listNotifications(50));
    assert.equal(a.length, 2);
    assert.ok(a.some((n) => n.kind === 'inventory' && /Tomate/.test(n.title)));
    assert.ok(a.some((n) => /Fianza próxima a vencer/.test(n.title)));
    assert.ok(a.every((n) => n.tenantId === DEFAULT_TENANT_ID));
    const b = await asTenant(tenantB, () => repo.listNotifications(50));
    assert.equal(b.length, 1);
    assert.match(b[0]!.title, /Lechuga/);
    // La suspendida no se sincroniza y ninguna ve las de la otra.
    const c = await asTenant(tenantC, () => repo.listNotifications(50));
    assert.equal(c.length, 0);
  });
});
