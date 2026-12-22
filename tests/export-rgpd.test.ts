import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SqliteRepository } from '../src/data/sqlite.ts';
import { SettingsService } from '../src/services/settingsService.ts';
import {
  PrivacyService, exportFiles, scrubExportSecrets,
  EXPORT_CSV_SECTIONS, EXPORT_DATA_SECTIONS,
} from '../src/services/privacyService.ts';
import { DEFAULT_TENANT_ID, type TenantContext } from '../src/shared/tenancy.ts';
import { runWithTenant } from '../src/tenancy/context.ts';
import type { ServiceResult } from '../src/services/result.ts';

/**
 * Exportación RGPD completa: todos los módulos de la empresa (ventas,
 * informes programados, fianzas, locales, stock por local, importaciones,
 * feedback beta, notificaciones, privacidad, facturación) sin secretos y
 * sin datos de otra empresa. No declara cumplimiento legal definitivo.
 */

const NOW = '2026-12-21T10:00:00.000Z';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
let LOC_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ING_A = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const REC_A = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const SUP_A = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

function must<T>(r: ServiceResult<T>): T {
  assert.ok(r.ok, r.ok ? '' : `${r.status} ${r.error}`);
  return r.value;
}
const ctx = (role: TenantContext['role'], tenantId = DEFAULT_TENANT_ID): TenantContext =>
  ({ tenantId, userId: 'user-1', role });
const inTenant = <T>(fn: () => Promise<T>, tenantId = DEFAULT_TENANT_ID) =>
  runWithTenant({ tenantId, userId: 'user-1', role: 'owner' }, fn);

