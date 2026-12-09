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
  name: 'Tomate',
  category: 'Verdura',
  supplier: '',
  purchasePrice: '12',
  purchaseQuantity: '5',
  purchaseUnit: 'kg',
  consumptionUnit: 'g',
  wastePct: '20',
};

test('flujo completo: ingrediente → receta → cálculo → edición → borrado', async () => {
  // Crear ingrediente
  const ing = await api('POST', '/api/ingredients', tomato);
  assert.equal(ing.status, 201);
  assert.equal(ing.json.costPerUnit, '0.003');
  assert.equal(ing.json.usableQuantity, '4000');
  assert.equal(ing.json.supplier, null);

  // Crear receta con 200 g de tomate, 2 raciones, PVP 10 con 10 % IVA
  const rec = await api('POST', '/api/recipes', {
    name: 'Ensalada',
    description: '',
    category: 'Entrantes',
    servings: 2,
    vatRatePct: '10',
    sellingPriceGross: '10',
    targetFoodCostPct: '30',
    lines: [{ ingredientId: ing.json.id, quantity: '0.2', unit: 'kg' }], // 0,2 kg = 200 g → 0,60 €
  });
  assert.equal(rec.status, 201);
  assert.equal(rec.json.totalCost, '0.6');
  assert.equal(rec.json.costPerServing, '0.3');
  assert.equal(rec.json.lines[0].cost, '0.6');
  assert.equal(rec.json.lines[0].ingredientName, 'Tomate');
  assert.equal(Number(rec.json.current.foodCostPct).toFixed(2), '3.30'); // 0,30 × 1,1 / 10 = 3,3 %
  assert.equal(rec.json.aboveTarget, false);

  // La subida de precio del ingrediente se refleja sola en la receta
  const upd = await api('PUT', `/api/ingredients/${ing.json.id}`, { ...tomato, purchasePrice: '24' });
  assert.equal(upd.status, 200);
  const after = await api('GET', `/api/recipes/${rec.json.id}`);
  assert.equal(after.json.totalCost, '1.2');

  // No se puede borrar un ingrediente en uso
  const del409 = await api('DELETE', `/api/ingredients/${ing.json.id}`);
  assert.equal(del409.status, 409);
  assert.deepEqual(del409.json.recipes, ['Ensalada']);

  // Dashboard con datos reales
  const dash = await api('GET', '/api/dashboard');
  assert.equal(dash.json.recipeCount, 1);
  assert.equal(dash.json.avgCostPerServing, '0.6');

  // Borrar receta y luego ingrediente
  assert.equal((await api('DELETE', `/api/recipes/${rec.json.id}`)).status, 204);
  assert.equal((await api('DELETE', `/api/ingredients/${ing.json.id}`)).status, 204);
  assert.equal((await api('GET', `/api/recipes/${rec.json.id}`)).status, 404);
});

test('priceUpdatedAt solo cambia si cambia el precio, la cantidad o la unidad de compra', async () => {
  const created = await api('POST', '/api/ingredients', tomato);
  const renamed = await api('PUT', `/api/ingredients/${created.json.id}`, { ...tomato, name: 'Tomate pera' });
  assert.equal(renamed.json.priceUpdatedAt, created.json.priceUpdatedAt);
  await new Promise((r) => setTimeout(r, 15));
  const repriced = await api('PUT', `/api/ingredients/${created.json.id}`, { ...tomato, purchasePrice: '13' });
  assert.notEqual(repriced.json.priceUpdatedAt, created.json.priceUpdatedAt);
});

test('validación: errores por campo en español, sin guardar nada', async () => {
  const before = (await api('GET', '/api/ingredients')).json.length;
  const bad = await api('POST', '/api/ingredients', {
    ...tomato,
    name: '  ',
    purchasePrice: '-1',
    purchaseQuantity: '0',
    consumptionUnit: 'ml', // incompatible con kg
    wastePct: '100',
  });
  assert.equal(bad.status, 400);
  for (const field of ['name', 'purchasePrice', 'purchaseQuantity', 'consumptionUnit', 'wastePct']) {
    assert.ok(bad.json.errors[field], `falta error en ${field}`);
  }
  assert.equal((await api('GET', '/api/ingredients')).json.length, before);
});

