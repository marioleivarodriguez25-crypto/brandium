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
import { ReportsService } from '../src/services/reportsService.ts';
import { AdvisorService } from '../src/services/advisorService.ts';
import type { ServiceResult } from '../src/services/result.ts';
import { createApp } from '../src/server/http.ts';
import { Decimal } from '../src/shared/engine/decimal.ts';
import {
  answerQuestion, buildInsights, detectIntent, fmtEur, fmtPct, normalizeText, SUGGESTED_QUESTIONS, THRESHOLDS,
  type AdvisorInput, type AdvisorMonth,
} from '../src/shared/engine/advisor.ts';

/** El formato español usa espacio de no separación antes de €; los tests comparan con espacio normal. */
const sp = (s: string): string => s.replace(/\u00a0/g, ' ');
const must = <T>(r: ServiceResult<T>): T => { assert.ok(r.ok, r.ok ? '' : `${r.status} ${r.error}`); return r.value; };

const mo = (month: string, over: Partial<AdvisorMonth> = {}): AdvisorMonth => ({
  month, income: '0', rawMaterials: '0', expenses: '0', result: '0', resultPct: null, foodCostPct: null, incomeCount: 0, expenseCount: 0, ...over,
});
const healthy = (): AdvisorInput => ({
  recipes: [{ id: 'r1', name: 'Ensalada', foodCostPct: '25', targetFoodCostPct: '30', costPerServing: '1', marginPct: '75', marginPerServing: '3' }],
  priceAlerts: [], stock: [], untrackedStock: [], pending: [], supplierGaps: [],
  finance: {
    hasEntries: true,
    last: mo('2026-11', { income: '5000', rawMaterials: '1500', expenses: '2000', result: '1500', resultPct: '30', foodCostPct: '30', incomeCount: 4, expenseCount: 3 }),
    prev: mo('2026-10', { income: '5000', rawMaterials: '1500', expenses: '2000', result: '1500', incomeCount: 4 }),
    current: mo('2026-12'), lastExpenses: [{ category: 'Alquiler', amount: '1000' }], prevExpenses: [{ category: 'Alquiler', amount: '1000' }],
  },
});
const ids = (i: AdvisorInput) => buildInsights(i).map((x) => x.id);

// ───────────── Reglas ─────────────

test('sin problemas: solo el aviso "all-good", y deja claro que solo ve lo registrado', () => {
  const r = buildInsights(healthy());
  assert.deepEqual(r.map((x) => x.id), ['all-good']);
  assert.equal(r[0]!.severity, 'good');
  assert.match(r[0]!.detail, /solo veo lo que has registrado/);
});

test('platos sobre objetivo: warning hasta 10 puntos, critical por encima; sin precio = dato que falta', () => {
  const i = healthy();
  i.recipes = [
    { id: 'a', name: 'Pulpo', foodCostPct: '38', targetFoodCostPct: '30', costPerServing: '5', marginPct: '62', marginPerServing: '8' },
    { id: 'b', name: 'Tarta', foodCostPct: '35', targetFoodCostPct: '30', costPerServing: '2', marginPct: '65', marginPerServing: '4' },
    { id: 'c', name: 'Sopa', foodCostPct: null, targetFoodCostPct: '30', costPerServing: '1', marginPct: null, marginPerServing: null },
  ];
  let r = buildInsights(i);
  const above = r.find((x) => x.id === 'dishes-above-target')!;
  assert.equal(above.severity, 'warning'); // 38−30 = 8 puntos
  assert.match(above.title, /2 platos/);
  assert.match(above.detail, /Pulpo/);
  assert.equal(above.facts[0]!.basis, 'real');
  const missing = r.find((x) => x.id === 'dishes-no-price')!;
  assert.equal(missing.facts[0]!.basis, 'missing');
  assert.ok(!r.some((x) => x.id === 'all-good'));
  i.recipes[0]!.foodCostPct = '45';
  r = buildInsights(i);
  assert.equal(r.find((x) => x.id === 'dishes-above-target')!.severity, 'critical');
  assert.equal(r[0]!.id, 'dishes-above-target'); // lo crítico va primero
});

