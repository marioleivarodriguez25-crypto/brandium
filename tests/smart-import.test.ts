import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { SqliteRepository, SCHEMA_VERSION } from '../src/data/sqlite.ts';
import { KitchenService } from '../src/services/kitchenService.ts';
import { PurchasingService } from '../src/services/purchasingService.ts';
import { SalesService } from '../src/services/salesService.ts';
import { SettingsService } from '../src/services/settingsService.ts';
import { FinanceService } from '../src/services/financeService.ts';
import { AuthService } from '../src/services/authService.ts';
import { AuditService } from '../src/services/auditService.ts';
import { BackupService } from '../src/services/backupService.ts';
import { createApp } from '../src/server/http.ts';
import { SmartImportService } from '../src/services/smartImportService.ts';
import type { InvoiceOcrProvider } from '../src/imports/ocr.ts';
import { PLANS } from '../src/shared/billing.ts';
import { DEFAULT_TENANT_ID, type TenantContext } from '../src/shared/tenancy.ts';
import { runWithTenant } from '../src/tenancy/context.ts';
import { requiredPermission } from '../src/server/permissions.ts';
import type { ServiceResult } from '../src/services/result.ts';
import { MemoryRepository } from '../demo/memoryRepository.ts';

/**
 * Importación Inteligente: Excel/CSV por tipo, proceso en 5 pasos con mapeo
 * de columnas y vista previa editable, detección inteligente, conversiones
 * de unidades sin peso↔volumen, trazabilidad/reversión, asistente inicial,
 * facturas/OCR honesto y aislamiento entre empresas.
 */

const NOW = '2026-12-17T12:00:00.000Z';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
function must<T>(r: ServiceResult<T>): T {
  assert.ok(r.ok, r.ok ? '' : `${r.status} ${r.error} ${JSON.stringify(r.items ?? [])}`);
  return r.value;
}
const ctx = (role: TenantContext['role'], tenantId = DEFAULT_TENANT_ID): TenantContext =>
  ({ tenantId, userId: 'user-1', role });
const inTenant = <T>(fn: () => Promise<T>, tenantId = DEFAULT_TENANT_ID) =>
  runWithTenant({ tenantId, userId: 'user-1', role: 'owner' }, fn);
const b64 = (content: string | Uint8Array): string =>
  Buffer.from(content).toString('base64');

function setup(ocrProvider?: InvoiceOcrProvider) {
  const repo = new SqliteRepository(':memory:');
  void repo.createTenant({
    id: TENANT_B, name: 'Bar Dos', legalName: null, status: 'active', config: {},
    createdAt: NOW, updatedAt: NOW,
  });
  for (const id of ['user-1', 'user-2']) {
    void repo.createUser({
      id, email: `${id}@bar.es`, name: id, role: 'owner', passwordHash: 'fast:x', active: true,
      emailVerifiedAt: NOW, createdAt: NOW, updatedAt: NOW, lastLoginAt: null,
    }, { skipMembership: true });
  }
  const kitchen = new KitchenService({ repo, now: () => new Date(NOW) });
  const purchasing = new PurchasingService({ repo, now: () => new Date(NOW) });
  const sales = new SalesService({ sales: repo, repo, kitchen, now: () => new Date(NOW) });
  const settings = new SettingsService(repo, () => new Date(NOW));
  const smart = new SmartImportService({
    repo, store: repo, salesStore: repo, sales, kitchen, purchasing, settings,
    ocrProvider, now: () => new Date(NOW),
  });
  return { repo, kitchen, purchasing, sales, settings, smart };
}

async function importCsv(
  smart: SmartImportService, kind: string, content: string,
  extra: Record<string, unknown> = {},
) {
  const preview = must(await smart.preview(ctx('manager'), {
    kind, filename: `${kind}.csv`, format: 'csv', content, ...extra,
  }));
  const confirmed = must(await smart.confirm(ctx('manager'), {
    kind, filename: preview.filename, format: preview.format,
    fileSha256: preview.fileSha256, columnMapping: preview.columnMapping,
    duplicateMode: preview.duplicateMode,
    rows: preview.rows.map((r) => ({ row: r.row, include: r.action !== 'skip', values: r.values })),
  }));
  return { preview, confirmed };
}