test('validación de recetas: sin líneas, ingrediente inexistente, unidad incompatible, duplicados', async () => {
  const ing = (await api('POST', '/api/ingredients', tomato)).json;
  const base = { name: 'X', description: '', category: 'C', servings: 1, vatRatePct: '10', sellingPriceGross: null, targetFoodCostPct: '30' };

  const empty = await api('POST', '/api/recipes', { ...base, lines: [] });
  assert.equal(empty.status, 400);
  assert.ok(empty.json.errors.lines);

  const ghost = await api('POST', '/api/recipes', {
    ...base,
    lines: [{ ingredientId: '00000000-0000-0000-0000-000000000000', quantity: '1', unit: 'g' }],
  });
  assert.ok(ghost.json.errors['lines.0.ingredientId']);

  const wrongUnit = await api('POST', '/api/recipes', { ...base, lines: [{ ingredientId: ing.id, quantity: '1', unit: 'ml' }] });
  assert.ok(wrongUnit.json.errors['lines.0.unit']);

  const dup = await api('POST', '/api/recipes', {
    ...base,
    lines: [
      { ingredientId: ing.id, quantity: '1', unit: 'g' },
      { ingredientId: ing.id, quantity: '2', unit: 'g' },
    ],
  });
  assert.ok(dup.json.errors['lines.1.ingredientId']);

  const badVat = await api('POST', '/api/recipes', { ...base, vatRatePct: '15', lines: [{ ingredientId: ing.id, quantity: '1', unit: 'g' }] });
  assert.ok(badVat.json.errors.vatRatePct);

  const badServings = await api('POST', '/api/recipes', { ...base, servings: 0, lines: [{ ingredientId: ing.id, quantity: '1', unit: 'g' }] });
  assert.ok(badServings.json.errors.servings);
});

test('no se puede cambiar el tipo de unidad de un ingrediente usado en recetas', async () => {
  const ing = (await api('POST', '/api/ingredients', { ...tomato, name: 'Leche', purchaseUnit: 'l', consumptionUnit: 'ml', wastePct: '0' })).json;
  await api('POST', '/api/recipes', {
    name: 'Flan', description: '', category: 'Postres', servings: 4, vatRatePct: '10', sellingPriceGross: '4', targetFoodCostPct: '30',
    lines: [{ ingredientId: ing.id, quantity: '500', unit: 'ml' }],
  });
  const res = await api('PUT', `/api/ingredients/${ing.id}`, { ...tomato, name: 'Leche', purchaseUnit: 'kg', consumptionUnit: 'g' });
  assert.equal(res.status, 409);
});

test('datos demo: se cargan una vez, se etiquetan y se borran sin tocar los datos del usuario', async () => {
  const mine = (await api('POST', '/api/ingredients', { ...tomato, name: 'Mi ingrediente' })).json;

  const load = await api('POST', '/api/demo');
  assert.equal(load.status, 201);
  assert.equal((await api('POST', '/api/demo')).status, 409);

  const recipes = (await api('GET', '/api/recipes')).json as { isDemo: boolean; name: string; aboveTarget: boolean | null }[];
  const demoRecipes = recipes.filter((r) => r.isDemo);
  assert.equal(demoRecipes.length, load.json.recipes);
  assert.ok(demoRecipes.some((r) => r.aboveTarget === true), 'la demo incluye platos sobre el objetivo');
  assert.ok(demoRecipes.some((r) => r.aboveTarget === null), 'la demo incluye un plato sin precio');

  const removed = await api('DELETE', '/api/demo');
  assert.equal(removed.json.recipes, load.json.recipes);
  const left = (await api('GET', '/api/ingredients')).json as { id: string; isDemo: boolean }[];
  assert.ok(left.some((i) => i.id === mine.id), 'el ingrediente del usuario sigue');
  assert.ok(left.every((i) => !i.isDemo));
  assert.equal((await api('GET', '/api/dashboard')).json.hasDemoData, false);
});

