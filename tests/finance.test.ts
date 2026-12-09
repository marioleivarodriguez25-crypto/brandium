import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { SqliteRepository, SCHEMA_VERSION } from '../src/data/sqlite.ts';
import { KitchenService } from '../src/services/kitchenService.ts';
import { PurchasingService } from '../src/services/purchasingService.ts';
import { FinanceService } from '../src/services/financeService.ts';
import type { ServiceResult } from '../src/services/result.ts';
import { createApp } from '../src/server/http.ts';
import { Decimal } from '../src/shared/engine/decimal.ts';
import { breakdown, delta, entryAmounts, monthlyResults, monthRange, previousMonth } from '../src/shared/engine/finance.ts';
import { validateFinanceEntryInput } from '../src/shared/validationFinance.ts';

const D = (s: string) => Decimal.parse(s);

function must<T>(r: ServiceResult<T>): T {
  assert.ok(r.ok, r.ok ? '' : `${r.status} ${r.error} ${JSON.stringify(r.errors ?? '')}`);
  return r.value;
}

const entry = (over: Record<string, unknown> = {}) => ({
  kind: 'income', date: '2026-12-02', category: 'Ventas en sala', description: 'Servicio de cena', net: '1000', vatPct: '10', paymentMethod: 'card', notes: '', ...over,
});

// ───────────── Motor ─────────────

test('entryAmounts: IVA y total con redondeo a céntimos', () => {
  const a = entryAmounts(D('100.005'), D('21'));
  assert.equal(a.net.toString(), '100.01');
  assert.equal(a.vat.toString(), '21'); // 100,01 × 0,21 = 21,0021 → 21,00
  assert.equal(a.total.toString(), '121.01');
  assert.equal(entryAmounts(D('50'), D('0')).vat.toString(), '0');
});

test('monthRange cruza el cambio de año y previousMonth también', () => {
  assert.deepEqual(monthRange('2026-02', 4), ['2025-11', '2025-12', '2026-01', '2026-02']);
  assert.equal(previousMonth('2026-01'), '2025-12');
  assert.equal(previousMonth('2026-12'), '2026-11');
});

test('monthlyResults: ingresos, materia prima, gastos, resultado, % y food cost real', () => {
  const rows = monthlyResults(
    [
      { kind: 'income', date: '2026-11-03', net: D('2000') },
      { kind: 'income', date: '2026-11-20', net: D('1000') },
      { kind: 'expense', date: '2026-11-05', net: D('900') },
      { kind: 'expense', date: '2026-10-05', net: D('50') },
    ],
    [{ date: '2026-11-10', net: D('750') }, { date: '2026-12-01', net: D('99') }],
    ['2026-10', '2026-11', '2026-12'],
  );
  const [oct, nov, dec] = rows as [typeof rows[0], typeof rows[0], typeof rows[0]];
  assert.equal(nov.income.toString(), '3000');
  assert.equal(nov.rawMaterials.toString(), '750');
  assert.equal(nov.grossMargin.toString(), '2250');
  assert.equal(nov.result.toString(), '1350');
  assert.equal(nov.resultPct?.toString(), '45');
  assert.equal(nov.foodCostPct?.toString(), '25');
  assert.equal(nov.incomeCount, 2);
  // Sin ingresos: porcentajes no calculables (null), no 0 ni infinito.
  assert.equal(oct.resultPct, null);
  assert.equal(oct.foodCostPct, null);
  assert.equal(oct.result.toString(), '-50');
  assert.equal(dec.rawMaterials.toString(), '99');
  assert.equal(dec.result.toString(), '-99');
});

test('breakdown: agrupa, ordena de mayor a menor y los porcentajes suman 100', () => {
  const rows = breakdown([
    { category: 'Alquiler', net: D('1200') }, { category: 'Personal', net: D('2400') }, { category: 'Alquiler', net: D('0.01') }, { category: 'Marketing', net: D('399.99') },
  ]);
  assert.deepEqual(rows.map((r) => r.category), ['Personal', 'Alquiler', 'Marketing']);
  assert.equal(rows[1]?.count, 2);
  assert.equal(Decimal.sum(rows.map((r) => r.pct)).round(6).toString(), '100');
  assert.deepEqual(breakdown([]), []);
});

test('delta: variación y caso sin base de comparación', () => {
  assert.equal(delta(D('150'), D('100')).pct?.toString(), '50');
  assert.equal(delta(D('-50'), D('-100')).pct?.toString(), '50'); // mejora sobre |anterior|
  assert.equal(delta(D('10'), D('0')).pct, null);
});