/** XLSX mínimo con deflate real, como el que genera Excel. */
function makeXlsx(headers: string[], rows: string[][]): Uint8Array {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const col = (i: number) => String.fromCharCode(65 + i);
  const sheetRows = [headers, ...rows].map((cells, r) =>
    `<row r="${r + 1}">${cells.map((c, i) =>
      `<c r="${col(i)}${r + 1}" t="inlineStr"><is><t>${esc(c)}</t></is></c>`).join('')}</row>`).join('');
  const files: Array<[string, string]> = [
    ['[Content_Types].xml', '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>'],
    ['_rels/.rels', '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'],
    ['xl/workbook.xml', '<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Datos" sheetId="1" r:id="rId1"/></sheets></workbook>'],
    ['xl/_rels/workbook.xml.rels', '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'],
    ['xl/worksheets/sheet1.xml', `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheetRows}</sheetData></worksheet>`],
  ];
  const chunks: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of files) {
    const nameBytes = Buffer.from(name);
    const raw = Buffer.from(content);
    const compressed = deflateRawSync(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    chunks.push(local, nameBytes, compressed);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(compressed.length, 20);
    entry.writeUInt32LE(raw.length, 24);
    entry.writeUInt16LE(nameBytes.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, nameBytes);
    offset += local.length + nameBytes.length + compressed.length;
  }
  const centralSize = central.reduce((n, c) => n + c.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, ...central, end]);
}

test('esquema v11, entitlement disponible y OCR sigue sin venderse como terminado', () => {
  assert.equal(SCHEMA_VERSION, 11);
  for (const plan of Object.values(PLANS)) {
    assert.equal(plan.entitlements.smartImport.included, true);
    assert.equal(plan.entitlements.smartImport.available, true);
    assert.equal(plan.entitlements.ocr.available, false);
  }
  assert.equal(requiredPermission('GET', '/api/import'), 'business:read');
  assert.equal(requiredPermission('GET', '/api/import/templates/ingredients.csv'), 'business:read');
  assert.equal(requiredPermission('POST', '/api/import/preview'), 'business:write');
  assert.equal(requiredPermission('POST', '/api/import/confirm'), 'business:write');
  assert.equal(requiredPermission('POST', '/api/import/jobs/x/revert'), 'business:write');
  assert.equal(requiredPermission('POST', '/api/import/invoices'), 'business:write');
});

test('migración SQLite v10→v11 con copia previa y datos intactos', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'brandium-import-'));
  const path = join(dir, 'brandium.db');
  try {
    const first = new SqliteRepository(path);
    await inTenant(async () => {
      await first.createIngredient({
        id: '11111111-1111-4111-8111-111111111111', name: 'Tomate', category: 'Verdura',
        supplier: null, supplierId: null, purchasePrice: '2', purchaseQuantity: '1',
        purchaseUnit: 'kg', consumptionUnit: 'kg', wastePct: '0', priceUpdatedAt: NOW,
        stockBase: '0', minStockBase: '0', isDemo: false, createdAt: NOW, updatedAt: NOW,
      });
    });
    first.close();
    const raw = new DatabaseSync(path);
    raw.exec(`DROP TABLE invoice_drafts; DROP TABLE import_column_mappings;
      DROP TABLE product_catalog; DROP TABLE import_job_items; DROP TABLE import_jobs;
      PRAGMA user_version = 10;`);
    raw.close();
    const upgraded = new SqliteRepository(path);
    assert.equal(upgraded.schemaVersion(), 11);
    assert.ok(readdirSync(dir).some((f) => f.includes('.pre-v11-') && f.endsWith('.bak')));
    await inTenant(async () => {
      assert.equal((await upgraded.listIngredients()).length, 1);
      assert.deepEqual(await upgraded.listImportJobs(), []);
      assert.deepEqual(await upgraded.listProducts(), []);
    });
    upgraded.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plantillas CSV/XLSX para los 7 tipos y Excel válido importable', async () => {
  const { repo, smart } = setup();
  await inTenant(async () => {
    const overview = must(await smart.overview(ctx('employee')));
    assert.equal(overview.definitions.length, 7);
    for (const def of overview.definitions) {
      const csv = smart.templateCsv(def.kind);
      assert.ok(csv.startsWith('﻿'), def.kind);
      assert.ok(csv.includes(def.fields[0]!.header), def.kind);
      const xlsx = smart.templateXlsx(def.kind);
      assert.equal(xlsx[0], 0x50);
      assert.equal(xlsx[1], 0x4b);
      const preview = must(await smart.preview(ctx('manager'), {
        kind: def.kind, filename: `${def.kind}.xlsx`, format: 'xlsx',
        contentBase64: b64(xlsx),
      }));
      assert.equal(preview.total, 1, def.kind);
    }
    // Excel real con deflate: proveedores.
    const xlsx = makeXlsx(
      ['proveedor', 'correo', 'activo'],
      [['Frutas Pepe', 'pedidos@frutaspepe.example', 'sí'], ['Aceites del Sur', '', 'sí']],
    );
    const preview = must(await smart.preview(ctx('manager'), {
      kind: 'suppliers', filename: 'proveedores.xlsx', format: 'xlsx',
      contentBase64: b64(xlsx),
    }));
    assert.equal(preview.valid, 2);
    assert.equal(preview.unknownColumns.length, 0);
    const confirmed = must(await smart.confirm(ctx('manager'), {
      kind: 'suppliers', filename: preview.filename, format: 'xlsx',
      fileSha256: preview.fileSha256, columnMapping: preview.columnMapping,
      rows: preview.rows.map((r) => ({ row: r.row, include: true, values: r.values })),
    }));
    assert.equal(confirmed.imported, 2);
    assert.equal((await repo.listSuppliers()).length, 2);
  });
  repo.close();
});

