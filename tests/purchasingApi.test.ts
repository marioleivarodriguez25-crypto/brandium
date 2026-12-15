import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SqliteRepository } from '../src/data/sqlite.ts';
import { KitchenService } from '../src/services/kitchenService.ts';
import { PurchasingService } from '../src/services/purchasingService.ts';
import { createApp } from '../src/server/http.ts';

let server: Server;
let repo: SqliteRepository;
let base = '';

before(async () => {
  repo = new SqliteRepository(':memory:');
  const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'web');
  server = createApp(new KitchenService({ repo }), webRoot, new PurchasingService({ repo }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
  server.close();
  repo.close();
});

async function api(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(base + path, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json', ...headers } : headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

const tomato = {
  name: 'Tomate', category: 'Verdura', supplier: '', purchasePrice: '2', purchaseQuantity: '1',
  purchaseUnit: 'kg', consumptionUnit: 'g', wastePct: '0',
};

let n = 0;
const key = () => `api-clave-${++n}-abcdefghijk`;

test('flujo HTTP completo: proveedor → compra pendiente → recepción → inventario → receta afectada → anulación', async () => {
  const ing = await api('POST', '/api/ingredients', tomato);
  assert.equal(ing.status, 201);
  assert.equal(ing.json.stockBase, '0');
  const rec = await api('POST', '/api/recipes', {
    name: 'Tosta', description: '', category: 'Desayunos', servings: 1, vatRatePct: '10', sellingPriceGross: '5.5',
    targetFoodCostPct: '30', lines: [{ ingredientId: ing.json.id, quantity: '100', unit: 'g' }],
  });
  assert.equal(rec.status, 201);

  const sup = await api('POST', '/api/suppliers', { name: 'Frutas Pepe', contactName: 'Pepe' });
  assert.equal(sup.status, 201);
  assert.equal(sup.json.taxId, null);

  const created = await api('POST', '/api/purchases', {
    supplierId: sup.json.id, date: '2026-12-05', documentNumber: 'F-1', idempotencyKey: key(),
    lines: [{ ingredientId: ing.json.id, quantity: '10', unit: 'kg', unitPrice: '2.5', discountPct: '0', vatPct: '10' }],
  });
  assert.equal(created.status, 201);
  assert.equal(created.json.purchase.status, 'pending');
  assert.equal(created.json.purchase.totals.total, '27.5');
  assert.equal(created.json.purchase.lines[0].ingredientName, 'Tomate');
  assert.equal(created.json.purchase.idempotencyKey, undefined); // la clave no se expone en la vista

  const pid = created.json.purchase.id;
  let inv = await api('GET', '/api/inventory');
  assert.equal(inv.json.rows.find((r: { name: string }) => r.name === 'Tomate').stock, '0'); // pendiente: no suma

  // recibir sin cuerpo (POST vacío) y con cuerpo
  const rcv = await fetch(`${base}/api/purchases/${pid}/receive`, { method: 'POST' });
  assert.equal(rcv.status, 200);
  const r = (await rcv.json()) as { alreadyReceived: boolean; costChanges: unknown[]; recipeImpacts: { name: string; costDeltaPerServing: string }[] };
  assert.equal(r.alreadyReceived, false);
  assert.equal(r.costChanges.length, 1);
  assert.equal(r.recipeImpacts[0]?.name, 'Tosta');
  assert.equal(r.recipeImpacts[0]?.costDeltaPerServing, '0.05');

  const again = await api('POST', `/api/purchases/${pid}/receive`, {});
  assert.equal(again.status, 200);
  assert.equal(again.json.alreadyReceived, true);

  inv = await api('GET', '/api/inventory');
  const row = inv.json.rows.find((x: { name: string }) => x.name === 'Tomate');
  assert.equal(row.stock, '10');
  assert.equal(row.value, '25');
  assert.equal(inv.json.summary.totalValue, '25');

  const moves = await api('GET', `/api/ingredients/${ing.json.id}/movements`);
  assert.equal(moves.json.length, 1);
  assert.equal(moves.json[0].documentNumber, 'F-1');
  const hist = await api('GET', `/api/ingredients/${ing.json.id}/history`);
  assert.deepEqual(hist.json.map((h: { source: string }) => h.source), ['manual', 'purchase']);

  const dash = await api('GET', '/api/dashboard');
  assert.equal(dash.json.inventory.summary.totalValue, '25');
  assert.equal(dash.json.purchasing.monthCount >= 0, true);
  assert.equal(dash.json.recipeCount, 1); // el panel de cocina sigue ahí
  assert.ok(Array.isArray(dash.json.priceAlerts));

  // la edición de una compra recibida con otras líneas se rechaza
  const bad = await api('PUT', `/api/purchases/${pid}`, {
    supplierId: sup.json.id, date: '2026-12-05', lines: [{ ingredientId: ing.json.id, quantity: '1', unit: 'kg', unitPrice: '2.5', discountPct: '0', vatPct: '10' }],
  });
  assert.equal(bad.status, 409);
  assert.equal((await api('DELETE', `/api/purchases/${pid}`)).status, 409);

  const voided = await api('POST', `/api/purchases/${pid}/void`, { reason: 'Albarán duplicado' });
  assert.equal(voided.status, 200);
  assert.equal(voided.json.purchase.status, 'voided');
  assert.equal(voided.json.costsRestored.length, 1);
  inv = await api('GET', '/api/inventory');
  assert.equal(inv.json.rows.find((x: { name: string }) => x.name === 'Tomate').stock, '0');
  assert.equal((await api('GET', `/api/recipes/${rec.json.id}`)).json.costPerServing, '0.2');
});

test('movimientos por HTTP: 201 la primera vez, 200 en el duplicado, 409 al dejar negativo y 400 sin motivo', async () => {
  const ing = (await api('POST', '/api/ingredients', { ...tomato, name: 'Cebolla' })).json;
  const sup = (await api('POST', '/api/suppliers', { name: 'Verduras Ana' })).json;
  const p = (await api('POST', '/api/purchases', { supplierId: sup.id, date: '2026-12-05', receiveNow: true, lines: [{ ingredientId: ing.id, quantity: '5', unit: 'kg', unitPrice: '2', discountPct: '0', vatPct: '10' }] })).json;
  assert.equal(p.purchase.status, 'received');

  const body = { type: 'manual_out', quantity: '1', unit: 'kg', idempotencyKey: key() };
  const a = await api('POST', `/api/ingredients/${ing.id}/movements`, body);
  const b = await api('POST', `/api/ingredients/${ing.id}/movements`, body);
  assert.equal(a.status, 201);
  assert.equal(b.status, 200);
  assert.equal(b.json.duplicate, true);
  assert.equal(b.json.row.stock, '4');

  const neg = await api('POST', `/api/ingredients/${ing.id}/movements`, { type: 'manual_out', quantity: '50', unit: 'kg' });
  assert.equal(neg.status, 409);
  assert.equal(neg.json.items.length, 1);
  const noReason = await api('POST', `/api/ingredients/${ing.id}/movements`, { type: 'waste', quantity: '1', unit: 'kg' });
  assert.equal(noReason.status, 400);
  assert.ok(noReason.json.errors.reason);

  const min = await api('PUT', `/api/ingredients/${ing.id}/min-stock`, { minStock: '4', unit: 'kg' });
  assert.equal(min.status, 200);
  assert.equal(min.json.status, 'low');

  const recent = await api('GET', '/api/inventory/movements');
  assert.ok(recent.json.length >= 2);
  assert.equal(typeof recent.json[0].ingredientName, 'string');
});

test('proveedores por HTTP: CRUD, nombre duplicado 409, borrado con dependencias 409, detalle 404', async () => {
  const s = await api('POST', '/api/suppliers', { name: 'HTTP Prov', email: 'a@b.es' });
  assert.equal(s.status, 201);
  assert.equal((await api('POST', '/api/suppliers', { name: 'http prov' })).status, 409);
  assert.equal((await api('POST', '/api/suppliers', { name: '' })).status, 400);
  const put = await api('PUT', `/api/suppliers/${s.json.id}`, { name: 'HTTP Prov', email: 'a@b.es', active: false });
  assert.equal(put.json.active, false);
  const detail = await api('GET', `/api/suppliers/${s.json.id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.json.supplier.name, 'HTTP Prov');
  const list = await api('GET', '/api/suppliers');
  assert.ok(list.json.find((x: { id: string }) => x.id === s.json.id));
  assert.equal((await api('DELETE', `/api/suppliers/${s.json.id}`)).status, 204);
  assert.equal((await api('GET', `/api/suppliers/${s.json.id}`)).status, 404);
});

test('compras por HTTP: filtros en la query y validación de parámetros', async () => {
  const sup = (await api('POST', '/api/suppliers', { name: 'Filtro Prov' })).json;
  const ing = (await api('POST', '/api/ingredients', { ...tomato, name: 'Filtro Ing' })).json;
  const mk = (date: string, doc: string) => api('POST', '/api/purchases', { supplierId: sup.id, date, documentNumber: doc, lines: [{ ingredientId: ing.id, quantity: '1', unit: 'kg', unitPrice: '10', discountPct: '0', vatPct: '10' }] });
  assert.equal((await mk('2026-01-10', 'ENE')).status, 201);
  assert.equal((await mk('2026-03-10', 'MAR')).status, 201);

  const bySupplier = await api('GET', `/api/purchases?supplierId=${sup.id}`);
  assert.equal(bySupplier.json.purchases.length, 2);
  const range = await api('GET', `/api/purchases?supplierId=${sup.id}&from=2026-02-01&to=2026-04-01`);
  assert.deepEqual(range.json.purchases.map((p: { documentNumber: string }) => p.documentNumber), ['MAR']);
  assert.equal((await api('GET', `/api/purchases?supplierId=${sup.id}&status=pending&q=ene`)).json.purchases.length, 1);
  assert.equal((await api('GET', '/api/purchases?status=raro')).status, 400);
  assert.equal((await api('GET', '/api/purchases?supplierId=nope')).status, 400);
  assert.equal((await api('GET', '/api/purchases?from=ayer')).status, 400);
  assert.equal((await mk('2026-03-10', 'MAR')).status, 409); // factura duplicada
});

test('comparadores por HTTP: libre (12 € por 5 kg frente a 26,40 € por 10 kg) y por ingrediente', async () => {
  const free = await api('POST', '/api/compare', { offers: [
    { label: 'Saco 10 kg', price: '26.40', quantity: '10', unit: 'kg' },
    { label: 'Caja 5 kg', price: '12', quantity: '5', unit: 'kg' },
  ] });
  assert.equal(free.status, 200);
  assert.equal(free.json.results[0].label, 'Caja 5 kg');
  assert.equal(free.json.results[0].costPerComparable, '2.4');
  assert.equal(free.json.results[0].cheapest, true);
  assert.equal((await api('POST', '/api/compare', { offers: [{ price: '1', quantity: '1', unit: 'kg' }, { price: '1', quantity: '1', unit: 'l' }] })).status, 400);

  const ing = (await api('POST', '/api/ingredients', { ...tomato, name: 'Comparable' })).json;
  const cmp = await api('GET', `/api/ingredients/${ing.id}/compare`);
  assert.equal(cmp.status, 200);
  assert.ok(cmp.json.error); // sin compras no hay comparación y se explica
});

test('seguridad y rutas de las APIs nuevas: origen cruzado, tipo de contenido, métodos, IDs y 404', async () => {
  const sup = (await api('POST', '/api/suppliers', { name: 'Seg Prov' })).json;
  const cross = await api('POST', '/api/suppliers', { name: 'Otro' }, { Origin: 'http://evil.example' });
  assert.equal(cross.status, 403);
  const crossReceive = await api('POST', `/api/purchases/${sup.id}/receive`, {}, { Origin: 'http://evil.example' });
  assert.equal(crossReceive.status, 403);

  const badType = await fetch(`${base}/api/suppliers`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' });
  assert.equal(badType.status, 415);

  assert.equal((await api('PATCH', '/api/suppliers')).status, 405);
  assert.equal((await api('DELETE', '/api/inventory')).status, 405);
  assert.equal((await api('GET', '/api/purchases/no-es-uuid')).status, 404);
  assert.equal((await api('GET', '/api/purchases/99999999-9999-4999-8999-999999999999')).status, 404);
  assert.equal((await api('POST', '/api/purchases/99999999-9999-4999-8999-999999999999/receive', {})).status, 404);
  assert.equal((await api('GET', '/api/nada')).status, 404);
  assert.equal((await api('GET', '/api/inventory/otra-cosa')).status, 404);
  const head = await fetch(`${base}/api/health`, { method: 'HEAD' });
  assert.equal(head.status, 200);
});
