import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { PgPool } from '../src/data/postgres/types.ts';
import { migrate } from '../src/data/postgres/migrations.ts';
import { PostgresRepository } from '../src/data/postgres/repository.ts';
import { SupplierDirectoryAdmin } from '../src/supplier-directory/admin.ts';
import { SupplierDirectoryService } from '../src/services/supplierDirectoryService.ts';
import { DEFAULT_TENANT_ID, type TenantContext } from '../src/shared/tenancy.ts';
import { runWithTenant } from '../src/tenancy/context.ts';
import { POSTGRES_AVAILABLE, REQUIRE_POSTGRES, createTestDatabase, openPool, type TestDb } from './helpers/pgTestDb.ts';

/**
 * Directorio de proveedores sobre PostgreSQL REAL: migración 0018, RLS +
 * FORCE con solo lectura verified para brandium_app (sin escritura
 * global), rol brandium_directory_admin como única escritura, permiso
 * obligatorio para verified, is_example rechazado, único parcial por
 * empresa y aislamiento de propuestas/copias. Datos ficticios de prueba
 * en una base efímera; producción nace sin fichas.
 */

if (REQUIRE_POSTGRES && !POSTGRES_AVAILABLE) throw new Error('REQUIRE_POSTGRES=1 pero falta BRANDIUM_TEST_DATABASE_URL');
const skip = POSTGRES_AVAILABLE ? false : 'BRANDIUM_TEST_DATABASE_URL no definida';