test('subidas de precio, stock, compras pendientes y diferencias entre proveedores', () => {
  const i = healthy();
  i.priceAlerts = [{ name: 'Salmón', changePct: '12.5', recipes: [{ name: 'Poke', costIncreasePerServing: '0.3' }] }];
  i.stock = [{ name: 'Aceite', status: 'out', stock: '0', minStock: '3', unit: 'l' }, { name: 'Harina', status: 'low', stock: '2', minStock: '5', unit: 'kg' }];
  i.pending = [{ supplier: 'Mar y Tierra', date: '2026-11-20', total: '120', ageDays: 16 }, { supplier: 'Pepe', date: '2026-12-05', total: '30', ageDays: 2 }];
  i.supplierGaps = [
    { ingredient: 'Tomate', unit: 'kg', cheapest: { supplier: 'A', cost: '2.40' }, priciest: { supplier: 'B', cost: '2.64' }, gapPct: '10' },
    { ingredient: 'Sal', unit: 'kg', cheapest: { supplier: 'A', cost: '1' }, priciest: { supplier: 'B', cost: '1.03' }, gapPct: '3' },
  ];
  const r = buildInsights(i);
  const by = (id: string) => r.find((x) => x.id === id)!;
  assert.match(by('price-rises').detail, /Salmón sube un 12,5 %/);
  assert.match(by('price-rises').detail, /Poke/);
  assert.equal(by('stock-out').severity, 'critical');
  assert.equal(by('stock-low').severity, 'warning');
  assert.match(by('purchases-pending-old').title, /Una compra/); // la de 2 días no cuenta
  assert.match(by('supplier-gap').title, /Tomate: hasta un 10 % de diferencia/);
  assert.ok(!JSON.stringify(by('supplier-gap')).includes('Sal'), 'una diferencia del 3 % no se avisa');
  assert.deepEqual(r.map((x) => x.severity), [...r.map((x) => x.severity)].sort((a, b) => ['critical', 'warning', 'info', 'good'].indexOf(a) - ['critical', 'warning', 'info', 'good'].indexOf(b)));
});

test('finanzas: sin datos, sin ingresos, pérdidas, food cost real, caída de ingresos, salto de gasto y mes en curso', () => {
  const none = healthy();
  none.finance.hasEntries = false;
  assert.deepEqual(ids(none), ['finance-no-data']);
  assert.equal(buildInsights(none)[0]!.facts[0]!.basis, 'missing');

  const noInc = healthy();
  noInc.finance.last = mo('2026-11', { expenses: '900', expenseCount: 2 });
  assert.ok(ids(noInc).includes('finance-no-income'));
  assert.ok(!ids(noInc).includes('result-negative'), 'sin ingresos no se habla de pérdidas');

  const loss = healthy();
  loss.finance.last = mo('2026-11', { income: '1000', rawMaterials: '400', expenses: '900', result: '-300', resultPct: '-30', foodCostPct: '40', incomeCount: 2 });
  const l = buildInsights(loss);
  assert.equal(l[0]!.id, 'result-negative');
  assert.deepEqual(l[0]!.facts.map((f) => f.basis), ['real', 'estimate', 'real', 'estimate']);
  assert.ok(l.some((x) => x.id === 'food-cost-real-high')); // 40 % vs objetivo 30 + 5

  const edge = healthy();
  edge.finance.last = mo('2026-11', { income: '1000', rawMaterials: '350', expenses: '0', result: '650', foodCostPct: '35', incomeCount: 1 });
  assert.ok(!ids(edge).includes('food-cost-real-high'), 'exactamente objetivo + 5 puntos no avisa');
  edge.finance.last.foodCostPct = '35.1';
  assert.ok(ids(edge).includes('food-cost-real-high'));

  const drop = healthy();
  drop.finance.last = mo('2026-11', { income: '4250', result: '100', incomeCount: 3 }); // −15 % exacto
  assert.ok(ids(drop).includes('income-drop'));
  drop.finance.last.income = '4251';
  assert.ok(!ids(drop).includes('income-drop'));

  const jump = healthy();
  jump.finance.prevExpenses = [{ category: 'Suministros', amount: '50' }, { category: 'Alquiler', amount: '200' }, { category: 'Marketing', amount: '100' }];
  jump.finance.lastExpenses = [{ category: 'Suministros', amount: '100' }, { category: 'Alquiler', amount: '300' }, { category: 'Marketing', amount: '110' }];
  const j = buildInsights(jump).find((x) => x.id === 'expense-jump')!;
  assert.match(j.title, /^Alquiler/); // Suministros +100 % pero solo +50 €: no llega al mínimo
  assert.ok(!j.facts.some((f) => f.label === 'Suministros'));

  const cur = healthy();
  cur.finance.current = mo('2026-12', { income: '200', result: '-80', incomeCount: 1 });
  const c = buildInsights(cur).find((x) => x.id === 'current-month-negative')!;
  assert.equal(c.severity, 'info');
  assert.equal(c.facts[0]!.basis, 'estimate');
  assert.match(c.detail, /no es una conclusión/);
});

