import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { PgPool } from '../src/data/postgres/types.ts';
import { migrate } from '../src/data/postgres/migrations.ts';
import { PostgresRepository } from '../src/data/postgres/repository.ts';
import { KitchenService } from '../src/services/kitchenService.ts';
import { PurchasingService } from '../src/services/purchasingService.ts';
import { SalesService } from '../src/services/salesService.ts';
import { SettingsService } from '../src/services/settingsService.ts';
import { SmartImportService } from '../src/services/smartImportService.ts';
import { DEFAULT_TENANT_ID } from '../src/shared/tenancy.ts';
import { runWithTenant } from '../src/tenancy/context.ts';
import { POSTGRES_AVAILABLE, REQUIRE_POSTGRES, createTestDatabase, openPool, type TestDb } from './helpers/pgTestDb.ts';

/**
 * Importación Inteligente sobre PostgreSQL REAL: migración 0009, RLS + FORCE
 * en import_jobs / import_job_items / product_catalog /
 * import_column_mappings / invoice_drafts, aislamiento total entre empresas
 * y flujo de importación con reversión sobre la base real.
 */

if (REQUIRE_POSTGRES && !POSTGRES_AVAILABLE) throw new Error('REQUIRE_POSTGRES=1 pero falta BRANDIUM_TEST_DATABASE_URL');
const skip = POSTGRES_AVAILABLE ? false : 'BRANDIUM_TEST_DATABASE_URL no definida';