test('flujo completo: proveedores → ingredientes → recetas → productos → precios → stock → ventas', async () => {
  const { repo, kitchen, settings, smart } = setup();
  await inTenant(async () => {
    const current = await settings.get();
    must(await settings.update({ ...current, businessName: 'Casa Lola' }));
    await importCsv(smart, 'suppliers',
      'proveedor;cif_nif;correo\nFrutas Pepe;B12345678;pedidos@frutaspepe.example\n');
    await importCsv(smart, 'ingredients', [
      'ingrediente;categoria;proveedor;precio_compra_sin_iva;cantidad_compra;unidad_compra;unidad_consumo;merma_pct',
      'Tomate;Verdura;Frutas Pepe;2,40;1;kg;g;10',
      'Aceite de oliva;Aceites;;6,40;1;l;ml;0',
      'Huevos;Huevos;;2,60;1;docena;ud;0',
    ].join('\n'));
    const ingredients = await repo.listIngredients();
    assert.equal(ingredients.length, 3);
    assert.ok(ingredients.find((i) => i.name === 'Tomate')?.supplierId);

    const recipes = await importCsv(smart, 'recipes', [
      'plato;categoria;raciones;iva_pct;precio_venta_con_iva;descripcion;food_cost_objetivo_pct;ingrediente;cantidad;unidad',
      'Ensalada de tomate;Entrantes;1;10;8,50;;30;Tomate;180;g',
      'Ensalada de tomate;Entrantes;1;10;8,50;;30;Aceite de oliva;15;ml',
      'Ensalada de tomate;Entrantes;1;10;8,50;;30;Huevos;1;ud',
    ].join('\n'));
    assert.equal(recipes.preview.valid, 3);
    const recipeList = await kitchen.listRecipes();
    assert.equal(recipeList.length, 1);
    assert.equal(recipeList[0]?.lines.length, 3);
    assert.ok(Number(recipeList[0]?.costPerServing) > 0);

    await importCsv(smart, 'products',
      'producto;categoria;precio_venta_con_iva;iva_pct;receta;activo\nENSALADA TOMATE;Entrantes;8,50;10;Ensalada de tomate;sí\n');
    const products = await repo.listProducts();
    assert.equal(products.length, 1);
    assert.equal(products[0]?.recipeId, recipeList[0]?.id);
    assert.equal((await repo.listMappings()).length, 1);

    await importCsv(smart, 'purchase-prices',
      'ingrediente;proveedor;precio_compra_sin_iva;cantidad_compra;unidad_compra\nTomate;Frutas Pepe;2,64;1;kg\n');
    const tomato = (await repo.listIngredients()).find((i) => i.name === 'Tomate')!;
    assert.equal(tomato.purchasePrice, '2.64');
    assert.equal((await repo.listPriceHistory(tomato.id)).length, 2);

    await importCsv(smart, 'initial-stock', [
      'ingrediente;cantidad;unidad;modo;stock_minimo;unidad_stock_minimo',
      'Tomate;12;kg;fijar;3;kg',
      'Aceite de oliva;5000;ml;fijar;2;l',
      'Huevos;10;docena;fijar;24;ud',
    ].join('\n'));
    const stocked = await repo.listIngredients();
    assert.equal(stocked.find((i) => i.name === 'Tomate')?.stockBase, '12000');
    assert.equal(stocked.find((i) => i.name === 'Aceite de oliva')?.stockBase, '5000');
    assert.equal(stocked.find((i) => i.name === 'Huevos')?.stockBase, '120');
    assert.equal(stocked.find((i) => i.name === 'Huevos')?.minStockBase, '24');
    assert.equal((await repo.listMovements()).length, 3);

    const sales = await importCsv(smart, 'sales', [
      'fecha;producto;unidades;precio;iva_pct;descuento_pct;tipo;id_externo;receta',
      '2026-12-10;ENSALADA TOMATE;12;8,50;10;0;venta;TPV-1;Ensalada de tomate',
      '2026-12-11;ENSALADA TOMATE;1;8,50;10;0;devolucion;TPV-2;Ensalada de tomate',
    ].join('\n'));
    assert.equal(sales.confirmed.imported, 2);
    const saleRecords = await repo.listSales();
    assert.equal(saleRecords.length, 2);
    assert.ok(saleRecords.every((s) => s.recipeId === recipeList[0]?.id));
    assert.ok(saleRecords.every((s) => s.costPerServingSnapshot !== null));

    const overview = must(await smart.overview(ctx('manager')));
    assert.equal(overview.setup.progressPct, 100);
    assert.equal(overview.setup.targetMinutes, 20);
    assert.equal(overview.jobs.filter((j) => j.status === 'completed').length, 7);
  });
  repo.close();
});