test('editar un dato demo lo convierte en dato del usuario (no se borra con la demo)', async () => {
  await api('POST', '/api/demo');
  const ings = (await api('GET', '/api/ingredients')).json as { id: string; isDemo: boolean; name: string; [k: string]: unknown }[];
  const demoIng = ings.find((i) => i.isDemo) as (typeof ings)[number];
  const { id, isDemo, usableQuantity, costPerUnit, priceUpdatedAt, createdAt, updatedAt, ...input } = demoIng;
  void isDemo; void usableQuantity; void costPerUnit; void priceUpdatedAt; void createdAt; void updatedAt;
  const edited = await api('PUT', `/api/ingredients/${id}`, { ...input, name: 'Editado por el usuario' });
  assert.equal(edited.json.isDemo, false);
  await api('DELETE', '/api/demo');
  const left = (await api('GET', '/api/ingredients')).json as { name: string }[];
  assert.ok(left.some((i) => i.name === 'Editado por el usuario'));
});

test('seguridad: tipo de contenido, origen cruzado, JSON roto, rutas y tamaño', async () => {
  const noJson = await fetch(base + '/api/ingredients', { method: 'POST', body: 'a=b', headers: { 'Content-Type': 'text/plain' } });
  assert.equal(noJson.status, 415);

  const cross = await api('POST', '/api/ingredients', tomato, { Origin: 'http://evil.example' });
  assert.equal(cross.status, 403);

  const broken = await fetch(base + '/api/ingredients', { method: 'POST', body: '{nope', headers: { 'Content-Type': 'application/json' } });
  assert.equal(broken.status, 400);

  assert.equal((await api('GET', '/api/recipes/no-es-un-id')).status, 404);
  assert.equal((await api('GET', '/api/inexistente')).status, 404);

  const huge = await fetch(base + '/api/ingredients', {
    method: 'POST',
    body: JSON.stringify({ name: 'x'.repeat(300_000) }),
    headers: { 'Content-Type': 'application/json' },
  });
  assert.equal(huge.status, 413);

  // Path traversal contra el servidor de estáticos
  const traversal = await fetch(base + '/..%2f..%2fpackage.json');
  assert.ok([400, 403, 404].includes(traversal.status));
  const body = await traversal.text();
  assert.ok(!body.includes('"name": "brandium"'));
});

test('cabeceras de seguridad presentes', async () => {
  const res = await fetch(base + '/api/health');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.match(res.headers.get('content-security-policy') ?? '', /default-src 'self'/);
});

test('GET /api/ingredients/:id/history devuelve el histórico; otras rutas/métodos se rechazan', async () => {
  const ing = (await api('POST', '/api/ingredients', { ...tomato, name: 'Histórico' })).json;
  await api('PUT', `/api/ingredients/${ing.id}`, { ...tomato, name: 'Histórico', purchasePrice: '13.2' });
  const h = await api('GET', `/api/ingredients/${ing.id}/history`);
  assert.equal(h.status, 200);
  assert.equal(h.json.length, 2);
  assert.equal(h.json[0].changePct, null);
  assert.equal(Number(h.json[1].changePct).toFixed(2), '10.00');
  assert.equal((await api('POST', `/api/ingredients/${ing.id}/history`, {})).status, 405);
  assert.equal((await api('GET', `/api/recipes/${ing.id}/history`)).status, 404);
  assert.equal((await api('GET', '/api/ingredients/no-es-un-id/history')).status, 404);
  assert.equal((await api('GET', '/api/ingredients/00000000-0000-0000-0000-000000000000/history')).status, 404);
  const dash = await api('GET', '/api/dashboard');
  assert.ok(dash.json.priceAlerts.some((a: { name: string }) => a.name === 'Histórico'));
});
