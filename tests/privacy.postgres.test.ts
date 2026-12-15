import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { PgPool } from '../src/data/postgres/types.ts';
import { migrate } from '../src/data/postgres/migrations.ts';
import { PostgresRepository } from '../src/data/postgres/repository.ts';
import { DEFAULT_TENANT_ID } from '../src/shared/tenancy.ts';
import { LEGAL_DOCUMENT_VERSION } from '../src/shared/privacy.ts';
import { runWithTenant } from '../src/tenancy/context.ts';
import { POSTGRES_AVAILABLE, REQUIRE_POSTGRES, createTestDatabase, openPool, type TestDb } from './helpers/pgTestDb.ts';

/**
 * Privacidad (S6) sobre PostgreSQL REAL: migración 0006, RLS + FORCE en las cinco
 * tablas, aceptación idempotente por versión, solicitudes/incidentes/cookies por
 * empresa y aislamiento total entre empresas (ni ver ni tocar lo de otra).
 */

if (REQUIRE_POSTGRES && !POSTGRES_AVAILABLE) throw new Error('REQUIRE_POSTGRES=1 pero falta BRANDIUM_TEST_DATABASE_URL');
const skip = POSTGRES_AVAILABLE ? false : 'BRANDIUM_TEST_DATABASE_URL no definida';

describe('privacidad S6 en PostgreSQL real', { skip }, () => {
  let db: TestDb;
  let admin: PgPool;
  let app: PgPool;
  let repo: PostgresRepository;
  const tenantB = randomUUID();
  const userA = randomUUID();
  const userB = randomUUID();
  const now = '2026-12-15T12:00:00.000Z';
  const requestId = randomUUID();
  const incidentId = randomUUID();

  const asTenant = <T>(tenantId: string, fn: () => Promise<T>): Promise<T> =>
    runWithTenant({ tenantId, userId: null, role: 'owner' }, fn);

  before(async () => {
    db = await createTestDatabase();
    admin = await openPool(db.url, 4);
    const applied = await migrate(admin);
    assert.ok(applied.includes(6), 'la migración 0006 de privacidad se aplica');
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
    for (const [id, email] of [[userA, 'a@bar.es'], [userB, 'b@bar.es']] as const) {
      await asTenant(DEFAULT_TENANT_ID, () => repo.createUser({
        id, email, name: email, role: 'owner', passwordHash: 'x', active: true,
        emailVerifiedAt: now, createdAt: now, updatedAt: now, lastLoginAt: null,
      }, { skipMembership: true }));
    }
    await asTenant(DEFAULT_TENANT_ID, async () => {
      const acceptance = {
        id: randomUUID(), tenantId: DEFAULT_TENANT_ID, userId: userA,
        documentId: 'terms' as const, documentVersion: LEGAL_DOCUMENT_VERSION,
        kind: 'contractual' as const, method: 'web_checkbox',
        evidence: { role: 'owner' }, acceptedAt: now,
      };
      assert.equal(await repo.recordLegalAcceptance(acceptance), true);
      // Misma versión otra vez: idempotente, no duplica.
      assert.equal(await repo.recordLegalAcceptance({ ...acceptance, id: randomUUID() }), false);
      await repo.createPrivacyRequest({
        id: requestId, tenantId: DEFAULT_TENANT_ID, requesterUserId: userA,
        type: 'erasure', status: 'pending', details: 'Suprimid mis datos',
        assignedTo: null, resolution: null,
        dueAt: '2027-01-14T12:00:00.000Z', createdAt: now, updatedAt: now, resolvedAt: null,
      });
      await repo.addPrivacyRequestEvent({
        id: randomUUID(), tenantId: DEFAULT_TENANT_ID, requestId, actorUserId: userA,
        action: 'created', detail: 'Solicitud registrada', createdAt: now,
      });
      await repo.recordCookieConsent({
        id: randomUUID(), tenantId: DEFAULT_TENANT_ID, userId: userA,
        action: 'reject_non_essential',
        preferences: { preferences: false, analytics: false, advertising: false },
        policyVersion: LEGAL_DOCUMENT_VERSION, createdAt: now,
      });
      await repo.createSecurityIncident({
        id: incidentId, tenantId: DEFAULT_TENANT_ID, detectedAt: now,
        type: 'Acceso no autorizado', description: '', dataCategories: 'correos',
        affectedUsersCount: 1, riskLevel: 'high', measures: '', status: 'detected',
        authorityNotificationDueAt: '2026-12-18T12:00:00.000Z',
        authorityNotifiedAt: null, usersNotifiedAt: null, resolution: null,
        createdBy: userA, createdAt: now, updatedAt: now,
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

  test('RLS + FORCE RLS activos en las cinco tablas de privacidad', async () => {
    const r = await admin.query(
      `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
        WHERE relnamespace = 'public'::regnamespace
          AND relname IN ('legal_acceptances','privacy_requests','privacy_request_events','cookie_consents','security_incidents')`);
    assert.equal(r.rows.length, 5);
    for (const row of r.rows) {
      assert.equal(row.relrowsecurity, true, `${row.relname} RLS`);
      assert.equal(row.relforcerowsecurity, true, `${row.relname} FORCE RLS`);
    }
  });

  test('la empresa A ve sus registros de privacidad', async () => {
    await asTenant(DEFAULT_TENANT_ID, async () => {
      assert.equal((await repo.listLegalAcceptances()).length, 1);
      assert.equal((await repo.listPrivacyRequests()).length, 1);
      assert.equal((await repo.listPrivacyRequestEvents(requestId)).length, 1);
      assert.equal((await repo.latestCookieConsent(userA))?.action, 'reject_non_essential');
      assert.equal((await repo.listSecurityIncidents()).length, 1);
    });
  });

  test('aislamiento: la empresa B no ve ni toca la privacidad de A', async () => {
    await asTenant(tenantB, async () => {
      assert.equal((await repo.listLegalAcceptances()).length, 0);
      assert.equal((await repo.listPrivacyRequests()).length, 0);
      assert.equal(await repo.getPrivacyRequest(requestId), null);
      assert.equal((await repo.listPrivacyRequestEvents(requestId)).length, 0);
      assert.equal(await repo.latestCookieConsent(userA), null);
      assert.equal((await repo.listSecurityIncidents()).length, 0);
      assert.equal(await repo.getSecurityIncident(incidentId), null);
      // Actualizar lo ajeno no afecta a ninguna fila.
      assert.equal(await repo.updatePrivacyRequest({
        id: requestId, tenantId: tenantB, requesterUserId: userB, type: 'erasure',
        status: 'resolved', details: '', assignedTo: null, resolution: 'x',
        dueAt: now, createdAt: now, updatedAt: now, resolvedAt: now,
      }), false);
    });
    // Y A sigue intacta.
    await asTenant(DEFAULT_TENANT_ID, async () => {
      assert.equal((await repo.getPrivacyRequest(requestId))?.status, 'pending');
    });
  });

  test('sin contexto de empresa no se ve nada (fail-closed)', async () => {
    const r = await app.query('SELECT count(*)::int AS n FROM privacy_requests');
    assert.equal(r.rows[0]?.n, 0);
  });
});