test('detección: columnas desconocidas, mapeo del usuario recordado y obligatorios ausentes', async () => {
  const { repo, smart } = setup();
  await inTenant(async () => {
    const content = 'Mi proveedor;Columna rara;Mail\nFrutas Pepe;xyz;pepe@example.com\n';
    const preview = must(await smart.preview(ctx('manager'), {
      kind: 'suppliers', filename: 'p.csv', format: 'csv', content,
    }));
    assert.ok(preview.unknownColumns.includes('Mi proveedor'));
    assert.ok(preview.unknownColumns.includes('Columna rara'));
    assert.deepEqual(preview.unmappedRequiredFields, ['Nombre comercial']);
    assert.equal(preview.rows[0]?.status, 'error');

    const remapped = must(await smart.preview(ctx('manager'), {
      kind: 'suppliers', filename: 'p.csv', format: 'csv', content,
      columnMapping: { 'Mi proveedor': 'name', 'Columna rara': null, Mail: 'email' },
    }));
    assert.equal(remapped.valid, 1);
    must(await smart.confirm(ctx('manager'), {
      kind: 'suppliers', filename: 'p.csv', format: 'csv',
      columnMapping: remapped.columnMapping,
      rows: remapped.rows.map((r) => ({ row: r.row, include: true, values: r.values })),
    }));
    // La correspondencia queda recordada para la próxima vez.
    const again = must(await smart.preview(ctx('manager'), {
      kind: 'suppliers', filename: 'p2.csv', format: 'csv',
      content: 'Mi proveedor;Mail\nAceites del Sur;aceites@example.com\n',
    }));
    assert.equal(again.columnMapping['Mi proveedor'], 'name');
    assert.equal(again.valid, 1);
  });
  repo.close();
});

test('detección: duplicados en fichero y existentes, omitir o actualizar', async () => {
  const { repo, smart } = setup();
  await inTenant(async () => {
    const content = [
      'ingrediente;categoria;precio_compra_sin_iva;cantidad_compra;unidad_compra;unidad_consumo',
      'Tomate;Verdura;2,40;1;kg;g',
      'tomate;Verdura;2,50;1;kg;g',
    ].join('\n');
    const preview = must(await smart.preview(ctx('manager'), {
      kind: 'ingredients', filename: 'i.csv', format: 'csv', content,
    }));
    assert.equal(preview.duplicates, 1);
    assert.match(preview.rows[1]!.errors.join(' '), /Repetido en el fichero/);
    await importCsv(smart, 'ingredients', content);

    const again = 'ingrediente;categoria;precio_compra_sin_iva;cantidad_compra;unidad_compra;unidad_consumo\nTomate;Verdura;3,00;1;kg;g\n';
    const skipPreview = must(await smart.preview(ctx('manager'), {
      kind: 'ingredients', filename: 'i.csv', format: 'csv', content: again,
    }));
    assert.equal(skipPreview.rows[0]?.status, 'duplicate');
    assert.equal(skipPreview.rows[0]?.action, 'skip');

    const update = await importCsv(smart, 'ingredients', again, { duplicateMode: 'update' });
    assert.equal(update.preview.rows[0]?.action, 'update');
    const tomato = (await repo.listIngredients())[0]!;
    assert.equal(tomato.purchasePrice, '3');
    assert.equal((await repo.listIngredients()).length, 1);
  });
  repo.close();
});

