import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { SqliteRepository } from '../src/data/sqlite.ts';
import { KitchenService } from '../src/services/kitchenService.ts';
import { PurchasingService } from '../src/services/purchasingService.ts';
import { FinanceService } from '../src/services/financeService.ts';
import { ReportsService, REPORT_IDS, type Report } from '../src/services/reportsService.ts';
import { reportToCsv } from '../src/services/reportCsv.ts';
import type { ServiceResult } from '../src/services/result.ts';
import { createApp } from '../src/server/http.ts';

function must<T>(r: ServiceResult<T>): T {
  assert.ok(r.ok, r.ok ? '' : `${r.status} ${r.error}`);
  return r.value;
}

function setup() {
  const repo = new SqliteRepository(':memory:');
  const now = () => new Date('2026-12-06T22:30:00.000Z');
  const kitchen = new KitchenService({ repo, now });
  const purchasing = new PurchasingService({ repo, now });
  const finance = new FinanceService({ repo, now });
  return { repo, kitchen, purchasing, finance, reports: new ReportsService({ kitchen, purchasing, finance, now }) };
}

async function seed(c: ReturnType<typeof setup>) {
  must(await c.kitchen.loadDemoData());
  const ing = (await c.repo.listIngredients())[0]!;
  const sup = must(await c.purchasing.createSupplier({ name: 'Frutas; "Pepe"', active: true }));
  const mk = async (date: string, doc: string, mode: 'pending' | 'received') => {
    const p = must(await c.purchasing.createPurchase({
      idempotencyKey: `rep-${doc}-abcdefgh`, supplierId: sup.id, date, documentNumber: doc, notes: '',
      lines: [{ ingredientId: ing.id, quantity: '10', unit: ing.purchaseUnit, unitPrice: '2.5', discountPct: '0', vatPct: '10' }],
    })).purchase;
    if (mode === 'received') must(await c.purchasing.receivePurchase(p.id, { idempotencyKey: `rep-r-${doc}-abcdefgh` }));
  };
  await mk('2026-12-03', 'R-1', 'received');
  await mk('2026-12-04', 'R-2', 'pending');
  await mk('2026-11-03', 'R-0', 'received');
  must(await c.finance.createEntry({ kind: 'income', date: '2026-12-02', category: 'Ventas en sala', description: '=SUMA(A1:A2)', net: '1000', vatPct: '10', paymentMethod: 'card', notes: '' }));
  must(await c.finance.createEntry({ kind: 'expense', date: '2026-12-01', category: 'Alquiler', description: 'Local', net: '400', vatPct: '21', paymentMethod: null, notes: '' }));
  return { ing, sup };
}

const col = (r: Report, key: string) => r.columns.find((x) => x.key === key);

test('catálogo e informes: todos se generan con columnas coherentes con sus filas', async () => {
  const c = setup();
  await seed(c);
  for (const id of REPORT_IDS) {
    const r = must(await c.reports.build(id));
    assert.equal(r.id, id);
    assert.ok(r.columns.length > 0 && r.notes.length > 0);
    for (const row of r.rows) assert.deepEqual(Object.keys(row).filter((k) => !r.columns.some((x) => x.key === k)), [], `${id}: clave sin columna`);
    if (r.totals) assert.deepEqual(Object.keys(r.totals).filter((k) => !r.columns.some((x) => x.key === k)), []);
  }
  assert.equal(c.reports.catalog().length, REPORT_IDS.length);
  const bad = await c.reports.build('nada');
  assert.ok(!bad.ok && bad.status === 404);
});

test('informe de compras: filtra por periodo y solo suma las recibidas', async () => {
  const c = setup();
  await seed(c);
  const r = must(await c.reports.build('purchases', { from: '2026-12-01', to: '2026-12-31' }));
  assert.equal(r.rows.length, 2); // R-1 recibida y R-2 pendiente; R-0 es de noviembre
  assert.deepEqual(r.rows.map((x) => x.status), ['Recibida', 'Pendiente']);
  assert.equal(r.totals?.net, '25');
  assert.equal(r.totals?.vat, '2.5');
  assert.equal(r.totals?.total, '27.5');
  // Por defecto, el mes actual (diciembre).
  assert.equal(must(await c.reports.build('purchases')).rows.length, 2);
  assert.equal(must(await c.reports.build('purchases', { from: '2026-11-01', to: '2026-11-30' })).rows.length, 1);
  for (const p of [{ from: '2026-02-30' }, { from: '2026-12-10', to: '2026-12-01' }, { to: 'hoy' }]) assert.ok(!(await c.reports.build('purchases', p)).ok);
});

test('informe de ingresos y gastos y de resultado reflejan Finanzas', async () => {
  const c = setup();
  await seed(c);
  const m = must(await c.reports.build('movements', { from: '2026-12-01', to: '2026-12-31' }));
  assert.deepEqual(m.rows.map((x) => x.kind), ['Gasto', 'Ingreso']); // por fecha ascendente
  assert.equal(m.rows[1]?.total, '1100');
  assert.equal(m.totals?.net, '600');
  const r = must(await c.reports.build('result', { month: '2026-12', months: 3 }));
  assert.equal(r.rows.length, 3);
  const dec = r.rows[2]!;
  assert.equal(dec.income, '1000');
  assert.equal(dec.rawMaterials, '25');
  assert.equal(dec.result, '575');
  // Acumulado de oct–dic: noviembre aporta 25 de materia prima y nada de ingresos → 1000 − 50 − 400.
  assert.equal(r.totals?.result, '550');
});