async function setup() {
  const repo = new SqliteRepository(':memory:');
  await repo.createTenant({
    id: TENANT_B, name: 'Bar Dos', legalName: null, status: 'active', config: {},
    createdAt: NOW, updatedAt: NOW,
  });
  await inTenant(async () => {
    await repo.createUser({
      id: 'user-1', email: 'uno@bar.es', name: 'Uno', role: 'owner',
      passwordHash: '$argon2id$v=19$m=65536,t=3,p=4$c2VjcmV0$SECRETO-HASH',
      active: true, emailVerifiedAt: NOW, createdAt: NOW, updatedAt: NOW, lastLoginAt: NOW,
    }, { skipMembership: true });
    await repo.upsertMembership({
      tenantId: DEFAULT_TENANT_ID, userId: 'user-1', role: 'owner', createdAt: NOW, updatedAt: NOW,
    });
    await repo.createInvitation({
      id: 'inv-1', tenantId: DEFAULT_TENANT_ID, email: 'nueva@bar.es', role: 'employee',
      tokenHash: 'SECRETO-TOKEN-INVITACION', status: 'pending', invitedBy: 'user-1',
      expiresAt: NOW, acceptedAt: null, createdAt: NOW, updatedAt: NOW,
    });
    // La empresa por defecto ya nace con su local principal.
    const primary = (await repo.listLocations())[0]!;
    LOC_A = primary.id;
    await repo.updateLocation({ ...primary, name: 'Local Centro', address: 'Calle Una 1', updatedAt: NOW });
    await repo.createIngredient({
      id: ING_A, name: 'Salmón', category: 'Pescado', supplier: null, supplierId: null,
      purchasePrice: '20', purchaseQuantity: '1', purchaseUnit: 'kg', consumptionUnit: 'kg',
      wastePct: '0', priceUpdatedAt: NOW, stockBase: '5000', minStockBase: '1000',
      isDemo: false, createdAt: NOW, updatedAt: NOW,
    });
    await repo.addPriceHistory({
      id: 'ph-1', ingredientId: ING_A, purchasePrice: '19', purchaseQuantity: '1',
      purchaseUnit: 'kg', wastePct: '0', consumptionUnit: 'kg', recordedAt: NOW,
      source: 'manual', purchaseId: null,
    });
    await repo.setLocationStock(ING_A, LOC_A, '5000', NOW);
    await repo.setLocationMinStock(ING_A, LOC_A, '1000', NOW);
    await repo.createRecipe({
      id: REC_A, name: 'Salmón a la plancha', description: '', category: 'Platos',
      servings: 1, vatRatePct: '10', sellingPriceGross: '22', targetFoodCostPct: '30',
      lines: [{ ingredientId: ING_A, quantity: '0.2', unit: 'kg' }],
      isDemo: false, createdAt: NOW, updatedAt: NOW,
    });
    const sale = {
      id: 'sale-1', tenantId: DEFAULT_TENANT_ID, locationId: LOC_A, date: '2026-12-20',
      recipeId: REC_A, productName: 'Salmón a la plancha', externalId: 'TPV-1',
      source: 'manual' as const, kind: 'sale' as const, quantity: '3',
      unitPriceGross: '22', vatRatePct: '10', discountPct: '0',
      costPerServingSnapshot: '4.10', notes: 'nota con clave sk_live_SECRETO123 pegada',
      createdBy: 'user-1', createdAt: NOW, updatedAt: NOW, deletedAt: null,
    };
    await repo.createSale(sale);
    await repo.createSale({ ...sale, id: 'sale-2', externalId: 'TPV-2', deletedAt: NOW });
    await repo.upsertMapping({
      id: 'map-1', tenantId: DEFAULT_TENANT_ID, externalName: 'SALMON',
      normalizedName: 'salmon', recipeId: REC_A, createdAt: NOW, updatedAt: NOW,
    });
    await repo.createHistory({
      id: 'sh-1', tenantId: DEFAULT_TENANT_ID, saleId: 'sale-1', action: 'create',
      before: null, after: sale, userId: 'user-1', createdAt: NOW,
    });
    await repo.createSupplier({
      id: SUP_A, name: 'Pescados del Mar', taxId: null, contactName: null, phone: null,
      email: null, address: null, notes: '', active: true, createdAt: NOW, updatedAt: NOW,
    });
    await repo.createDeposit({
      id: 'dep-1', tenantId: DEFAULT_TENANT_ID, locationId: LOC_A, concept: 'supplier',
      supplierId: SUP_A, counterparty: '', amount: '1800.10', deliveredAt: '2026-01-15',
      dueAt: '2027-01-15', status: 'active', returnedAmount: '0', retainedAmount: '0',
      returnedAt: null, notes: '', events: [], createdBy: 'user-1',
      createdAt: NOW, updatedAt: NOW,
    });
    await repo.createSchedule({
      id: 'sch-1', tenantId: DEFAULT_TENANT_ID, reportId: 'costs', format: 'csv',
      frequency: 'weekly', dayOfWeek: 1, dayOfMonth: null, timeOfDay: '09:00',
      timezone: 'Europe/Madrid', recipients: ['uno@bar.es'], locationId: LOC_A,
      active: true, lastRunAt: NOW, nextRunAt: NOW, createdBy: 'user-1',
      createdAt: NOW, updatedAt: NOW,
    });
    await repo.createRun({
      id: 'run-1', tenantId: DEFAULT_TENANT_ID, scheduleId: 'sch-1', reportId: 'costs',
      format: 'csv', status: 'generated', deliveryStatus: 'unavailable',
      recipients: ['uno@bar.es'], locationId: LOC_A, locationName: 'Local Centro',
      scheduledFor: NOW, generatedAt: NOW,
      report: { id: 'costs', title: 'SNAPSHOT-NO-EXPORTAR' } as never,
      errorMessage: null, createdAt: NOW,
    });
    await repo.createImportJob({
      id: 'job-1', tenantId: DEFAULT_TENANT_ID, kind: 'ingredients', status: 'completed',
      filename: 'ingredientes.csv', format: 'csv', fileSha256: 'a'.repeat(64),
      totalRows: 1, importedRows: 1, skippedRows: 0, errorRows: 0, duplicateRows: 0,
      warningCount: 0, summary: {}, errorMessage: null, createdBy: 'user-1',
      createdAt: NOW, completedAt: NOW, revertedAt: null, revertedBy: null,
    });
    await repo.createImportJobItem({
      id: 'item-1', tenantId: DEFAULT_TENANT_ID, jobId: 'job-1', rowNumber: 2,
      entityType: 'ingredient', entityId: ING_A, action: 'create',
      before: null, after: { name: 'Salmón' }, createdAt: NOW,
    });
    await repo.createProduct({
      id: 'prod-1', tenantId: DEFAULT_TENANT_ID, name: 'Salmón a la plancha',
      normalizedName: 'salmon a la plancha', category: 'Platos',
      sellingPriceGross: '22', vatRatePct: '10', recipeId: REC_A, active: true,
      notes: '', createdAt: NOW, updatedAt: NOW,
    });
    await repo.upsertColumnMapping({
      id: 'cm-1', tenantId: DEFAULT_TENANT_ID, kind: 'ingredients', header: 'Nombre',
      normalizedHeader: 'nombre', fieldKey: 'name', createdAt: NOW, updatedAt: NOW,
    });
    await repo.createInvoiceDraft({
      id: 'draft-1', tenantId: DEFAULT_TENANT_ID, status: 'ocr_not_configured',
      ocrProvider: null, filename: 'factura.jpg', mimeType: 'image/jpeg', sizeBytes: 123,
      fileSha256: 'b'.repeat(64), extraction: null, reviewed: null, errorMessage: null,
      createdBy: 'user-1', createdAt: NOW, updatedAt: NOW, confirmedAt: null,
    });
    await repo.createFeedback({
      id: 'fb-1', tenantId: DEFAULT_TENANT_ID, authorUserId: 'user-1', kind: 'problem',
      severity: 'medium', module: 'kitchen', status: 'open', title: 'Falla algo',
      details: 'Detalle', satisfaction: 4, resolution: null,
      createdAt: NOW, updatedAt: NOW, resolvedAt: null,
    });
    await repo.createNotification({
      id: 'not-1', tenantId: DEFAULT_TENANT_ID, dedupeKey: 'k1', kind: 'inventory',
      severity: 'warn', title: 'Stock bajo', body: 'Salmón', link: null,
      readAt: null, createdAt: NOW,
    });
    await repo.upsertTrial({
      tenantId: DEFAULT_TENANT_ID, planId: 'profesional', startedAt: NOW, endsAt: NOW,
      emailHash: 'SECRETO-HASH-CORREO', convertedAt: null, createdAt: NOW, updatedAt: NOW,
    });
    await repo.recordBillingEvent({
      stripeEventId: 'evt_propia', type: 'invoice.paid', tenantId: DEFAULT_TENANT_ID,
      eventCreatedAt: NOW, processedAt: NOW, outcome: 'processed', detail: '',
    });
    await repo.recordBillingEvent({
      stripeEventId: 'evt_ajena', type: 'invoice.paid', tenantId: TENANT_B,
      eventCreatedAt: NOW, processedAt: NOW, outcome: 'processed', detail: 'DE-OTRA-EMPRESA',
    });
  });
  // Datos de la empresa B que nunca deben aparecer en la exportación de A.
  await inTenant(async () => {
    await repo.createDeposit({
      id: 'dep-b', tenantId: TENANT_B, concept: 'rent', counterparty: 'FIANZA-DE-B',
      amount: '999', deliveredAt: '2026-01-15', dueAt: null, status: 'active',
      returnedAmount: '0', retainedAmount: '0', returnedAt: null, notes: '', events: [],
      createdBy: null, createdAt: NOW, updatedAt: NOW,
    });
    await repo.createSale({
      id: 'sale-b', tenantId: TENANT_B, locationId: null, date: '2026-12-20',
      recipeId: null, productName: 'VENTA-DE-B', externalId: null, source: 'manual',
      kind: 'sale', quantity: '1', unitPriceGross: '10', vatRatePct: '10',
      discountPct: '0', costPerServingSnapshot: null, notes: '', createdBy: null,
      createdAt: NOW, updatedAt: NOW, deletedAt: null,
    });
  }, TENANT_B);

  const privacy = new PrivacyService({
    store: repo, privacy: repo, repo, settings: new SettingsService(repo),
    billing: repo, locations: repo, sales: repo, scheduledReports: repo,
    deposits: repo, smartImport: repo, beta: repo, supplierDirectory: repo,
  });
  // Privacidad propia: aceptación, solicitud, cookies e incidente.
  await inTenant(async () => {
    must(await privacy.accept(ctx('owner'), {
      documentId: 'terms', version: '2026-12-15-borrador-1', kind: 'contractual',
    }));
    must(await privacy.createRequest(ctx('owner'), { type: 'access', details: 'Mi copia' }));
    must(await privacy.saveCookiePreferences(ctx('owner'), { action: 'reject_non_essential' }));
    must(await privacy.createIncident(ctx('owner'), { type: 'Prueba' }));
  });
  return { repo, privacy };
}