test('detección: unidades incorrectas, precios negativos, recetas incompletas y corrección editable', async () => {
  const { repo, smart } = setup();
  await inTenant(async () => {
    const bad = must(await smart.preview(ctx('manager'), {
      kind: 'ingredients', filename: 'i.csv', format: 'csv',
      content: [
        'ingrediente;categoria;precio_compra_sin_iva;cantidad_compra;unidad_compra;unidad_consumo',
        'Leche;Lácteos;-1;1;l;g',
        'Pan;Panadería;1;1;parsecs;ud',
        ';Sin nombre;1;1;kg;g',
      ].join('\n'),
    }));
    assert.equal(bad.errors, 3);
    assert.match(bad.rows[0]!.errors.join(' '), /no puede ser menor que 0/);
    assert.match(bad.rows[0]!.errors.join(' '), /peso↔volumen/);
    assert.match(bad.rows[1]!.errors.join(' '), /no es válida/);
    assert.match(bad.rows[2]!.errors.join(' '), /Falta ingrediente/);

    // Confirmar con errores no inserta nada y deja trabajo fallido trazable.
    const confirmBad = await smart.confirm(ctx('manager'), {
      kind: 'ingredients', filename: 'i.csv', format: 'csv',
      rows: bad.rows.map((r) => ({ row: r.row, include: true, values: r.values })),
    });
    assert.equal(confirmBad.ok, false);
    assert.equal((await repo.listIngredients()).length, 0);
    assert.equal((await repo.listImportJobs())[0]?.status, 'failed');

    // Corrección en la vista previa editable + revalidación.
    const fixedRows = bad.rows.map((r) => ({ row: r.row, include: true, values: { ...r.values } }));
    fixedRows[0]!.values = {
      name: 'Leche', category: 'Lácteos', supplierName: '', purchasePrice: '1,10',
      purchaseQuantity: '1', purchaseUnit: 'l', consumptionUnit: 'ml', wastePct: '0',
    };
    fixedRows[1]!.values.purchaseUnit = 'ud';
    fixedRows[2]!.values.name = 'Harina';
    const revalidated = must(await smart.validateEdited(ctx('manager'), {
      kind: 'ingredients', rows: fixedRows,
    }));
    assert.ok(revalidated.rows.every((r) => r.status !== 'error'));
    must(await smart.confirm(ctx('manager'), {
      kind: 'ingredients', filename: 'i.csv', format: 'csv', rows: fixedRows,
    }));
    assert.equal((await repo.listIngredients()).length, 3);

    const incomplete = must(await smart.preview(ctx('manager'), {
      kind: 'recipes', filename: 'r.csv', format: 'csv',
      content: [
        'plato;categoria;raciones;iva_pct;precio_venta_con_iva;ingrediente;cantidad;unidad',
        'Sopa;Entrantes;1;10;6;Ingrediente fantasma;100;g',
        'Sopa;Entrantes;2;10;6;Leche;100;g',
        'Sopa;Entrantes;1;10;6;Leche;50;ml',
      ].join('\n'),
    }));
    assert.equal(incomplete.errors, 3);
    assert.match(incomplete.rows[0]!.errors.join(' '), /Receta incompleta/);
    assert.match(incomplete.rows[1]!.errors.join(' '), /contradictoria|repetido/);
    assert.match(incomplete.rows[2]!.errors.join(' '), /repetido/);
  });
  repo.close();
});

test('archivos vacíos, demasiado grandes, formato falso y binario disfrazado', async () => {
  const { repo, smart } = setup();
  await inTenant(async () => {
    for (const input of [
      { kind: 'suppliers', filename: 'vacio.csv', format: 'csv', content: '   \n' },
      { kind: 'suppliers', filename: 'solo-cabecera.csv', format: 'csv', content: 'proveedor\n' },
      { kind: 'suppliers', filename: 'falso.xlsx', format: 'xlsx', content: 'proveedor\nX\n' },
      { kind: 'suppliers', filename: 'malo.exe', format: 'csv', content: 'proveedor\nX\n' },
    ]) {
      const result = await smart.preview(ctx('manager'), input);
      assert.equal(result.ok, false, JSON.stringify(input));
    }
    const big = `proveedor\n${'X'.repeat(2 * 1024 * 1024)}\n`;
    const tooBig = await smart.preview(ctx('manager'), {
      kind: 'suppliers', filename: 'grande.csv', format: 'csv', content: big,
    });
    assert.equal(tooBig.ok, false);
    if (!tooBig.ok) assert.match(tooBig.error, /supera el límite/);
    const binary = await smart.preview(ctx('manager'), {
      kind: 'suppliers', filename: 'binario.csv', format: 'csv',
      contentBase64: b64(new Uint8Array([0x70, 0x00, 0x01, 0x02])),
    });
    assert.equal(binary.ok, false);
    assert.equal((await repo.listSuppliers()).length, 0);
  });
  repo.close();
});

test('fallo durante la importación: reversión total y trabajo fallido registrado', async () => {
  const { repo, smart } = setup();
  await inTenant(async () => {
    const original = repo.createIngredient.bind(repo);
    let calls = 0;
    repo.createIngredient = async (ingredient) => {
      calls++;
      if (calls === 2) throw new Error('fallo simulado de base de datos');
      return original(ingredient);
    };
    const preview = must(await smart.preview(ctx('manager'), {
      kind: 'ingredients', filename: 'i.csv', format: 'csv',
      content: [
        'ingrediente;categoria;precio_compra_sin_iva;cantidad_compra;unidad_compra;unidad_consumo',
        'Tomate;Verdura;2,40;1;kg;g',
        'Cebolla;Verdura;1,20;1;kg;g',
      ].join('\n'),
    }));
    const result = await smart.confirm(ctx('manager'), {
      kind: 'ingredients', filename: 'i.csv', format: 'csv',
      rows: preview.rows.map((r) => ({ row: r.row, include: true, values: r.values })),
    });
    assert.equal(result.ok, false);
    assert.equal((await repo.listIngredients()).length, 0, 'nada a medias');
    const jobs = await repo.listImportJobs();
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0]?.status, 'failed');
    assert.match(jobs[0]?.errorMessage ?? '', /revirtió entera/);
  });
  repo.close();
});