test('informes de costes e inventario usan los datos de Kitchen e Inventario', async () => {
  const c = setup();
  const { ing } = await seed(c);
  const costs = must(await c.reports.build('costs'));
  assert.ok(costs.rows.length > 0);
  assert.ok(costs.rows.every((x) => ['Dentro del objetivo', 'Por encima del objetivo', 'Sin precio de venta'].includes(x.status as string)));
  const names = costs.rows.map((x) => x.name as string);
  assert.deepEqual(names, [...names].sort((a, b) => a.localeCompare(b, 'es')));
  const inv = must(await c.reports.build('inventory'));
  const row = inv.rows.find((x) => x.name === ing.name)!;
  assert.equal(row.stock, '20'); // dos compras recibidas de 10
  assert.equal(inv.totals?.value, (await c.purchasing.inventory()).summary.totalValue);
  assert.ok(col(inv, 'value')?.type === 'money');
});

// ───────────── CSV ─────────────

test('CSV: BOM, separador ;, coma decimal, escapado y neutralización de fórmulas', async () => {
  const c = setup();
  await seed(c);
  const csv = reportToCsv(must(await c.reports.build('movements', { from: '2026-12-01', to: '2026-12-31' })));
  assert.ok(csv.startsWith('﻿'));
  const lines = csv.slice(1).split('\r\n');
  assert.equal(lines[0], 'Fecha;Tipo;Categoría;Descripción;Método de pago;Base imponible (€);IVA (€);Total (€)');
  assert.equal(lines[1], '2026-12-01;Gasto;Alquiler;Local;;400,00;84,00;484,00');
  assert.ok(lines[2]!.includes(";'=SUMA(A1:A2);"), 'una descripción que empieza por = no debe ser una fórmula');
  assert.ok(lines[2]!.endsWith('1000,00;100,00;1100,00'));
  assert.ok(lines[3]!.startsWith('Ingresos − gastos (base);') && lines[3]!.includes('600,00'));
  assert.ok(csv.endsWith('\r\n'));

  const p = reportToCsv(must(await c.reports.build('purchases', { from: '2026-12-01', to: '2026-12-31' })));
  assert.ok(p.includes('"Frutas; ""Pepe"""'), 'comillas y punto y coma escapados');

  // Los negativos NO se tratan como fórmula (son números), pero un texto con - sí.
  const neg = reportToCsv({ id: 'result', title: 't', subtitle: '', generatedAt: '', notes: [], totals: null,
    columns: [{ key: 'a', label: 'A', type: 'text' }, { key: 'b', label: 'B', type: 'money' }], rows: [{ a: '-cmd', b: '-50.5' }] });
  assert.ok(neg.includes("'-cmd;-50,50"));
});

// ───────────── HTTP ─────────────

let server: Server;
let repo: SqliteRepository;
let url = '';
before(async () => {
  const c = setup();
  repo = c.repo;
  await seed(c);
  const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'web');
  server = createApp(c.kitchen, webRoot, c.purchasing, c.finance, c.reports);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => { server.close(); repo.close(); });

test('API de informes: catálogo, JSON, descarga CSV con cabeceras y errores', async () => {
  const cat = await (await fetch(`${url}/api/reports`)).json();
  assert.equal(cat.length, 5);
  const json = await fetch(`${url}/api/reports/purchases?from=2026-12-01&to=2026-12-31`);
  assert.equal(json.status, 200);
  assert.equal((await json.json()).rows.length, 2);

  const csv = await fetch(`${url}/api/reports/inventory?format=csv`);
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get('content-type') ?? '', /^text\/csv; charset=utf-8/);
  assert.match(csv.headers.get('content-disposition') ?? '', /^attachment; filename="brandium-inventory-\d{4}-\d{2}-\d{2}\.csv"$/);
  assert.equal(csv.headers.get('x-content-type-options'), 'nosniff');
  const bytes = new Uint8Array(await csv.arrayBuffer());
  assert.deepEqual([...bytes.slice(0, 3)], [0xef, 0xbb, 0xbf]); // BOM UTF-8 para Excel
  assert.ok(new TextDecoder().decode(bytes.slice(3)).startsWith('Ingrediente;'));

  assert.equal((await fetch(`${url}/api/reports/purchases?format=xml`)).status, 400);
  assert.equal((await fetch(`${url}/api/reports/purchases?from=ayer`)).status, 400);
  assert.equal((await fetch(`${url}/api/reports/result?month=2026-13`)).status, 400);
  assert.equal((await fetch(`${url}/api/reports/nada`)).status, 404);
  assert.equal((await fetch(`${url}/api/reports/costs`, { method: 'POST' })).status, 405);
});