// ───────────── Validación ─────────────

test('validación de apuntes: casos válidos y todos los errores relevantes', () => {
  const ok = validateFinanceEntryInput(entry({ net: '1000,5'.replace(',', '.'), description: '  cena  ' }));
  assert.ok(ok.ok);
  if (ok.ok) { assert.equal(ok.value.description, 'cena'); assert.equal(ok.value.net, '1000.5'); }
  const bad = (over: Record<string, unknown>) => { const r = validateFinanceEntryInput(entry(over)); assert.ok(!r.ok); return r.ok ? {} : r.errors; };
  assert.ok(bad({ kind: 'otro' }).kind);
  assert.ok(bad({ date: '2026-02-30' }).date);
  assert.ok(bad({ category: 'Alquiler' }).category); // categoría de gasto en un ingreso
  assert.ok(bad({ kind: 'expense', category: 'Ventas en sala' }).category);
  assert.ok(bad({ net: '0' }).net);
  assert.ok(bad({ net: '0.004' }).net);
  assert.ok(bad({ net: '-5' }).net);
  assert.ok(bad({ net: 'abc' }).net);
  assert.ok(bad({ net: '' }).net);
  assert.ok(bad({ vatPct: '7' }).vatPct);
  assert.ok(bad({ paymentMethod: 'bizum' }).paymentMethod);
  assert.ok(bad({ description: 'x'.repeat(161) }).description);
  assert.ok(!validateFinanceEntryInput(null).ok);
  const nullPay = validateFinanceEntryInput(entry({ paymentMethod: null, kind: 'expense', category: 'Alquiler' }));
  assert.ok(nullPay.ok);
});

// ───────────── Servicio ─────────────

function setup() {
  const repo = new SqliteRepository(':memory:');
  const now = () => new Date('2026-12-06T22:30:00.000Z');
  return { repo, kitchen: new KitchenService({ repo, now }), purchasing: new PurchasingService({ repo, now }), finance: new FinanceService({ repo, now }) };
}

test('CRUD de apuntes: alta, listado con totales, edición, borrado y 404', async () => {
  const c = setup();
  const a = must(await c.finance.createEntry(entry()));
  assert.equal(a.vat, '100');
  assert.equal(a.total, '1100');
  must(await c.finance.createEntry(entry({ kind: 'expense', category: 'Alquiler', net: '400', vatPct: '21', date: '2026-12-01', description: 'Local' })));
  const list = must(await c.finance.listEntries());
  assert.equal(list.entries.length, 2);
  assert.equal(list.totals.income, '1000');
  assert.equal(list.totals.expenses, '400');
  assert.equal(list.totals.balance, '600');
  assert.equal(list.entries[0]?.date, '2026-12-02'); // más reciente primero

  const upd = must(await c.finance.updateEntry(a.id, entry({ net: '1200' })));
  assert.equal(upd.net, '1200');
  assert.equal(upd.createdAt, a.createdAt);
  assert.equal(must(await c.finance.listEntries({ kind: 'expense' })).entries.length, 1);
  assert.equal(must(await c.finance.listEntries({ q: 'local' })).entries.length, 1);
  assert.equal(must(await c.finance.listEntries({ from: '2026-12-02' })).entries.length, 1);
  assert.equal(must(await c.finance.listEntries({ category: 'Alquiler' })).entries.length, 1);
  assert.ok(!(await c.finance.listEntries({ from: 'ayer' })).ok);

  must(await c.finance.deleteEntry(a.id));
  const gone = await c.finance.deleteEntry(a.id);
  assert.ok(!gone.ok && gone.status === 404);
  const missing = await c.finance.updateEntry('99999999-9999-4999-8999-999999999999', entry());
  assert.ok(!missing.ok && missing.status === 404);
  const inv = await c.finance.createEntry(entry({ net: '0' }));
  assert.ok(!inv.ok && inv.status === 400 && inv.errors?.net);
});