describe('directorio de proveedores en PostgreSQL real', { skip }, () => {
  let db: TestDb;
  let adminPool: PgPool;
  let appPool: PgPool;
  let directoryAdminPool: PgPool;
  let repo: PostgresRepository; // rol app (brandium_app)
  let adminRepo: PostgresRepository; // rol brandium_directory_admin
  const tenantB = randomUUID();
  const now = '2026-12-22T09:00:00.000Z';
  const ownerA: TenantContext = { tenantId: DEFAULT_TENANT_ID, userId: null, role: 'owner' };
  const ownerB: TenantContext = { tenantId: tenantB, userId: null, role: 'owner' };
  let verifiedId = '';
  let pendingId = '';

  const asTenant = <T>(ctx: TenantContext, fn: () => Promise<T>): Promise<T> =>
    runWithTenant(ctx, fn);

  before(async () => {
    db = await createTestDatabase();
    adminPool = await openPool(db.url, 4);
    const applied = await migrate(adminPool);
    assert.ok(applied.includes(18), 'la migración 0018 del directorio se aplica');
    // Login de app (hereda brandium_app) y login admin del directorio
    // (hereda brandium_directory_admin): credenciales separadas.
    await adminPool.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'brandium_app_directory_test') THEN
        CREATE ROLE brandium_app_directory_test LOGIN PASSWORD 'test-only' NOBYPASSRLS INHERIT;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'brandium_diradmin_directory_test') THEN
        CREATE ROLE brandium_diradmin_directory_test LOGIN PASSWORD 'test-only' NOBYPASSRLS INHERIT;
      END IF;
    END $$`);
    await adminPool.query('GRANT brandium_app TO brandium_app_directory_test');
    await adminPool.query('GRANT brandium_directory_admin TO brandium_diradmin_directory_test');
    appPool = await openPool(
      db.url.replace(/\/\/[^@]+@/, '//brandium_app_directory_test:test-only@'), 4);
    directoryAdminPool = await openPool(
      db.url.replace(/\/\/[^@]+@/, '//brandium_diradmin_directory_test:test-only@'), 4);
    repo = new PostgresRepository(appPool);
    adminRepo = new PostgresRepository(directoryAdminPool);
    await asTenant(ownerB, () => repo.createTenant({
      id: tenantB, name: 'Bar Dos', legalName: null, status: 'active', config: {},
      createdAt: now, updatedAt: now,
    }));

    const admin = new SupplierDirectoryAdmin({ store: adminRepo, now: () => new Date(now) });
    const verified = await admin.create({
      name: 'Zeta Carnes PG Ejemplo', categories: ['carne'] as never,
      provinces: ['14', '23'] as never, taxId: 'B-SECRETO-PG',
      minOrderAmount: '120.50', deliveryDays: ['mon', 'wed'] as never,
    });
    await admin.verify(verified.id, {
      consentAt: '2026-12-20T10:00:00.000Z', consentNote: 'PERMISO-SECRETO-PG',
    });
    await admin.feature(verified.id, '2026-12-01', '2026-12-31');
    verifiedId = verified.id;
    const pending = await admin.create({
      name: 'Pendiente PG Ejemplo', categories: ['carne'] as never, provinces: ['14'] as never,
    });
    pendingId = pending.id;
  });

  after(async () => {
    await appPool?.end().catch(() => {});
    await directoryAdminPool?.end().catch(() => {});
    await adminPool?.query('DROP OWNED BY brandium_app_directory_test').catch(() => {});
    await adminPool?.query('DROP OWNED BY brandium_diradmin_directory_test').catch(() => {});
    await adminPool?.query('DROP ROLE IF EXISTS brandium_app_directory_test').catch(() => {});
    await adminPool?.query('DROP ROLE IF EXISTS brandium_diradmin_directory_test').catch(() => {});
    await adminPool?.end().catch(() => {});
    await db?.drop();
  });

  test('RLS + FORCE en las cuatro tablas y sin fichas de ejemplo en producción', async () => {
    const r = await adminPool.query(
      `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
        WHERE relnamespace = 'public'::regnamespace
          AND relname LIKE 'supplier_directory_%' ORDER BY relname`);
    assert.equal(r.rows.length, 4);
    for (const row of r.rows) {
      assert.equal(row.relrowsecurity, true, String(row.relname));
      assert.equal(row.relforcerowsecurity, true, String(row.relname));
    }
    const examples = await adminPool.query(
      'SELECT count(*)::int AS n FROM supplier_directory_entries WHERE is_example');
    assert.equal(examples.rows[0]!.n, 0);
  });

  test('la app solo lee verified y la BD le rechaza escribir el directorio global', async () => {
    await asTenant(ownerA, async () => {
      const entries = await repo.listVerifiedDirectoryEntries();
      assert.deepEqual(entries.map((e) => e.id), [verifiedId]);
      assert.deepEqual(entries[0]?.categories, ['carne']);
      assert.deepEqual(entries[0]?.provinces, ['14', '23']);
      assert.equal(entries[0]?.minOrderAmount, '120.50');
      assert.equal(await repo.getVerifiedDirectoryEntry(pendingId), null);
    });
    // Sin contexto de empresa tampoco se ven las no verificadas.
    const direct = await appPool.query(
      'SELECT count(*)::int AS n FROM supplier_directory_entries');
    assert.equal(direct.rows[0]!.n, 1);
    // Escritura global con el rol de la app: rechazada por privilegios/RLS.
    await assert.rejects(
      () => appPool.query(
        `INSERT INTO supplier_directory_entries (id, slug, name) VALUES ($1::uuid, 'hack', 'Hack')`,
        [randomUUID()]),
      /permission denied|row-level security/i);
    await assert.rejects(
      () => appPool.query(
        "UPDATE supplier_directory_entries SET status = 'retired' WHERE id = $1::uuid",
        [verifiedId]),
      /permission denied|row-level security/i);
    await assert.rejects(
      () => appPool.query(
        'DELETE FROM supplier_directory_entries WHERE id = $1::uuid', [verifiedId]),
      /permission denied|row-level security/i);
    await assert.rejects(
      () => appPool.query(
        `INSERT INTO supplier_directory_categories (entry_id, category)
         VALUES ($1::uuid, 'pescado')`, [verifiedId]),
      /permission denied|row-level security/i);
  });

  test('consentimiento obligatorio e is_example imposible también para el admin', async () => {
    const raw = await adminRepo.getDirectoryEntryAdmin(pendingId);
    assert.ok(raw);
    await assert.rejects(
      () => adminRepo.updateDirectoryEntryAdmin({
        ...raw!, status: 'verified', consentAt: null, consentNote: null,
      }),
      /check|constraint/i);
    await assert.rejects(
      () => adminRepo.createDirectoryEntryAdmin({
        ...raw!, id: randomUUID(), slug: 'ejemplo-pg', isExample: true,
      }),
      /check|constraint/i);
  });

  test('añadir por empresa: copia aislada, único parcial y alreadyAdded sin filtrar', async () => {
    const directory = new SupplierDirectoryService({
      store: repo, suppliers: repo, now: () => new Date(now),
    });
    await asTenant(ownerA, async () => {
      const first = await directory.add(ownerA, verifiedId);
      assert.ok(first.ok && first.value.created);
      const second = await directory.add(ownerA, verifiedId);
      assert.ok(second.ok && !second.value.created);
      assert.equal(second.ok && second.value.supplier.id,
        first.ok && first.value.supplier.id);
      const list = await directory.list(ownerA, { province: '14', category: 'carne' });
      assert.ok(list.ok);
      assert.equal(list.ok && list.value.entries[0]?.alreadyAdded, true);
      assert.equal(list.ok && list.value.entries[0]?.featured, true);
      assert.ok(!JSON.stringify(list.ok && list.value).includes('SECRETO'));
      // Único parcial en BD: ni a mano se puede duplicar la ficha.
      await assert.rejects(
        () => repo.createSupplier({
          id: randomUUID(), name: 'Otra Copia', taxId: null, contactName: null,
          phone: null, email: null, address: null, notes: '', active: true,
          directoryEntryId: verifiedId, createdAt: now, updatedAt: now,
        }),
        /UNIQUE|duplicate/i);
    });
    await asTenant(ownerB, async () => {
      assert.equal((await repo.listSuppliers()).length, 0, 'B no ve la copia de A');
      const list = await directory.list(ownerB, { province: '14', category: 'carne' });
      assert.ok(list.ok);
      assert.equal(list.ok && list.value.entries[0]?.alreadyAdded, false,
        'B no sabe que A añadió la ficha');
    });
  });

  test('propuestas y provincia del local aisladas por empresa', async () => {
    const directory = new SupplierDirectoryService({
      store: repo, suppliers: repo, now: () => new Date(now),
    });
    await asTenant(ownerA, async () => {
      const created = await directory.createSuggestion(ownerA, {
        name: 'Propuesta PG', category: 'bebidas', provinceCode: '14',
      });
      assert.ok(created.ok);
      assert.equal((await repo.listDirectorySuggestions()).length, 1);
      const locations = await repo.listLocations();
      const primary = locations.find((l) => l.isPrimary) ?? locations[0];
      assert.ok(primary, 'la empresa histórica tiene local principal');
      assert.ok(await repo.updateLocation({ ...primary!, provinceCode: '14', updatedAt: now }));
      assert.equal((await repo.getLocation(primary!.id))?.provinceCode, '14');
    });
    await asTenant(ownerB, async () => {
      assert.equal((await repo.listDirectorySuggestions()).length, 0);
      const direct = await appPool.query(
        'SELECT count(*)::int AS n FROM supplier_directory_suggestions');
      assert.equal(direct.rows[0]!.n, 0, 'sin contexto no se ven propuestas');
    });
    // La administración interna sí revisa entre empresas.
    const all = await adminRepo.listDirectorySuggestionsAdmin();
    assert.equal(all.length, 1);
    assert.ok(await adminRepo.updateDirectorySuggestionStatusAdmin(all[0]!.id, 'reviewing', now));
  });
});