test('exportación completa: todos los módulos de la empresa con manifest', async () => {
  const { repo, privacy } = await setup();
  const data = must(await inTenant(() => privacy.exportData(ctx('admin')))) as any;
  assert.equal(data.exportVersion, 2);
  for (const key of EXPORT_DATA_SECTIONS) assert.ok(Array.isArray(data[key]), key);
  assert.equal(data.users[0].email, 'uno@bar.es');
  assert.equal(data.users[0].emailVerifiedAt, NOW);
  assert.equal(data.invitations[0].email, 'nueva@bar.es');
  assert.equal(data.locations[0].name, 'Local Centro');
  assert.equal(data.ingredientPriceHistory.length, 1);
  assert.equal(data.locationStock[0].stockBase, '5000');
  assert.equal(data.locationStock[0].minStockBase, '1000');
  // Ventas: activas y borradas suaves, correspondencias e historial.
  assert.equal(data.sales.length, 2);
  assert.equal(data.saleProductMappings.length, 1);
  assert.equal(data.saleHistory.length, 1);
  assert.equal(data.deposits[0].amount, '1800.10');
  assert.equal(data.deposits[0].supplierId, SUP_A, 'la exportación incluye el vínculo a proveedor');
  assert.ok(data.suppliers.some((x: any) => x.id === SUP_A), 'y el proveedor en su sección');
  assert.equal(data.reportSchedules[0].recipients[0], 'uno@bar.es');
  // Historial de informes: metadatos sí, snapshot no.
  assert.equal(data.reportRuns[0].locationName, 'Local Centro');
  assert.equal(data.reportRuns[0].report, undefined);
  assert.equal(data.importJobs.length, 1);
  assert.equal(data.importJobItems.length, 1);
  assert.equal(data.productCatalog.length, 1);
  assert.equal(data.importColumnMappings.length, 1);
  assert.equal(data.invoiceDrafts.length, 1);
  assert.equal(data.betaFeedback.length, 1);
  assert.equal(data.notifications.length, 1);
  assert.equal(data.legalAcceptances.length, 1);
  assert.equal(data.privacyRequests.length, 1);
  assert.ok(data.privacyRequestEvents.length >= 1);
  assert.equal(data.cookieConsents.length, 1);
  assert.equal(data.securityIncidents.length, 1);
  assert.equal(data.billing.trial.planId, 'profesional');
  assert.deepEqual(data.billing.events.map((e: any) => e.stripeEventId), ['evt_propia']);
  assert.equal(data.manifest.sections.sales, 2);
  assert.deepEqual(data.manifest.unavailableModules, []);
  assert.ok(data.manifest.excluded.length >= 5);
  repo.close();
});