describe('Importación Inteligente en PostgreSQL real', { skip }, () => {
  let db: TestDb;
  let admin: PgPool;
  let app: PgPool;
  let repo: PostgresRepository;
  let smart: SmartImportService;
  const tenantB = randomUUID();
  const userA = randomUUID();
  const now = '2026-12-17T12:00:00.000Z';
  const ctxA = { tenantId: DEFAULT_TENANT_ID, userId: userA, role: 'owner' as const };
  const ctxB = { tenantId: tenantB, userId: userA, role: 'owner' as const };

  const asTenant = <T>(tenantId: string, fn: () => Promise<T>): Promise<T> =>
    runWithTenant({ tenantId, userId: userA, role: 'owner' }, fn);

  before(async () => {
    db = await createTestDatabase();
    admin = await openPool(db.url, 4);
    const applied = await migrate(admin);
    assert.ok(applied.includes(9), 'la migración 0009 de importación inteligente se aplica');
    await admin.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'brandium_app_import_test') THEN
        CREATE ROLE brandium_app_import_test LOGIN PASSWORD 'test-only' NOBYPASSRLS INHERIT;
      END IF;
    END $$`);
    await admin.query('GRANT brandium_app TO brandium_app_import_test');
    const appUrl = db.url.replace(/\/\/[^@]+@/, '//brandium_app_import_test:test-only@');
    app = await openPool(appUrl, 4);
    repo = new PostgresRepository(app);
    const kitchen = new KitchenService({ repo, now: () => new Date(now) });
    const purchasing = new PurchasingService({ repo, now: () => new Date(now) });
    const sales = new SalesService({ sales: repo, repo, kitchen, now: () => new Date(now) });
    const settings = new SettingsService(repo, () => new Date(now));
    smart = new SmartImportService({
      repo, store: repo, salesStore: repo, sales, kitchen, purchasing, settings,
      now: () => new Date(now),
    });
    await asTenant(tenantB, () => repo.createTenant({
      id: tenantB, name: 'Bar Dos', legalName: null, status: 'active', config: {},
      createdAt: now, updatedAt: now,
    }));
    await asTenant(DEFAULT_TENANT_ID, async () => {
      await repo.createUser({
        id: userA, email: 'a@bar.es', name: 'a@bar.es', role: 'owner', passwordHash: 'x', active: true,
        emailVerifiedAt: now, createdAt: now, updatedAt: now, lastLoginAt: null,
      }, { skipMembership: true });
    });
  });

  after(async () => {
    await app?.end().catch(() => {});
    await admin?.query('DROP OWNED BY brandium_app_import_test').catch(() => {});
    await admin?.query('DROP ROLE IF EXISTS brandium_app_import_test').catch(() => {});
    await admin?.end().catch(() => {});
    await db?.drop();
  });

  test('RLS + FORCE RLS activos en las cinco tablas de importación', async () => {
    const r = await admin.query(
      `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
        WHERE relnamespace = 'public'::regnamespace
          AND relname IN ('import_jobs','import_job_items','product_catalog','import_column_mappings','invoice_drafts')
        ORDER BY relname`);
    assert.equal(r.rows.length, 5);
    for (const row of r.rows) {
      assert.equal(row.relrowsecurity, true, String(row.relname));
      assert.equal(row.relforcerowsecurity, true, String(row.relname));
    }
  });

  test('flujo completo sobre PG: importar, trazabilidad y reversión', async () => {
    await asTenant(DEFAULT_TENANT_ID, async () => {
      const preview = await smart.preview(ctxA, {
        kind: 'ingredients', filename: 'ingredientes.csv', format: 'csv',
        content: [
          'ingrediente;categoria;precio_compra_sin_iva;cantidad_compra;unidad_compra;unidad_consumo',
          'Tomate;Verdura;2,40;1;kg;g',
          'Aceite;Aceites;6,40;1;l;ml',
        ].join('\n'),
      });
      assert.ok(preview.ok);
      if (!preview.ok) return;
      assert.equal(preview.value.valid, 2);
      const confirmed = await smart.confirm(ctxA, {
        kind: 'ingredients', filename: 'ingredientes.csv', format: 'csv',
        fileSha256: preview.value.fileSha256, columnMapping: preview.value.columnMapping,
        rows: preview.value.rows.map((r) => ({ row: r.row, include: true, values: r.values })),
      });
      assert.ok(confirmed.ok);
      if (!confirmed.ok) return;
      assert.equal(confirmed.value.imported, 2);
      assert.equal((await repo.listIngredients()).length, 2);
      const items = await repo.listImportJobItems(confirmed.value.job.id);
      assert.equal(items.length, 2);

      const stockPreview = await smart.preview(ctxA, {
        kind: 'initial-stock', filename: 'stock.csv', format: 'csv',
        content: 'ingrediente;cantidad;unidad;modo\nTomate;12;kg;fijar\n',
      });
      assert.ok(stockPreview.ok);
      if (!stockPreview.ok) return;
      const stock = await smart.confirm(ctxA, {
        kind: 'initial-stock', filename: 'stock.csv', format: 'csv',
        rows: stockPreview.value.rows.map((r) => ({ row: r.row, include: true, values: r.values })),
      });
      assert.ok(stock.ok);
      const tomato = (await repo.listIngredients()).find((i) => i.name === 'Tomate')!;
      assert.equal(tomato.stockBase, '12000');
      if (stock.ok) {
        const reverted = await smart.revert(ctxA, stock.value.job.id);
        assert.ok(reverted.ok);
        assert.equal((await repo.listIngredients()).find((i) => i.name === 'Tomate')?.stockBase, '0');
      }
    });
  });

  test('la empresa B no ve ni toca importaciones, productos ni facturas de A', async () => {
    await asTenant(DEFAULT_TENANT_ID, async () => {
      const product = await smart.preview(ctxA, {
        kind: 'products', filename: 'productos.csv', format: 'csv',
        content: 'producto;precio_venta_con_iva\nENSALADA;8,50\n',
      });
      assert.ok(product.ok);
      if (product.ok) {
        const confirmed = await smart.confirm(ctxA, {
          kind: 'products', filename: 'productos.csv', format: 'csv',
          rows: product.value.rows.map((r) => ({ row: r.row, include: true, values: r.values })),
        });
        assert.ok(confirmed.ok);
      }
      const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]);
      const invoice = await smart.uploadInvoice(ctxA, {
        filename: 'factura.jpg', mimeType: 'image/jpeg',
        contentBase64: Buffer.from(jpeg).toString('base64'),
      });
      assert.ok(invoice.ok);
      if (invoice.ok) assert.equal(invoice.value.invoice.status, 'ocr_not_configured');
    });
    await asTenant(tenantB, async () => {
      const overview = await smart.overview(ctxB);
      assert.ok(overview.ok);
      if (overview.ok) {
        assert.equal(overview.value.counts.ingredients, 0);
        assert.equal(overview.value.counts.products, 0);
        assert.equal(overview.value.jobs.length, 0);
        assert.equal(overview.value.invoices.length, 0);
      }
      assert.equal((await repo.listImportJobs()).length, 0);
      assert.equal((await repo.listProducts()).length, 0);
      assert.equal((await repo.listInvoiceDrafts()).length, 0);
      assert.equal((await repo.listColumnMappings('ingredients')).length, 0);
    });
    for (const table of ['import_jobs', 'import_job_items', 'product_catalog', 'import_column_mappings', 'invoice_drafts']) {
      const direct = await app.query(`SELECT count(*)::int AS n FROM ${table}`);
      assert.equal(direct.rows[0]?.n, 0, table);
    }
  });
});