test('reversión de importaciones completadas: crear, precios, stock y ventas', async () => {
  const { repo, smart } = setup();
  await inTenant(async () => {
    const suppliers = await importCsv(smart, 'suppliers', 'proveedor\nFrutas Pepe\n');
    must(await smart.revert(ctx('manager'), suppliers.confirmed.job.id));
    assert.equal((await repo.listSuppliers()).length, 0);
    assert.equal((await repo.getImportJob(suppliers.confirmed.job.id))?.status, 'reverted');
    const again = await smart.revert(ctx('manager'), suppliers.confirmed.job.id);
    assert.equal(again.ok, false);

    await importCsv(smart, 'ingredients',
      'ingrediente;categoria;precio_compra_sin_iva;cantidad_compra;unidad_compra;unidad_consumo\nTomate;Verdura;2,40;1;kg;g\n');
    const prices = await importCsv(smart, 'purchase-prices',
      'ingrediente;precio_compra_sin_iva;cantidad_compra;unidad_compra\nTomate;3,00;1;kg\n');
    assert.equal((await repo.listIngredients())[0]?.purchasePrice, '3');
    must(await smart.revert(ctx('manager'), prices.confirmed.job.id));
    assert.equal((await repo.listIngredients())[0]?.purchasePrice, '2.4');

    const stock = await importCsv(smart, 'initial-stock',
      'ingrediente;cantidad;unidad;modo;stock_minimo\nTomate;12;kg;fijar;3\n');
    assert.equal((await repo.listIngredients())[0]?.stockBase, '12000');
    must(await smart.revert(ctx('manager'), stock.confirmed.job.id));
    const reverted = (await repo.listIngredients())[0]!;
    assert.equal(reverted.stockBase, '0');
    assert.equal(reverted.minStockBase, '0');
    assert.equal((await repo.listMovements()).length, 2, 'movimiento y contramovimiento');

    const sales = await importCsv(smart, 'sales',
      'fecha;producto;unidades;precio;id_externo\n2026-12-10;Tomate frito;5;6,50;TPV-9\n');
    assert.equal((await repo.listSales()).length, 1);
    must(await smart.revert(ctx('manager'), sales.confirmed.job.id));
    assert.equal((await repo.listSales()).length, 0);
    assert.equal((await repo.listSales({ includeDeleted: true })).length, 1);
  });
  repo.close();
});

test('reversión bloqueada si los datos cambiaron después', async () => {
  const { repo, kitchen, smart } = setup();
  await inTenant(async () => {
    await importCsv(smart, 'ingredients',
      'ingrediente;categoria;precio_compra_sin_iva;cantidad_compra;unidad_compra;unidad_consumo\nTomate;Verdura;2,40;1;kg;g\n');
    const prices = await importCsv(smart, 'purchase-prices',
      'ingrediente;precio_compra_sin_iva;cantidad_compra;unidad_compra\nTomate;3,00;1;kg\n');
    const tomato = (await repo.listIngredients())[0]!;
    must(await kitchen.updateIngredient(tomato.id, {
      name: tomato.name, category: tomato.category, supplier: null, supplierId: null,
      purchasePrice: '3.50', purchaseQuantity: '1', purchaseUnit: 'kg',
      consumptionUnit: 'g', wastePct: '0',
    }));
    const result = await smart.revert(ctx('manager'), prices.confirmed.job.id);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.status, 409);
    assert.equal((await repo.listIngredients())[0]?.purchasePrice, '3.5');
  });
  repo.close();
});

test('aislamiento entre empresas y permisos por rol', async () => {
  const { repo, smart } = setup();
  await inTenant(async () => {
    await importCsv(smart, 'suppliers', 'proveedor\nFrutas Pepe\n');
    await importCsv(smart, 'products', 'producto;precio_venta_con_iva\nENSALADA;8,50\n');
  });
  await inTenant(async () => {
    const overview = must(await smart.overview(ctx('manager', TENANT_B)));
    assert.equal(overview.counts.suppliers, 0);
    assert.equal(overview.counts.products, 0);
    assert.equal(overview.jobs.length, 0);
    assert.deepEqual(await repo.listSuppliers(), []);
    assert.deepEqual(await repo.listProducts(), []);
    // La empresa B puede importar el mismo nombre sin chocar con A.
    const preview = must(await smart.preview(ctx('manager', TENANT_B), {
      kind: 'suppliers', filename: 'p.csv', format: 'csv', content: 'proveedor\nFrutas Pepe\n',
    }));
    assert.equal(preview.valid, 1);
  }, TENANT_B);
  await inTenant(async () => {
    assert.equal((await repo.listSuppliers()).length, 1);
    const denied = await smart.preview(ctx('employee'), {
      kind: 'suppliers', filename: 'p.csv', format: 'csv', content: 'proveedor\nX\n',
    });
    assert.equal(denied.ok, false);
    if (!denied.ok) assert.equal(denied.status, 403);
    assert.ok((await smart.overview(ctx('employee'))).ok);
  });
  repo.close();
});