test('formato en español y umbrales documentados', () => {
  assert.equal(fmtPct('12.5'), '12,5 %');
  assert.equal(fmtPct('30'), '30 %');
  assert.match(sp(fmtEur('1234.5')), /^1\.?234,50 €$/);
  assert.equal(sp(fmtEur('-5')), '-5,00 €');
  assert.equal(THRESHOLDS.pendingDays, 7);
});

// ───────────── Preguntas ─────────────

test('detectIntent: tildes, mayúsculas y cada intención; lo no entendido da null', () => {
  assert.equal(normalizeText('  ¿Cómo VOY este mes?  '), 'como voy este mes');
  const cases: [string, string | null][] = [
    ['¿Qué debería revisar hoy?', 'attention'], ['¿Cómo voy este mes?', 'summary'], ['¿Qué platos son menos rentables?', 'dishes'],
    ['¿Qué ingredientes han subido de precio?', 'prices'], ['¿Qué tengo que reponer?', 'stock'], ['¿Dónde compro más barato?', 'suppliers'],
    ['¿En qué gasto más?', 'expenses'], ['QUE PROVEEDOR ES MAS BARATO PARA EL TOMATE', 'suppliers'], ['asdf qwer', null], ['', null], ['   ', null],
  ];
  for (const [q, intent] of cases) assert.equal(detectIntent(q), intent, q);
  for (const q of SUGGESTED_QUESTIONS) assert.ok(detectIntent(q), `la sugerencia "${q}" debe entenderse`);
});

test('respuestas: cada intención con datos y con datos que faltan, y la ayuda cuando no entiende', () => {
  const i = healthy();
  i.recipes.push({ id: 'b', name: 'Tarta', foodCostPct: '35', targetFoodCostPct: '30', costPerServing: '2', marginPct: '65', marginPerServing: '4' });
  const a = (q: string) => answerQuestion(q, i);
  assert.match(a('¿Qué platos son menos rentables?').title, /Tarta es tu plato menos rentable/);
  assert.match(sp(a('¿Cómo voy este mes?').title), /noviembre 2026: beneficio de 1\.?500,00 €/);
  assert.equal(a('¿Cómo voy este mes?').facts.find((f) => f.label === 'Materia prima')!.basis, 'estimate');
  assert.match(a('¿En qué gasto más?').title, /Alquiler/);
  assert.match(a('¿Qué tengo que reponer?').title, /nada que reponer/);
  assert.match(a('¿Qué ingredientes han subido de precio?').title, /No hay subidas/);
  const noSup = a('¿Dónde compro más barato?');
  assert.match(noSup.title, /Aún no puedo comparar/);
  assert.equal(noSup.facts[0]!.basis, 'missing');
  const nope = a('cuéntame un chiste');
  assert.equal(nope.understood, false);
  assert.match(nope.paragraphs.join(' '), /no un modelo de lenguaje/);

  i.supplierGaps = [{ ingredient: 'Tomate', unit: 'kg', cheapest: { supplier: 'A', cost: '2.4' }, priciest: { supplier: 'B', cost: '2.64' }, gapPct: '10' }, { ingredient: 'Aceite', unit: 'l', cheapest: { supplier: 'A', cost: '6' }, priciest: { supplier: 'C', cost: '7' }, gapPct: '16.7' }];
  assert.match(a('¿Qué proveedor es más barato para el tomate?').title, /Comparación de Tomate/);
  assert.match(a('¿Dónde compro más barato?').title, /Dónde hay más diferencia/);

  const empty = healthy();
  empty.finance.hasEntries = false;
  empty.recipes = [{ id: 'x', name: 'Sopa', foodCostPct: null, targetFoodCostPct: '30', costPerServing: '1', marginPct: null, marginPerServing: null }];
  empty.finance.lastExpenses = [];
  for (const q of ['¿Cómo voy este mes?', '¿Qué platos son menos rentables?', '¿En qué gasto más?']) {
    const r = answerQuestion(q, empty);
    assert.equal(r.facts[0]!.basis, 'missing', q);
  }
});