test('resumen: usa solo compras RECIBIDAS (no pendientes ni anuladas) y por fecha de compra', async () => {
  const c = setup();
  const ing = must(await c.kitchen.createIngredient({ name: 'Tomate', category: 'Verdura', supplier: '', purchasePrice: '2', purchaseQuantity: '1', purchaseUnit: 'kg', consumptionUnit: 'g', wastePct: '0' }));
  const sup = must(await c.purchasing.createSupplier({ name: 'Frutas Pepe', active: true }));
  let k = 0;
  const buy = async (date: string, qty: string, price: string, mode: 'pending' | 'received' | 'voided') => {
    const p = must(await c.purchasing.createPurchase({
      idempotencyKey: `fin-test-${++k}-abcdefgh`, supplierId: sup.id, date, documentNumber: `D-${k}`, notes: '',
      lines: [{ ingredientId: ing.id, quantity: qty, unit: 'kg', unitPrice: price, discountPct: '0', vatPct: '10' }],
    })).purchase;
    if (mode !== 'pending') must(await c.purchasing.receivePurchase(p.id, { idempotencyKey: `fin-rec-${k}-abcdefgh` }));
    if (mode === 'voided') must(await c.purchasing.voidPurchase(p.id, { idempotencyKey: `fin-void-${k}-abcdefgh`, reason: 'Error de pedido' }));
    return p;
  };
  await buy('2026-12-03', '10', '2.50', 'received'); // 25,00
  await buy('2026-12-04', '4', '3', 'received'); // 12,00
  await buy('2026-12-05', '100', '9', 'voided'); // no cuenta
  await buy('2026-12-05', '5', '1', 'pending'); // no cuenta (pendiente)
  await buy('2026-11-20', '10', '2', 'received'); // 20,00 en noviembre
  must(await c.finance.createEntry(entry({ net: '100' })));
  must(await c.finance.createEntry(entry({ date: '2026-11-15', net: '80' })));
  must(await c.finance.createEntry(entry({ kind: 'expense', category: 'Personal', net: '30', date: '2026-12-05' })));
  must(await c.finance.createEntry(entry({ kind: 'expense', category: 'Alquiler', net: '10', date: '2026-12-06' })));

  const s = must(await c.finance.summary()); // mes actual = 2026-12 (hora de Madrid)
  assert.equal(s.month, '2026-12');
  assert.equal(s.previousMonth, '2026-11');
  assert.equal(s.months.length, 6);
  assert.equal(s.current.income, '100');
  assert.equal(s.current.rawMaterials, '37'); // 25 + 12
  assert.equal(s.current.expenses, '40');
  assert.equal(s.current.result, '23'); // 100 − 37 − 40
  assert.equal(s.current.foodCostPct, '37');
  assert.equal(s.previous.rawMaterials, '20');
  assert.equal(s.previous.result, '60'); // 80 − 20
  assert.equal(s.changes.income.abs, '20');
  assert.equal(s.changes.income.pct, '25');
  assert.equal(s.receivedPurchasesCount, 2);
  assert.equal(s.pendingPurchasesNet, '5');
  assert.deepEqual(s.expensesByCategory.map((r) => r.category), ['Personal', 'Alquiler']);
  assert.equal(s.purchasesBySupplier[0]?.category, 'Frutas Pepe');
  assert.equal(s.purchasesBySupplier[0]?.amount, '37');
  // Acumulado de los 6 meses = suma de filas.
  assert.equal(s.totals.income, '180');
  assert.equal(s.totals.rawMaterials, '57');
  assert.equal(s.totals.result, '83');

  // Anular una compra recibida cambia el resumen al instante.
  const list = must(await c.purchasing.listPurchases({ status: 'received', from: '2026-12-04', to: '2026-12-04' }));
  must(await c.purchasing.voidPurchase(list.purchases[0]!.id, { idempotencyKey: 'fin-void-extra-abcdefgh', reason: 'Devuelta al proveedor' }));
  assert.equal(must(await c.finance.summary()).current.rawMaterials, '25');
});

test('resumen: validación de parámetros, mes sin datos y mes cambiado por zona horaria', async () => {
  const c = setup();
  assert.ok(!(await c.finance.summary({ month: '2026-13' })).ok);
  assert.ok(!(await c.finance.summary({ month: 'diciembre' })).ok);
  assert.ok(!(await c.finance.summary({ months: 1 })).ok);
  assert.ok(!(await c.finance.summary({ months: 25 })).ok);
  const empty = must(await c.finance.summary({ month: '2026-03', months: 3 }));
  assert.equal(empty.current.income, '0');
  assert.equal(empty.current.resultPct, null);
  assert.equal(empty.changes.result.pct, null);
  assert.deepEqual(empty.incomeByCategory, []);
  // 31 dic 23:30 UTC ya es 1 ene en Madrid.
  const ny = new FinanceService({ repo: c.repo, now: () => new Date('2026-12-31T23:30:00.000Z') });
  assert.equal(ny.currentMonth(), '2027-01');
  assert.equal(must(await ny.summary({ months: 2 })).months[0]?.month, '2026-12');
});