test('ventas históricas reutilizan anti-duplicados de Brandium Sales', async () => {
  const { repo, smart } = setup();
  await inTenant(async () => {
    const content = 'fecha;producto;unidades;precio;id_externo\n2026-12-10;Café solo;20;1,65;TPV-1\n';
    await importCsv(smart, 'sales', content);
    const preview = must(await smart.preview(ctx('manager'), {
      kind: 'sales', filename: 'v.csv', format: 'csv', content,
    }));
    assert.equal(preview.duplicates, 1);
    assert.match(preview.rows[0]!.errors.join(' '), /Duplicada/);
    assert.equal((await repo.listSales()).length, 1);
  });
  repo.close();
});

test('facturas sin OCR: estado honesto, sin extracción simulada y sin tocar precios', async () => {
  const { repo, smart } = setup();
  await inTenant(async () => {
    const overview = must(await smart.overview(ctx('manager')));
    assert.equal(overview.ocr.configured, false);
    assert.match(overview.ocr.message, /OCR no configurado/);
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]);
    const uploaded = must(await smart.uploadInvoice(ctx('manager'), {
      filename: 'factura.jpg', mimeType: 'image/jpeg', contentBase64: b64(jpeg),
    }));
    assert.equal(uploaded.invoice.status, 'ocr_not_configured');
    assert.equal(uploaded.invoice.extraction, null);
    const review = await smart.reviewInvoice(ctx('manager'), uploaded.invoice.id, { reviewed: { lines: [] } });
    assert.equal(review.ok, false);
    const confirm = await smart.confirmInvoice(ctx('manager'), uploaded.invoice.id, { applyPrices: true });
    assert.equal(confirm.ok, false);
    const fake = await smart.uploadInvoice(ctx('manager'), {
      filename: 'factura.jpg', mimeType: 'image/jpeg', contentBase64: b64('esto no es una foto'),
    });
    assert.equal(fake.ok, false);
  });
  repo.close();
});

test('facturas con proveedor OCR inyectado: revisión humana y precios solo al confirmar', async () => {
  const provider: InvoiceOcrProvider = {
    name: 'proveedor-de-prueba',
    extract: async () => ({
      supplierName: 'Frutas Pepe', supplierTaxId: 'B12345678',
      invoiceDate: '2026-12-15', documentNumber: 'FAC-1', currency: 'EUR',
      subtotalNet: '30', taxTotal: '3', totalGross: '33',
      lines: [{
        description: 'Tomate', quantity: '10', unit: 'kg', unitPriceNet: '3',
        vatRatePct: '10', lineTotalNet: '30', ingredientId: null, ingredientName: null,
      }],
      warnings: [],
    }),
  };
  const { repo, smart } = setup(provider);
  await inTenant(async () => {
    await importCsv(smart, 'ingredients',
      'ingrediente;categoria;precio_compra_sin_iva;cantidad_compra;unidad_compra;unidad_consumo\nTomate;Verdura;2,40;1;kg;g\n');
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]);
    const uploaded = must(await smart.uploadInvoice(ctx('manager'), {
      filename: 'factura.jpg', mimeType: 'image/jpeg', contentBase64: b64(jpeg),
    }));
    assert.equal(uploaded.invoice.status, 'extracted');
    assert.equal(uploaded.invoice.extraction?.lines[0]?.ingredientName, 'Tomate');
    // Sin revisión guardada no se confirma; sin confirmar no cambia el precio.
    const early = await smart.confirmInvoice(ctx('manager'), uploaded.invoice.id, { applyPrices: true });
    assert.equal(early.ok, false);
    assert.equal((await repo.listIngredients())[0]?.purchasePrice, '2.4');

    const reviewed = must(await smart.reviewInvoice(ctx('manager'), uploaded.invoice.id, {
      reviewed: uploaded.invoice.extraction,
    }));
    assert.equal(reviewed.invoice.status, 'reviewed');
    assert.equal((await repo.listIngredients())[0]?.purchasePrice, '2.4');

    const confirmed = must(await smart.confirmInvoice(ctx('manager'), uploaded.invoice.id, {
      applyPrices: true, createSupplier: true,
    }));
    assert.equal(confirmed.invoice.status, 'confirmed');
    const tomato = (await repo.listIngredients())[0]!;
    assert.equal(tomato.purchasePrice, '30');
    assert.equal(tomato.purchaseQuantity, '10');
    assert.equal((await repo.listSuppliers()).length, 1);
    // La confirmación queda trazada y es reversible.
    must(await smart.revert(ctx('manager'), confirmed.job.id));
    assert.equal((await repo.listIngredients())[0]?.purchasePrice, '2.4');
  });
  repo.close();
});