// ───────────── Servicio (con datos reales en SQLite) ─────────────

function setup() {
  const repo = new SqliteRepository(':memory:');
  const now = () => new Date('2026-12-07T10:00:00.000Z');
  const kitchen = new KitchenService({ repo, now });
  const purchasing = new PurchasingService({ repo, now });
  const finance = new FinanceService({ repo, now });
  const advisor = new AdvisorService({ repo, kitchen, purchasing, finance, now });
  return { repo, kitchen, purchasing, finance, advisor, now };
}

async function seed(c: ReturnType<typeof setup>) {
  const tomate = must(await c.kitchen.createIngredient({ name: 'Tomate', category: 'Verdura', supplier: '', purchasePrice: '2', purchaseQuantity: '1', purchaseUnit: 'kg', consumptionUnit: 'g', wastePct: '0' }));
  const sal = must(await c.kitchen.createIngredient({ name: 'Sal', category: 'Despensa', supplier: '', purchasePrice: '1', purchaseQuantity: '1', purchaseUnit: 'kg', consumptionUnit: 'g', wastePct: '0' }));
  const recipe = must(await c.kitchen.createRecipe({
    name: 'Ensalada', description: '', category: 'Entrantes', servings: 1, vatRatePct: '10', sellingPriceGross: '4.40', targetFoodCostPct: '11',
    lines: [{ ingredientId: tomate.id, quantity: '200', unit: 'g' }],
  }));
  const noPrice = must(await c.kitchen.createRecipe({ name: 'Sopa', description: '', category: 'Entrantes', servings: 1, vatRatePct: '10', sellingPriceGross: null, targetFoodCostPct: '30', lines: [{ ingredientId: tomate.id, quantity: '100', unit: 'g' }] }));
  return { tomate, sal, recipe, noPrice };
}

test('escenario de ingrediente: calcula el coste nuevo, detecta que supera el objetivo y NO guarda nada', async () => {
  const c = setup();
  const { tomate, recipe } = await seed(c);
  const s = must(await c.advisor.scenario({ type: 'ingredient_price', ingredientId: tomate.id, changePct: '20' }));
  assert.equal(s.kind, 'ingredient_price');
  assert.equal(s.rows.length, 2); // Ensalada y Sopa (la sopa no tiene precio)
  const ens = s.rows.find((r) => r.name === 'Ensalada')!;
  assert.ok(Decimal.parse(ens.costBefore).eq('0.4'));
  assert.ok(Decimal.parse(ens.costAfter).eq('0.48'));
  assert.ok(Decimal.parse(ens.foodCostBefore!).round(4).eq('10')); // 0,40 / 4,00 neto
  assert.ok(Decimal.parse(ens.foodCostAfter!).round(4).eq('12'));
  assert.equal(ens.crossesTarget, true); // 10 % → 12 % con objetivo 11 %
  assert.match(s.summary.join(' '), /Ensalada/);
  const sopa = s.rows.find((r) => r.name === 'Sopa')!;
  assert.equal(sopa.foodCostAfter, null);
  assert.equal(sopa.crossesTarget, false);
  assert.ok(s.caveats.some((x) => /no se ha cambiado ningún precio/.test(x)));
  // Nada cambió en la base de datos.
  assert.equal((await c.repo.listIngredients()).find((i) => i.id === tomate.id)!.purchasePrice, '2');
  assert.ok(Decimal.parse((await c.repo.listRecipes()).find((r) => r.id === recipe.id)!.sellingPriceGross!).eq('4.4'));
  assert.equal((await c.repo.listPriceHistory(tomate.id)).length, 1); // solo el registro inicial: la simulación no escribe histórico
  // Bajada de precio: no cruza el objetivo; ingrediente sin platos.
  const down = must(await c.advisor.scenario({ type: 'ingredient_price', ingredientId: tomate.id, changePct: '-10' }));
  assert.equal(down.rows.find((r) => r.name === 'Ensalada')!.crossesTarget, false);
  const unused = must(await c.advisor.scenario({ type: 'ingredient_price', ingredientId: (await c.repo.listIngredients()).find((i) => i.name === 'Sal')!.id, changePct: '50' }));
  assert.equal(unused.rows.length, 0);
  assert.match(unused.summary[0]!, /no se usa en ningún plato/);
});

