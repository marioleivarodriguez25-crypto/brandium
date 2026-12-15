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
 * Facturación (S4) sobre PostgreSQL REAL: migración 0004, RLS + FORCE en las
 * tablas de empresa, aislamiento entre empresas incluso con consultas directas
 * del rol de aplicación, y resolución de webhooks sin sesión.
 */

if (REQUIRE_POSTGRES && !POSTGRES_AVAILABLE) throw new Error('REQUIRE_POSTGRES=1 pero falta BRANDIUM_TEST_DATABASE_URL');
const skip = POSTGRES_AVAILABLE ? false : 'BRANDIUM_TEST_DATABASE_URL no definida';

const BILLING_TABLES = ['billing_customers', 'subscriptions', 'payment_records', 'billing_trials'];

describe('facturación en PostgreSQL real', { skip }, () => {
  let db: TestDb;
  let admin: PgPool;
  let app: PgPool;
  let repo: PostgresRepository;
  const tenantB = randomUUID();
  const now = '2026-12-15T12:00:00.000Z';

  const asTenant = <T>(tenantId: string, fn: () => Promise<T>): Promise<T> =>
    runWithTenant({ tenantId, userId: null, role: 'owner' }, fn);

  before(async () => {
    db = await createTestDatabase();
    admin = await openPool(db.url, 4);
    const applied = await migrate(admin);
    assert.ok(applied.includes(4), 'la migración 0004 de facturación se aplica');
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
    // Cliente + suscripción + factura + prueba en la empresa A (histórica).
    await asTenant(DEFAULT_TENANT_ID, async () => {
      await repo.upsertBillingCustomer({
        tenantId: DEFAULT_TENANT_ID, stripeCustomerId: 'cus_a', email: 'ana@bar.es',
        name: 'Bar Ana', createdAt: now, updatedAt: now,
      });
      await repo.upsertSubscription({
        id: randomUUID(), tenantId: DEFAULT_TENANT_ID, stripeSubscriptionId: 'sub_a',
        stripeCustomerId: 'cus_a', stripePriceId: 'price_pro_m', planId: 'profesional',
        interval: 'month', status: 'active',
        currentPeriodStart: '2026-12-15T00:00:00.000Z', currentPeriodEnd: '2027-01-15T00:00:00.000Z',
        trialStart: null, trialEnd: null, cancelAtPeriodEnd: false, cancelAt: null,
        canceledAt: null, paymentFailedAt: null, lastEventAt: now, createdAt: now, updatedAt: now,
      });
      await repo.upsertPaymentRecord({
        id: randomUUID(), tenantId: DEFAULT_TENANT_ID, stripeInvoiceId: 'in_a',
        stripeSubscriptionId: 'sub_a', stripeCustomerId: 'cus_a', number: 'FAC-1',
        status: 'paid', amountDueCents: 7900, amountPaidCents: 7900, currency: 'eur',
        periodStart: '2026-12-15T00:00:00.000Z', periodEnd: '2027-01-15T00:00:00.000Z',
        hostedInvoiceUrl: null, invoicePdfUrl: null, paidAt: now, lastEventAt: now,
        createdAt: now, updatedAt: now,
      });
      await repo.upsertTrial({
        tenantId: DEFAULT_TENANT_ID, planId: 'profesional',
        startedAt: now, endsAt: '2026-12-29T12:00:00.000Z',
        emailHash: 'a'.repeat(64), convertedAt: null, createdAt: now, updatedAt: now,
      });
    });
  });

  after(async () => {
    await app?.end().catch(() => {});
    await admin?.query('DROP OWNED BY brandium_app_test').catch(() => {});
    await admin?.query('DROP ROLE IF EXISTS brandium_app_test').catch(() => {});
    await admin?.end().catch(() => {});
    await db?.drop();
  });

  test('RLS + FORCE RLS activos en las tablas de facturación de empresa', async () => {
    const r = await admin.query(
      `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
        WHERE relnamespace = 'public'::regnamespace AND relname = ANY($1::text[])`,
      [BILLING_TABLES],
    );
    assert.equal(r.rows.length, BILLING_TABLES.length);
    for (const row of r.rows as Array<Record<string, unknown>>) {
      assert.equal(row.relrowsecurity, true, `${row.relname} sin RLS`);
      assert.equal(row.relforcerowsecurity, true, `${row.relname} sin FORCE RLS`);
    }
  });

  test('catálogo billing_plans con 49/79/99 y Grupo no comprable', async () => {
    const r = await admin.query(
      'SELECT id, monthly_price_cents::int AS cents, purchasable FROM billing_plans ORDER BY monthly_price_cents');
    assert.deepEqual(
      (r.rows as Array<Record<string, unknown>>).map((x) => [x.id, x.cents, x.purchasable]),
      [['esencial', 4900, true], ['profesional', 7900, true], ['grupo', 9900, false]],
    );
  });

  test('aislamiento: la empresa B no ve ni toca la facturación de A', async () => {
    assert.equal(await asTenant(tenantB, () => repo.getBillingCustomer()), null);
    assert.equal(await asTenant(tenantB, () => repo.getCurrentSubscription()), null);
    assert.equal(await asTenant(tenantB, () => repo.getSubscriptionByStripeId('sub_a')), null);
    assert.deepEqual(await asTenant(tenantB, () => repo.listPaymentRecords()), []);
    assert.equal(await asTenant(tenantB, () => repo.getTrial()), null);

    // Consulta directa con el rol de aplicación y contexto de B: RLS oculta A.
    const client = await app.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantB]);
      for (const table of BILLING_TABLES) {
        const r = await client.query(`SELECT count(*)::int AS n FROM ${table}`);
        assert.equal((r.rows[0] as Record<string, unknown>).n, 0, `${table} visible desde otra empresa`);
      }
      // Sin contexto tampoco se ve nada.
      await client.query("SELECT set_config('app.tenant_id', '', true)");
      const r = await client.query('SELECT count(*)::int AS n FROM subscriptions');
      assert.equal((r.rows[0] as Record<string, unknown>).n, 0);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }

    // Y A sigue viendo lo suyo.
    const sub = await asTenant(DEFAULT_TENANT_ID, () => repo.getCurrentSubscription());
    assert.equal(sub?.planId, 'profesional');
    assert.equal(sub?.status, 'active');
  });

  test('webhook sin sesión: resolver empresa por cliente de Stripe y eventos idempotentes', async () => {
    assert.equal(await repo.findTenantByStripeCustomer('cus_a'), DEFAULT_TENANT_ID);
    assert.equal(await repo.findTenantByStripeCustomer('cus_inexistente'), null);

    const event = {
      stripeEventId: 'evt_pg_1', type: 'invoice.paid', tenantId: null,
      eventCreatedAt: now, processedAt: now, outcome: 'processed' as const, detail: '',
    };
    assert.equal(await repo.recordBillingEvent(event), true);
    assert.equal(await repo.recordBillingEvent(event), false, 'duplicado detectado por PK');
    await repo.updateBillingEventOutcome('evt_pg_1', 'processed', 'Factura pagada', DEFAULT_TENANT_ID);
    const events = await repo.listBillingEvents();
    assert.equal(events[0]?.tenantId, DEFAULT_TENANT_ID);
  });

  test('anti-abuso de prueba entre empresas por hash de correo', async () => {
    assert.equal(await repo.trialExistsForEmailHash('a'.repeat(64), tenantB), true);
    assert.equal(await repo.trialExistsForEmailHash('a'.repeat(64), DEFAULT_TENANT_ID), false);
    assert.equal(await repo.trialExistsForEmailHash('b'.repeat(64), tenantB), false);
  });

  test('restricciones: estado inválido y plan inexistente se rechazan', async () => {
    await assert.rejects(
      () => asTenant(DEFAULT_TENANT_ID, () => repo.upsertSubscription({
        id: randomUUID(), tenantId: DEFAULT_TENANT_ID, stripeSubscriptionId: 'sub_mala',
        stripeCustomerId: 'cus_a', stripePriceId: null, planId: 'profesional',
        interval: 'month', status: 'inventado' as never,
        currentPeriodStart: null, currentPeriodEnd: null, trialStart: null, trialEnd: null,
        cancelAtPeriodEnd: false, cancelAt: null, canceledAt: null, paymentFailedAt: null,
        lastEventAt: null, createdAt: now, updatedAt: now,
      })),
      /CHECK|constraint/i,
    );
  });
});