test('memoria demo: importación y aislamiento por empresa', async () => {
  const repo = new MemoryRepository();
  const kitchen = new KitchenService({ repo, now: () => new Date(NOW) });
  const purchasing = new PurchasingService({ repo, now: () => new Date(NOW) });
  const sales = new SalesService({ sales: repo, repo, kitchen, now: () => new Date(NOW) });
  const settings = new SettingsService(repo, () => new Date(NOW));
  const smart = new SmartImportService({
    repo, store: repo, salesStore: repo, sales, kitchen, purchasing, settings,
    now: () => new Date(NOW),
  });
  await inTenant(async () => {
    await importCsv(smart, 'suppliers', 'proveedor\nFrutas Pepe\n');
    assert.equal((await repo.listSuppliers()).length, 1);
    assert.equal((await repo.listImportJobs()).length, 1);
  });
  await inTenant(async () => {
    assert.equal((await repo.listSuppliers()).length, 0);
    assert.equal((await repo.listImportJobs()).length, 0);
  }, TENANT_B);
  assert.equal(repo.schemaVersion(), 11);
});

test('HTTP importación: sesión, plantilla, preview/confirm y factura sin OCR', async () => {
  const repo = new SqliteRepository(':memory:');
  const kitchen = new KitchenService({ repo, now: () => new Date(NOW) });
  const purchasing = new PurchasingService({ repo, now: () => new Date(NOW) });
  const finance = new FinanceService({ repo });
  const sales = new SalesService({ sales: repo, repo, kitchen, now: () => new Date(NOW) });
  const settings = new SettingsService(repo, () => new Date(NOW));
  const smart = new SmartImportService({
    repo, store: repo, salesStore: repo, sales, kitchen, purchasing, settings,
    now: () => new Date(NOW),
  });
  const auth = new AuthService({
    store: repo,
    hash: async (password) => `fast:${password}`,
    verify: async (password, hash) => hash === `fast:${password}`,
  });
  const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'web');
  const server: Server = createApp(kitchen, webRoot, purchasing, finance, undefined, undefined, {
    auth, settings, audit: new AuditService(repo), backup: new BackupService({ store: repo, dbPath: ':memory:' }), sales, smartImport: smart,
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    assert.equal((await fetch(`${base}/api/import`)).status, 401);
    const setupRes = await fetch(`${base}/api/auth/setup`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Piloto', email: 'piloto@bar.es', password: 'Clave-segura-2026', businessName: 'Bar Piloto' }),
    });
    assert.ok([200, 201].includes(setupRes.status), `setup ${setupRes.status} ${await setupRes.clone().text()}`);
    const cookies = setupRes.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    const csrf = /brandium_csrf=([^;]+)/.exec(cookies)?.[1] ?? '';
    const headers = { 'content-type': 'application/json', cookie: cookies, 'x-csrf-token': decodeURIComponent(csrf) };

    const overview = await (await fetch(`${base}/api/import`, { headers })).json() as {
      definitions: unknown[]; ocr: { configured: boolean };
    };
    assert.equal(overview.definitions.length, 7);
    assert.equal(overview.ocr.configured, false);

    const template = await fetch(`${base}/api/import/templates/ingredients.csv`, { headers });
    assert.equal(template.status, 200);
    assert.match(await template.text(), /ingrediente/);

    const previewRes = await fetch(`${base}/api/import/preview`, {
      method: 'POST', headers,
      body: JSON.stringify({
        kind: 'suppliers', filename: 'proveedores.csv', format: 'csv',
        content: 'proveedor\nFrutas Pepe\n',
      }),
    });
    assert.equal(previewRes.status, 200);
    const preview = await previewRes.json() as { rows: Array<{ row: number; values: Record<string, string> }> };
    const confirmRes = await fetch(`${base}/api/import/confirm`, {
      method: 'POST', headers,
      body: JSON.stringify({
        kind: 'suppliers', filename: 'proveedores.csv', format: 'csv',
        rows: preview.rows.map((r) => ({ row: r.row, include: true, values: r.values })),
      }),
    });
    assert.equal(confirmRes.status, 201);

    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]);
    const invoiceRes = await fetch(`${base}/api/import/invoices`, {
      method: 'POST', headers,
      body: JSON.stringify({
        filename: 'factura.jpg', mimeType: 'image/jpeg',
        contentBase64: Buffer.from(jpeg).toString('base64'),
      }),
    });
    assert.equal(invoiceRes.status, 201);
    const invoice = await invoiceRes.json() as { invoice: { status: string; extraction: unknown } };
    assert.equal(invoice.invoice.status, 'ocr_not_configured');
    assert.equal(invoice.invoice.extraction, null);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    repo.close();
  }
});