test('escenario de plato: nuevo food cost y margen con la fórmula del motor, y validaciones', async () => {
  const c = setup();
  const { recipe, noPrice } = await seed(c);
  const s = must(await c.advisor.scenario({ type: 'dish_price', recipeId: recipe.id, changePct: '10' }));
  const r = s.rows[0]!;
  assert.match(sp(s.title), /4,40 € a 4,84 €/);
  assert.ok(Decimal.parse(r.foodCostAfter!).round(4).eq('9.0909')); // 0,40 / (4,84/1,10 = 4,40)
  assert.ok(Decimal.parse(r.marginAfter!).round(2).eq('90.91'));
  assert.match(s.summary[0]!, /Cumpliría el objetivo/);
  const worse = must(await c.advisor.scenario({ type: 'dish_price', recipeId: recipe.id, changePct: '-50' }));
  assert.match(worse.summary[0]!, /No cumpliría el objetivo/);
  assert.equal(worse.rows[0]!.crossesTarget, true);

  const bad = async (body: unknown, status: number) => { const r2 = await c.advisor.scenario(body); assert.ok(!r2.ok && r2.status === status, JSON.stringify(body)); return r2; };
  await bad({ type: 'dish_price', recipeId: noPrice.id, changePct: '10' }, 400); // sin precio de venta
  await bad({ type: 'dish_price', recipeId: recipe.id, changePct: '-100' }, 400);
  await bad({ type: 'dish_price', recipeId: recipe.id, changePct: '501' }, 400);
  await bad({ type: 'dish_price', recipeId: recipe.id, changePct: 'abc' }, 400);
  await bad({ type: 'dish_price', recipeId: 'nope', changePct: '5' }, 404);
  await bad({ type: 'ingredient_price', ingredientId: 'nope', changePct: '5' }, 404);
  await bad({ type: 'otro' }, 400);
  await bad(null, 400);
});

test('insights con datos reales: detecta las situaciones creadas y nunca modifica nada', async () => {
  const c = setup();
  const { tomate, recipe } = await seed(c);
  const sup1 = must(await c.purchasing.createSupplier({ name: 'Pepe', active: true }));
  const sup2 = must(await c.purchasing.createSupplier({ name: 'Mar y Tierra', active: true }));
  let k = 0;
  const buy = async (sup: string, date: string, price: string, receive: boolean) => {
    const p = must(await c.purchasing.createPurchase({ idempotencyKey: `adv-${++k}-abcdefgh`, supplierId: sup, date, documentNumber: `D${k}`, notes: '', lines: [{ ingredientId: tomate.id, quantity: '10', unit: 'kg', unitPrice: price, discountPct: '0', vatPct: '10' }] })).purchase;
    if (receive) must(await c.purchasing.receivePurchase(p.id, { idempotencyKey: `adv-r-${k}-abcdefgh` }));
  };
  await buy(sup1.id, '2026-11-10', '2.40', true);
  await buy(sup2.id, '2026-11-12', '2.64', true);
  await buy(sup1.id, '2026-11-20', '2.40', false); // pendiente de hace 17 días
  must(await c.finance.createEntry({ kind: 'income', date: '2026-11-15', category: 'Ventas en sala', description: '', net: '400', vatPct: '10', paymentMethod: null, notes: '' }));
  must(await c.finance.createEntry({ kind: 'expense', date: '2026-11-01', category: 'Alquiler', description: '', net: '800', vatPct: '21', paymentMethod: null, notes: '' }));
  must(await c.kitchen.updateIngredient(tomate.id, { name: 'Tomate', category: 'Verdura', supplier: '', purchasePrice: '2.64', purchaseQuantity: '1', purchaseUnit: 'kg', consumptionUnit: 'g', wastePct: '0' }));

  const before = JSON.stringify([await c.repo.listIngredients(), await c.repo.listRecipes(), await c.repo.listPurchases(), await c.repo.listFinanceEntries()]);
  const view = must(await c.advisor.insights());
  const got = view.insights.map((x) => x.id);
  for (const id of ['purchases-pending-old', 'supplier-gap', 'result-negative']) assert.ok(got.includes(id), `falta ${id}: ${got.join(',')}`);
  assert.equal(view.coverage.recipes, 2);
  assert.equal(view.coverage.financeEntries, 2);
  assert.ok(view.suggestedQuestions.length >= 5);
  const neg = view.insights.find((x) => x.id === 'result-negative')!;
  assert.match(neg.title, /noviembre 2026/);
  assert.equal(JSON.stringify([await c.repo.listIngredients(), await c.repo.listRecipes(), await c.repo.listPurchases(), await c.repo.listFinanceEntries()]), before, 'Brandium AI no modifica datos');
  void recipe;

  const ans = must(await c.advisor.ask({ question: '¿Dónde compro más barato el tomate?' }));
  assert.match(sp(ans.paragraphs.join(' ')), /Pepe a 2,40 €\/kg frente a Mar y Tierra a 2,64 €\/kg/);
  for (const bad of [{}, { question: '' }, { question: 5 }, { question: 'x'.repeat(301) }, null]) assert.ok(!(await c.advisor.ask(bad)).ok);
});