// ───────────── Migración v1 → v2 ─────────────

test('migración a v2: crea finanzas, conserva datos previos y deja copia de seguridad', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'brandium-fin-'));
  const path = join(dir, 'b.db');
  try {
    const first = new SqliteRepository(path);
    const kitchen = new KitchenService({ repo: first });
    must(await kitchen.createIngredient({ name: 'Sal', category: 'Despensa', supplier: '', purchasePrice: '1', purchaseQuantity: '1', purchaseUnit: 'kg', consumptionUnit: 'g', wastePct: '0' }));
    first.close();
    // Simula una base de la Fase 3: sin tabla de finanzas y en versión 1.
    const raw = new DatabaseSync(path);
    raw.exec('DROP TABLE finance_entries; PRAGMA user_version = 1;');
    raw.close();

    const upgraded = new SqliteRepository(path);
    assert.equal((await upgraded.listIngredients()).length, 1);
    assert.deepEqual(await upgraded.listFinanceEntries(), []);
    const fin = new FinanceService({ repo: upgraded });
    must(await fin.createEntry(entry()));
    upgraded.close();
    assert.ok(readdirSync(dir).some((f) => f.includes('.pre-v2-') && f.endsWith('.bak')));

    const check = new DatabaseSync(path);
    assert.equal(Number((check.prepare('PRAGMA user_version').get() as { user_version: number }).user_version), SCHEMA_VERSION);
    assert.ok(SCHEMA_VERSION >= 2);
    check.close();
    assert.ok(existsSync(path));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('la base de datos rechaza apuntes inválidos aunque el servicio fallase', async () => {
  const repo = new SqliteRepository(':memory:');
  const base = { id: 'x', kind: 'income', date: '2026-12-01', category: 'c', description: '', net: '1', vatPct: '10', paymentMethod: null, notes: '', createdAt: 't', updatedAt: 't' } as const;
  await assert.rejects(() => repo.createFinanceEntry({ ...base, kind: 'otro' as never }));
  await assert.rejects(() => repo.createFinanceEntry({ ...base, id: 'y', paymentMethod: 'bizum' as never }));
  repo.close();
});

// ───────────── HTTP ─────────────

let server: Server;
let repo: SqliteRepository;
let url = '';
before(async () => {
  repo = new SqliteRepository(':memory:');
  const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'web');
  server = createApp(new KitchenService({ repo }), webRoot, new PurchasingService({ repo }), new FinanceService({ repo }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => { server.close(); repo.close(); });

async function api(method: string, path: string, body?: unknown) {
  const res = await fetch(url + path, { method, headers: body !== undefined ? { 'Content-Type': 'application/json' } : {}, body: body === undefined ? undefined : JSON.stringify(body) });
  const t = await res.text();
  return { status: res.status, json: t ? JSON.parse(t) : null };
}

test('API de finanzas: alta, listado filtrado, resumen, edición, borrado y errores', async () => {
  const created = await api('POST', '/api/finance/entries', entry({ date: '2026-12-02' }));
  assert.equal(created.status, 201);
  assert.equal(created.json.total, '1100');
  const bad = await api('POST', '/api/finance/entries', entry({ net: '-1', vatPct: '9' }));
  assert.equal(bad.status, 400);
  assert.ok(bad.json.errors.net && bad.json.errors.vatPct);

  const list = await api('GET', '/api/finance/entries?kind=income&from=2026-12-01&to=2026-12-31');
  assert.equal(list.status, 200);
  assert.equal(list.json.entries.length, 1);
  assert.equal((await api('GET', '/api/finance/entries?kind=otro')).status, 400);
  assert.equal((await api('GET', '/api/finance/entries?from=ayer')).status, 400);

  const sum = await api('GET', '/api/finance/summary?month=2026-12&months=3');
  assert.equal(sum.status, 200);
  assert.equal(sum.json.months.length, 3);
  assert.equal(sum.json.current.income, '1000');
  assert.equal((await api('GET', '/api/finance/summary?month=2026-99')).status, 400);

  const id = created.json.id as string;
  assert.equal((await api('PUT', `/api/finance/entries/${id}`, entry({ net: '900' }))).json.net, '900');
  assert.equal((await api('DELETE', `/api/finance/entries/${id}`)).status, 204);
  assert.equal((await api('DELETE', `/api/finance/entries/${id}`)).status, 404);
  assert.equal((await api('PATCH', `/api/finance/entries/${id}`, {})).status, 405);
  assert.equal((await api('GET', '/api/finance/entries/no-es-uuid')).status, 404);
});