test('exportación sin secretos ni datos de otra empresa', async () => {
  const { repo, privacy } = await setup();
  const data = must(await inTenant(() => privacy.exportData(ctx('owner'))));
  const serialized = JSON.stringify(data);
  for (const secret of [
    'SECRETO-HASH', 'SECRETO-TOKEN-INVITACION', 'SECRETO-HASH-CORREO',
    'sk_live_SECRETO123', 'passwordHash', 'tokenHash', 'emailHash',
    'FIANZA-DE-B', 'VENTA-DE-B', 'DE-OTRA-EMPRESA', 'evt_ajena',
    'SNAPSHOT-NO-EXPORTAR',
  ]) {
    assert.ok(!serialized.includes(secret), `no debe aparecer: ${secret}`);
  }
  assert.match(serialized, /\[redactado\]/);
  // La huella del fichero importado es metadato de trazabilidad, no credencial.
  assert.ok(serialized.includes('a'.repeat(64)));
  repo.close();
});

test('permisos: manager y employee no exportan', async () => {
  const { repo, privacy } = await setup();
  await inTenant(async () => {
    assert.equal((await privacy.exportData(ctx('manager'))).ok, false);
    assert.equal((await privacy.exportData(ctx('employee'))).ok, false);
    assert.equal((await privacy.exportData(ctx('admin'))).ok, true);
    assert.equal((await privacy.exportData(ctx('owner'))).ok, true);
  });
  repo.close();
});

test('ZIP con un CSV por sección y LEEME con exclusiones', async () => {
  const { repo, privacy } = await setup();
  const data = must(await inTenant(() => privacy.exportData(ctx('owner'))));
  const files = exportFiles(data);
  const names = files.map((f) => f.name);
  assert.ok(names.includes('brandium-export.json'));
  assert.ok(names.includes('LEEME.txt'));
  for (const section of Object.keys(EXPORT_CSV_SECTIONS)) {
    assert.ok(names.includes(`${section}.csv`), section);
  }
  const sales = files.find((f) => f.name === 'sales.csv')!;
  assert.match(sales.content, /Salmón a la plancha/);
  assert.ok(!sales.content.includes('sk_live'));
  const deposits = files.find((f) => f.name === 'deposits.csv')!;
  assert.match(deposits.content, /1800\.10/);
  assert.match(deposits.content, /supplierId/, 'el CSV de fianzas lleva la columna del vínculo');
  assert.ok(deposits.content.includes(SUP_A));
  const leeme = files.find((f) => f.name === 'LEEME.txt')!;
  assert.match(leeme.content, /Excluido:/);
  assert.match(leeme.content, /Hashes de contraseña/);
  repo.close();
});

test('scrubExportSecrets: claves de secreto/hash y valores con forma de clave', () => {
  const clean = scrubExportSecrets({
    passwordHash: 'x', token: 'y', apiKey: 'z', totpSecret: 't', nested: { tokenHash: 'h' },
    fileSha256: 'a'.repeat(64), note: 'clave whsec_test_ABC123 y $argon2id$v=19$abc$def',
    dedupeKey: 'k1', idempotencyKey: 'i1',
  }) as any;
  assert.deepEqual(Object.keys(clean).sort(), ['dedupeKey', 'fileSha256', 'idempotencyKey', 'nested', 'note']);
  assert.deepEqual(clean.nested, {});
  assert.ok(!/whsec|argon2/.test(clean.note));
});