test('stock desconocido no es stock agotado: sin movimientos se pide registrar, no se avisa de reponer', () => {
  const i = healthy();
  i.untrackedStock = ['Cebolla', 'Lechuga'];
  const r = buildInsights(i);
  assert.deepEqual(r.map((x) => x.id), ['stock-untracked']);
  assert.equal(r[0]!.facts[0]!.basis, 'missing');
  assert.match(r[0]!.detail, /No sé si están agotados/);
  const a = answerQuestion('¿Qué tengo que reponer?', i);
  assert.match(a.title, /nada que reponer/);
  assert.match(a.paragraphs.join(' '), /2 ingredientes no tienen existencias registradas/);
  assert.equal(a.facts[0]!.basis, 'missing');
});

test('negocio vacío: no inventa nada y dice qué falta', async () => {
  const c = setup();
  const v = must(await c.advisor.insights());
  assert.deepEqual(v.insights.map((x) => x.id), ['finance-no-data']);
  assert.deepEqual(v.coverage, { recipes: 0, ingredientsWithStock: 0, purchases: 0, financeEntries: 0 });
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
  const reports = new ReportsService({ kitchen: c.kitchen, purchasing: c.purchasing, finance: c.finance, now: c.now });
  server = createApp(c.kitchen, webRoot, c.purchasing, c.finance, reports, c.advisor);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => { server.close(); repo.close(); });

async function api(method: string, path: string, body?: unknown) {
  const res = await fetch(url + path, { method, headers: body !== undefined ? { 'Content-Type': 'application/json' } : {}, body: body === undefined ? undefined : JSON.stringify(body) });
  const t = await res.text();
  return { status: res.status, json: t ? JSON.parse(t) : null };
}

test('API de Brandium AI: insights, pregunta, simulación y errores', async () => {
  const ins = await api('GET', '/api/ai/insights');
  assert.equal(ins.status, 200);
  assert.ok(Array.isArray(ins.json.insights) && ins.json.suggestedQuestions.length > 0);
  const ask = await api('POST', '/api/ai/ask', { question: '¿Qué platos son menos rentables?' });
  assert.equal(ask.status, 200);
  assert.equal(ask.json.understood, true);
  assert.equal((await api('POST', '/api/ai/ask', { question: '' })).status, 400);
  assert.equal((await api('POST', '/api/ai/ask', {})).status, 400);
  const ing = (await api('GET', '/api/ingredients')).json.find((i: { name: string }) => i.name === 'Tomate');
  const sim = await api('POST', '/api/ai/scenario', { type: 'ingredient_price', ingredientId: ing.id, changePct: '20' });
  assert.equal(sim.status, 200);
  assert.equal(sim.json.rows.length, 2);
  assert.equal((await api('POST', '/api/ai/scenario', { type: 'ingredient_price', ingredientId: ing.id, changePct: '999' })).status, 400);
  assert.equal((await api('GET', '/api/ai/ask')).status, 405);
  assert.equal((await api('POST', '/api/ai/insights', {})).status, 405);
});
