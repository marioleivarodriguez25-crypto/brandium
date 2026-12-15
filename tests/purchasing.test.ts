import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SqliteRepository, SCHEMA_VERSION } from '../src/data/sqlite.ts';
import type { Repository } from '../src/data/repository.ts';
import { KitchenService } from '../src/services/kitchenService.ts';
import { PurchasingService } from '../src/services/purchasingService.ts';
import type { ServiceResult } from '../src/services/result.ts';
import type { IngredientView, PurchaseView, RecipeView, Supplier } from '../src/shared/types.ts';

function setup(opts: { repo?: Repository; start?: string } = {}) {
  const repo = opts.repo ?? new SqliteRepository(':memory:');
  const clock = { t: new Date(opts.start ?? '2026-12-05T10:00:00.000Z').getTime() };
  const now = () => new Date(clock.t);
  const kitchen = new KitchenService({ repo, now });
  const purchasing = new PurchasingService({ repo, now });
  return { repo, clock, kitchen, purchasing };
}
type Ctx = ReturnType<typeof setup>;

function must<T>(r: ServiceResult<T>): T {
  assert.ok(r.ok, r.ok ? '' : `${r.status} ${r.error} ${JSON.stringify(r.errors ?? r.items ?? '')}`);
  return r.value;
}

function failed<T>(r: ServiceResult<T>, status: number) {
  assert.ok(!r.ok, 'se esperaba un error');
  if (!r.ok) assert.equal(r.status, status, r.error);
  return r.ok ? ({} as never) : r;
}

async function mkIngredient(c: Ctx, over: Record<string, unknown> = {}): Promise<IngredientView> {
  return must(
    await c.kitchen.createIngredient({
      name: 'Tomate', category: 'Verdura', supplier: '', purchasePrice: '2', purchaseQuantity: '1',
      purchaseUnit: 'kg', consumptionUnit: 'g', wastePct: '0', ...over,
    }),
  );
}

async function mkSupplier(c: Ctx, name = 'Frutas Pepe', over: Record<string, unknown> = {}): Promise<Supplier> {
  return must(await c.purchasing.createSupplier({ name, ...over }));
}

const line = (ingredientId: string, over: Record<string, unknown> = {}) => ({
  ingredientId, quantity: '10', unit: 'kg', unitPrice: '2', discountPct: '0', vatPct: '10', ...over,
});

let keyN = 0;
const key = () => `clave-test-${++keyN}-abcdefgh`;

async function mkPurchase(c: Ctx, supplierId: string, lines: object[], over: Record<string, unknown> = {}): Promise<PurchaseView> {
  const r = must(await c.purchasing.createPurchase({ supplierId, date: '2026-12-05', lines, ...over }));
  return r.purchase;
}

async function receive(c: Ctx, id: string) {
  return must(await c.purchasing.receivePurchase(id));
}

async function row(c: Ctx, ingredientId: string) {
  const inv = await c.purchasing.inventory();
  const r = inv.rows.find((x) => x.ingredientId === ingredientId);
  assert.ok(r);
  return r;
}

async function ingredientOf(c: Ctx, id: string) {
  const i = await c.repo.getIngredient(id);
  assert.ok(i);
  return i;
}

async function mkRecipe(c: Ctx, ingredientId: string, qty = '100', over: Record<string, unknown> = {}): Promise<RecipeView> {
  return must(
    await c.kitchen.createRecipe({
      name: 'Tosta', description: '', category: 'Desayunos', servings: 1, vatRatePct: '10',
      sellingPriceGross: '5.50', targetFoodCostPct: '30', lines: [{ ingredientId, quantity: qty, unit: 'g' }], ...over,
    }),
  );
}

// ═════════════ Compras pendientes y recepción ═════════════

test('una compra PENDIENTE no aumenta existencias, ni cambia el coste, ni crea histórico', async () => {
  const c = setup();
  const tomato = await mkIngredient(c);
  const s = await mkSupplier(c);
  const p = await mkPurchase(c, s.id, [line(tomato.id, { unitPrice: '2.5' })]);
  assert.equal(p.status, 'pending');
  assert.equal((await row(c, tomato.id)).stock, '0');
  assert.equal((await ingredientOf(c, tomato.id)).purchasePrice, '2');
  assert.equal(must(await c.kitchen.priceHistory(tomato.id)).length, 1); // solo el alta del ingrediente
  assert.equal(must(await c.purchasing.listMovements(tomato.id)).length, 0);
});

test('recibir una compra: suma existencias, crea movimiento con su referencia y actualiza coste e histórico', async () => {
  const c = setup();
  const tomato = await mkIngredient(c);
  const s = await mkSupplier(c);
  const p = await mkPurchase(c, s.id, [line(tomato.id, { quantity: '10', unitPrice: '2.5' })], { documentNumber: 'F-100' });
  c.clock.t += 60_000;
  const r = await receive(c, p.id);

  assert.equal(r.alreadyReceived, false);
  assert.equal(r.movementCount, 1);
  assert.equal(r.purchase.status, 'received');

  const inv = await row(c, tomato.id);
  assert.equal(inv.stock, '10');
  assert.equal(inv.status, 'ok');
  assert.equal(inv.costPerUnit, '2.5');
  assert.equal(inv.value, '25');

  const moves = must(await c.purchasing.listMovements(tomato.id));
  assert.equal(moves.length, 1);
  assert.equal(moves[0]?.type, 'purchase_in');
  assert.equal(moves[0]?.purchaseId, p.id);
  assert.equal(moves[0]?.documentNumber, 'F-100');
  assert.equal(moves[0]?.stockBeforeBase, '0');
  assert.equal(moves[0]?.stockAfterBase, '10000');

  const hist = must(await c.kitchen.priceHistory(tomato.id));
  assert.equal(hist.length, 2);
  assert.equal(hist[1]?.source, 'purchase');
  assert.equal(hist[1]?.purchaseId, p.id);
  assert.equal(hist[1]?.purchasePrice, '2.5');
  assert.equal(hist[0]?.source, 'manual');
});

test('ejemplo del enunciado: tomate 2 → 2,50 €/kg muestra qué recetas se encarecen y cuánto, sin tocar recetas ni PVP', async () => {
  const c = setup();
  const tomato = await mkIngredient(c);
  const s = await mkSupplier(c);
  const recipe = await mkRecipe(c, tomato.id, '100');
  const other = await mkIngredient(c, { name: 'Sal', purchasePrice: '1' });
  await mkRecipe(c, other.id, '10', { name: 'Sin tomate' });
  const recipeBefore = await c.repo.getRecipe(recipe.id);

  const p = await mkPurchase(c, s.id, [line(tomato.id, { unitPrice: '2.5' })]);
  const r = await receive(c, p.id);

  assert.equal(r.costChanges.length, 1);
  const ch = r.costChanges[0];
  assert.equal(ch?.previousPurchasePrice, '2');
  assert.equal(ch?.newPurchasePrice, '2.5');
  assert.equal(ch?.changePct, '25');

  assert.equal(r.recipeImpacts.length, 1); // la receta sin tomate no aparece
  const imp = r.recipeImpacts[0];
  assert.equal(imp?.name, 'Tosta');
  assert.deepEqual(imp?.causedBy, ['Tomate']);
  assert.equal(imp?.before.costPerServing, '0.2');
  assert.equal(imp?.after.costPerServing, '0.25');
  assert.equal(imp?.costDeltaPerServing, '0.05');
  // Food Cost y margen empeoran; el recomendado sube
  assert.ok(Number(imp?.after.foodCostPct) > Number(imp?.before.foodCostPct));
  assert.ok(Number(imp?.after.grossMarginPerServing) < Number(imp?.before.grossMarginPerServing));
  assert.ok(Number(imp?.after.recommendedGrossPrice) > Number(imp?.before.recommendedGrossPrice));
  // el precio de venta guardado y la receta NO se modifican silenciosamente
  assert.equal(imp?.sellingPriceGross, '5.5');
  assert.deepEqual(await c.repo.getRecipe(recipe.id), recipeBefore);

  // y la receta, leída después, ya refleja el nuevo coste (cálculo vivo, no copia)
  const after = must(await c.kitchen.getRecipe(recipe.id));
  assert.equal(after.costPerServing, '0.25');
});

test('recibir dos veces (reabrir y volver a pulsar) NO duplica entradas, costes ni histórico', async () => {
  const c = setup();
  const tomato = await mkIngredient(c);
  const s = await mkSupplier(c);
  const p = await mkPurchase(c, s.id, [line(tomato.id, { unitPrice: '2.5' })]);
  await receive(c, p.id);
  const again = await receive(c, p.id);
  assert.equal(again.alreadyReceived, true);
  assert.equal(again.movementCount, 0);
  assert.equal((await row(c, tomato.id)).stock, '10');
  assert.equal(must(await c.purchasing.listMovements(tomato.id)).length, 1);
  assert.equal(must(await c.kitchen.priceHistory(tomato.id)).length, 2);
});

test('dos recepciones simultáneas de la misma compra solo aplican una', async () => {
  const c = setup();
  const tomato = await mkIngredient(c);
  const s = await mkSupplier(c);
  const p = await mkPurchase(c, s.id, [line(tomato.id, { unitPrice: '2.5' })]);
  const [a, b] = await Promise.all([c.purchasing.receivePurchase(p.id), c.purchasing.receivePurchase(p.id)]);
  assert.ok(a.ok && b.ok);
  assert.equal([a.value, b.value].filter((x) => !x.alreadyReceived).length, 1);
  assert.equal((await row(c, tomato.id)).stock, '10');
  assert.equal(must(await c.purchasing.listMovements(tomato.id)).length, 1);
});

test('crear y recibir en un solo paso (receiveNow) y clave de idempotencia al crear', async () => {
  const c = setup();
  const tomato = await mkIngredient(c);
  const s = await mkSupplier(c);
  const k = key();
  const body = { supplierId: s.id, date: '2026-12-05', lines: [line(tomato.id)], receiveNow: true, idempotencyKey: k };
  const first = must(await c.purchasing.createPurchase(body));
  assert.equal(first.duplicate, false);
  assert.equal(first.purchase.status, 'received');
  assert.equal(first.receive?.movementCount, 1);

  const second = must(await c.purchasing.createPurchase(body)); // doble clic / reenvío
  assert.equal(second.duplicate, true);
  assert.equal(second.purchase.id, first.purchase.id);
  assert.equal((await row(c, tomato.id)).stock, '10');
  assert.equal(must(await c.purchasing.listPurchases()).purchases.length, 1);
});

test('atomicidad: si falla una escritura a mitad de la recepción no queda NADA aplicado', async () => {
  const real = new SqliteRepository(':memory:');
  const flaky = new Proxy(real, {
    get(target, prop, receiver) {
      if (prop === 'addPriceHistory') return async () => { throw new Error('fallo simulado de disco'); };
      const v = Reflect.get(target, prop, receiver);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  }) as Repository;
  const c = setup({ repo: real });
  const tomato = await mkIngredient(c);
  const s = await mkSupplier(c);
  const p = await mkPurchase(c, s.id, [line(tomato.id, { unitPrice: '2.5' })]);

  const broken = new PurchasingService({ repo: flaky, now: () => new Date(c.clock.t) });
  await assert.rejects(broken.receivePurchase(p.id), /fallo simulado/);

  assert.equal((await row(c, tomato.id)).stock, '0');
  assert.equal((await ingredientOf(c, tomato.id)).purchasePrice, '2');
  assert.equal(must(await c.purchasing.listMovements(tomato.id)).length, 0);
  assert.equal((await real.getPurchase(p.id))?.status, 'pending');
  // y tras el fallo se puede recibir con normalidad
  assert.equal((await receive(c, p.id)).movementCount, 1);
});

test('el descuento reduce el precio efectivo que pasa a ser el coste del ingrediente', async () => {
  const c = setup();
  const tomato = await mkIngredient(c);
  const s = await mkSupplier(c);
  const p = await mkPurchase(c, s.id, [line(tomato.id, { unitPrice: '3', discountPct: '10' })]);
  await receive(c, p.id);
  assert.equal((await ingredientOf(c, tomato.id)).purchasePrice, '2.7');
});

test('respeta el formato de compra del ingrediente (5 kg a 12 €) y las unidades distintas (g)', async () => {
  const c = setup();
  const tomato = await mkIngredient(c, { purchasePrice: '12', purchaseQuantity: '5' });
  const s = await mkSupplier(c);
  // 2,50 €/kg → 12,50 € por 5 kg
  await receive(c, (await mkPurchase(c, s.id, [line(tomato.id, { unitPrice: '2.5' })])).id);
  const ing = await ingredientOf(c, tomato.id);
  assert.equal(ing.purchasePrice, '12.5');
  assert.equal(ing.purchaseQuantity, '5');
  // compra expresada en gramos: 500 g a 0,003 €/g = 3 €/kg
  await receive(c, (await mkPurchase(c, s.id, [line(tomato.id, { quantity: '500', unit: 'g', unitPrice: '0.003' })], { date: '2026-12-06' })).id);
  assert.equal((await ingredientOf(c, tomato.id)).purchasePrice, '15');
  const inv = await row(c, tomato.id);
  assert.equal(inv.stock, '10.5'); // 10 kg + 0,5 kg
});

test('mismo precio: suma existencias pero no genera histórico ni cambios de coste', async () => {
  const c = setup();
  const tomato = await mkIngredient(c);
  const s = await mkSupplier(c);
  const r = await receive(c, (await mkPurchase(c, s.id, [line(tomato.id, { unitPrice: '2' })])).id);
  assert.equal(r.costChanges.length, 0);
  assert.equal(r.recipeImpacts.length, 0);
  assert.equal(must(await c.kitchen.priceHistory(tomato.id)).length, 1);
  assert.equal((await row(c, tomato.id)).stock, '10');
});

test('una compra recibida con fecha ANTERIOR a otra ya recibida suma existencias pero no cambia el coste', async () => {
  const c = setup();
  const tomato = await mkIngredient(c);
  const s = await mkSupplier(c);
  await receive(c, (await mkPurchase(c, s.id, [line(tomato.id, { unitPrice: '3' })], { date: '2026-12-10' })).id);
  const old = await receive(c, (await mkPurchase(c, s.id, [line(tomato.id, { unitPrice: '1' })], { date: '2026-12-01' })).id);
  assert.equal(old.costChanges.length, 0);
  assert.equal(old.costNotUpdated.length, 1);
  assert.equal(old.costNotUpdated[0]?.name, 'Tomate');
  assert.equal((await ingredientOf(c, tomato.id)).purchasePrice, '3');
  assert.equal((await row(c, tomato.id)).stock, '20');
});

test('línea con precio 0 (muestra gratuita): suma existencias, no pone el coste a 0', async () => {
  const c = setup();
  const tomato = await mkIngredient(c);
  const s = await mkSupplier(c);
  const r = await receive(c, (await mkPurchase(c, s.id, [line(tomato.id, { unitPrice: '0' })])).id);
  assert.equal(r.costNotUpdated.length, 1);
  assert.equal((await ingredientOf(c, tomato.id)).purchasePrice, '2');
  assert.equal((await row(c, tomato.id)).stock, '10');
});

// ═════════════ Edición, borrado y duplicados de compras ═════════════

test('editar una compra pendiente cambia sus líneas sin efecto en inventario; recibirla aplica la versión editada', async () => {
  const c = setup();
  const tomato = await mkIngredient(c);
  const s = await mkSupplier(c);
  const p = await mkPurchase(c, s.id, [line(tomato.id, { quantity: '10' })]);
  const edited = must(await c.purchasing.updatePurchase(p.id, { supplierId: s.id, date: '2026-12-05', lines: [line(tomato.id, { quantity: '4' })] }));
  assert.equal(edited.lines[0]?.quantity, '4');
  assert.equal((await row(c, tomato.id)).stock, '0');
  await receive(c, p.id);
  assert.equal((await row(c, tomato.id)).stock, '4');
});

test('una compra recibida solo admite editar documento y observaciones; cambiar líneas exige anular', async () => {
  const c = setup();
  const tomato = await mkIngredient(c);
  const s = await mkSupplier(c);
  const p = await mkPurchase(c, s.id, [line(tomato.id, { unitPrice: '2.5' })]);
  await receive(c, p.id);

  const lineChange = await c.purchasing.updatePurchase(p.id, { supplierId: s.id, date: '2026-12-05', lines: [line(tomato.id, { quantity: '99', unitPrice: '2.5' })] });
  failed(lineChange, 409);
  const dateChange = await c.purchasing.updatePurchase(p.id, { supplierId: s.id, date: '2026-12-06', lines: [line(tomato.id, { unitPrice: '2.5' })] });
  failed(dateChange, 409);

  const meta = must(await c.purchasing.updatePurchase(p.id, { supplierId: s.id, date: '2026-12-05', documentNumber: 'F-9', notes: 'revisada', lines: [line(tomato.id, { unitPrice: '2.5' })] }));
  assert.equal(meta.documentNumber, 'F-9');
  assert.equal(meta.notes, 'revisada');
  assert.equal(meta.status, 'received');
  assert.equal((await row(c, tomato.id)).stock, '10'); // la edición no duplica ni altera entradas
  assert.equal(must(await c.purchasing.listMovements(tomato.id)).length, 1);
});

test('el mismo número de factura del mismo proveedor no se puede registrar dos veces (salvo si la anterior está anulada)', async () => {
  const c = setup();
  const tomato = await mkIngredient(c);
  const s = await mkSupplier(c);
  const s2 = await mkSupplier(c, 'Otro Proveedor');
  const a = await mkPurchase(c, s.id, [line(tomato.id)], { documentNumber: 'A-1' });
  const dup = failed(await c.purchasing.createPurchase({ supplierId: s.id, date: '2026-12-05', documentNumber: 'a-1', lines: [line(tomato.id)] }), 409);
  assert.ok(dup.errors?.documentNumber);
  must(await c.purchasing.createPurchase({ supplierId: s2.id, date: '2026-12-05', documentNumber: 'A-1', lines: [line(tomato.id)] })); // otro proveedor: vale
  must(await c.purchasing.voidPurchase(a.id, { reason: 'Error de captura' }));
  must(await c.purchasing.createPurchase({ supplierId: s.id, date: '2026-12-05', documentNumber: 'A-1', lines: [line(tomato.id)] })); // la anulada libera el número
});

test('solo se pueden borrar compras pendientes; las recibidas y anuladas se conservan', async () => {
  const c = setup();
  const tomato = await mkIngredient(c);
  const s = await mkSupplier(c);
  const pending = await mkPurchase(c, s.id, [line(tomato.id)]);
  const received = await mkPurchase(c, s.id, [line(tomato.id)]);
  await receive(c, received.id);
  const voided = await mkPurchase(c, s.id, [line(tomato.id)]);
  must(await c.purchasing.voidPurchase(voided.id, { reason: 'x' }));

  must(await c.purchasing.deletePurchase(pending.id));
  failed(await c.purchasing.getPurchase(pending.id), 404);
  failed(await c.purchasing.deletePurchase(received.id), 409);
  failed(await c.purchasing.deletePurchase(voided.id), 409);
  failed(await c.purchasing.receivePurchase(voided.id), 409);
});

test('validaciones de compra: proveedor inexistente/inactivo, ingrediente inexistente, unidad incompatible', async () => {
  const c = setup();
  const tomato = await mkIngredient(c);
  const s = await mkSupplier(c);
  const gone = '99999999-9999-4999-8999-999999999999';
  assert.ok(failed(await c.purchasing.createPurchase({ supplierId: gone, date: '2026-12-05', lines: [line(tomato.id)] }), 400).errors?.supplierId);
  assert.ok(failed(await c.purchasing.createPurchase({ supplierId: s.id, date: '2026-12-05', lines: [line(gone)] }), 400).errors?.['lines.0.ingredientId']);
  assert.ok(failed(await c.purchasing.createPurchase({ supplierId: s.id, date: '2026-12-05', lines: [line(tomato.id, { unit: 'l' })] }), 400).errors?.['lines.0.unit']);
  must(await c.purchasing.updateSupplier(s.id, { name: s.name, active: false }));
  assert.ok(failed(await c.purchasing.createPurchase({ supplierId: s.id, date: '2026-12-05', lines: [line(tomato.id)] }), 400).errors?.supplierId);
});

test('listado de compras: filtros por proveedor, fecha, estado, importe y texto, con totales', async () => {
  const c = setup();
  const tomato = await mkIngredient(c);
  const s1 = await mkSupplier(c, 'Frutas Pepe');
  const s2 = await mkSupplier(c, 'Carnes Luis');
  const a = await mkPurchase(c, s1.id, [line(tomato.id, { quantity: '10', unitPrice: '2' })], { date: '2026-11-20', documentNumber: 'N-1' }); // 20 + 2
  await mkPurchase(c, s2.id, [line(tomato.id, { quantity: '5', unitPrice: '10' })], { date: '2026-12-02', documentNumber: 'C-7' }); // 50 + 5
  await receive(c, a.id);

  const all = must(await c.purchasing.listPurchases());
  assert.equal(all.totals.count, 2);
  assert.equal(all.totals.receivedNet, '20');
  assert.equal(all.totals.receivedTotal, '22');
  assert.equal(all.totals.pendingCount, 1);
  assert.equal(all.totals.pendingTotal, '55');

  assert.equal(must(await c.purchasing.listPurchases({ supplierId: s2.id })).purchases.length, 1);
  assert.equal(must(await c.purchasing.listPurchases({ status: 'received' })).purchases.length, 1);
  assert.equal(must(await c.purchasing.listPurchases({ from: '2026-12-01' })).purchases.length, 1);
  assert.equal(must(await c.purchasing.listPurchases({ to: '2026-11-30' })).purchases.length, 1);
  assert.equal(must(await c.purchasing.listPurchases({ minTotal: '30' })).purchases.length, 1);
  assert.equal(must(await c.purchasing.listPurchases({ maxTotal: '30' })).purchases.length, 1);
  assert.equal(must(await c.purchasing.listPurchases({ q: 'c-7' })).purchases.length, 1);
  assert.equal(must(await c.purchasing.listPurchases({ q: 'pepe' })).purchases.length, 1);
  failed(await c.purchasing.listPurchases({ from: 'ayer' }), 400);
  failed(await c.purchasing.listPurchases({ minTotal: 'mucho' }), 400);
});

// ═════════════ Anulación ═════════════

test('anular una compra recibida revierte existencias con movimientos compensatorios y restaura el coste, conservando el historial', async () => {
  const c = setup();
  const tomato = await mkIngredient(c);
  const s = await mkSupplier(c);
  const recipe = await mkRecipe(c, tomato.id);
  const p = await mkPurchase(c, s.id, [line(tomato.id, { unitPrice: '2.5' })]);
  c.clock.t += 1000;
  await receive(c, p.id);
  c.clock.t += 1000;
  const v = must(await c.purchasing.voidPurchase(p.id, { reason: 'Albarán duplicado' }));

  assert.equal(v.purchase.status, 'voided');
  assert.equal(v.movementCount, 1);
  assert.equal(v.costsRestored.length, 1);
  assert.equal((await row(c, tomato.id)).stock, '0');
  assert.equal((await ingredientOf(c, tomato.id)).purchasePrice, '2');
  assert.equal(must(await c.kitchen.getRecipe(recipe.id)).costPerServing, '0.2');

  const moves = must(await c.purchasing.listMovements(tomato.id));
  assert.deepEqual(moves.map((m) => m.type), ['void_reversal', 'purchase_in']); // se conserva la entrada original
  assert.equal(moves[0]?.purchaseId, p.id);
  const hist = must(await c.kitchen.priceHistory(tomato.id));
  assert.deepEqual(hist.map((h) => h.source), ['manual', 'purchase', 'void']);
  failed(await c.purchasing.voidPurchase(p.id, { reason: 'otra vez' }), 409);
  assert.equal(must(await c.purchasing.listMovements(tomato.id)).length, 2);
});

test('anular exige motivo, y si ya se consumió mercancía no deja stock negativo sin autorización', async () => {
  const c = setup();
  const tomato = await mkIngredient(c);
  const s = await mkSupplier(c);
  const p = await mkPurchase(c, s.id, [line(tomato.id, { quantity: '10' })]);
  await receive(c, p.id);
  must(await c.purchasing.registerMovement(tomato.id, { type: 'manual_out', quantity: '8', unit: 'kg' })); // quedan 2 kg

  assert.ok(failed(await c.purchasing.voidPurchase(p.id, {}), 400).errors?.reason);
  const blocked = failed(await c.purchasing.voidPurchase(p.id, { reason: 'Error' }), 409);
  assert.equal(blocked.items?.length, 1);
  assert.equal((await row(c, tomato.id)).stock, '2');
  assert.equal((await c.repo.getPurchase(p.id))?.status, 'received'); // nada cambió

  const forced = must(await c.purchasing.voidPurchase(p.id, { reason: 'Error', allowNegative: true, negativeReason: 'Ya se usó' }));
  assert.equal(forced.purchase.status, 'voided');
  assert.equal((await row(c, tomato.id)).stock, '-8');
  const moves = await c.repo.listMovements({ ingredientId: tomato.id });
  assert.equal(moves[0]?.negativeAuthorized, true);
  assert.equal(moves[0]?.negativeReason, 'Ya se usó');
});

test('anular no restaura un coste que cambió después por otra compra', async () => {
  const c = setup();
  const tomato = await mkIngredient(c);
  const s = await mkSupplier(c);
  const first = await mkPurchase(c, s.id, [line(tomato.id, { unitPrice: '2.5' })], { date: '2026-12-01' });
  await receive(c, first.id);
  c.clock.t += 1000;
  await receive(c, (await mkPurchase(c, s.id, [line(tomato.id, { unitPrice: '3' })], { date: '2026-12-02' })).id);
  const v = must(await c.purchasing.voidPurchase(first.id, { reason: 'Error' }));
  assert.equal(v.costsRestored.length, 0);
  assert.equal(v.costsKept.length, 1);
  assert.equal((await ingredientOf(c, tomato.id)).purchasePrice, '3');
});

test('anular una compra pendiente no toca el inventario', async () => {
  const c = setup();
  const tomato = await mkIngredient(c);
  const s = await mkSupplier(c);
  const p = await mkPurchase(c, s.id, [line(tomato.id)]);
  const v = must(await c.purchasing.voidPurchase(p.id, { reason: 'Pedido cancelado' }));
  assert.equal(v.movementCount, 0);
  assert.equal((await row(c, tomato.id)).stock, '0');
});

// ═════════════ Movimientos manuales ═════════════

async function stocked(c: Ctx, qty = '10') {
  const tomato = await mkIngredient(c);
  const s = await mkSupplier(c, `Proveedor ${++keyN}`);
  await receive(c, (await mkPurchase(c, s.id, [line(tomato.id, { quantity: qty })])).id);
  return tomato;
}

test('salida manual, merma, ajuste y corrección actualizan existencias y dejan traza', async () => {
  const c = setup();
  const t = await stocked(c, '10');
  const out = must(await c.purchasing.registerMovement(t.id, { type: 'manual_out', quantity: '2', unit: 'kg', reason: 'Servicio' }));
  assert.equal(out.row.stock, '8');
  assert.equal(out.movement.quantityBase, '-2000');
  assert.equal(out.movement.quantityInUnit, '-2');
  assert.equal(out.movement.reason, 'Servicio');

  const waste = must(await c.purchasing.registerMovement(t.id, { type: 'waste', quantity: '500', unit: 'g', reason: 'Caducado' }));
  assert.equal(waste.row.stock, '7.5');

  const up = must(await c.purchasing.registerMovement(t.id, { type: 'adjustment', quantity: '1', unit: 'kg', direction: 'in', reason: 'Hallado en cámara' }));
  assert.equal(up.row.stock, '8.5');
  const down = must(await c.purchasing.registerMovement(t.id, { type: 'adjustment', quantity: '0.5', unit: 'kg', direction: 'out', reason: 'Rotura' }));
  assert.equal(down.row.stock, '8');

  const fix = must(await c.purchasing.registerMovement(t.id, { type: 'correction', quantity: '6', unit: 'kg', reason: 'Recuento físico' }));
  assert.equal(fix.row.stock, '6');
  assert.equal(fix.movement.quantityBase, '-2000'); // variación = recuento − existencias previas
  assert.equal(fix.movement.quantity, '6'); // y se conserva el recuento introducido
  assert.equal(fix.movement.stockBeforeBase, '8000');
  assert.equal(fix.movement.stockAfterBase, '6000');

  const moves = must(await c.purchasing.listMovements(t.id));
  assert.equal(moves.length, 6); // 1 compra + 5 manuales
  assert.deepEqual(moves.map((m) => m.type), ['correction', 'adjustment', 'adjustment', 'waste', 'manual_out', 'purchase_in']); // más reciente primero
});

test('la corrección a 0 deja el ingrediente SIN EXISTENCIAS y una corrección sin diferencia se rechaza', async () => {
  const c = setup();
  const t = await stocked(c, '3');
  failed(await c.purchasing.registerMovement(t.id, { type: 'correction', quantity: '3', unit: 'kg', reason: 'Recuento' }), 400);
  const zero = must(await c.purchasing.registerMovement(t.id, { type: 'correction', quantity: '0', unit: 'kg', reason: 'No queda nada' }));
  assert.equal(zero.row.status, 'out');
});

test('existencias negativas: bloqueadas sin autorización; con autorización exigen explicación y quedan marcadas', async () => {
  const c = setup();
  const t = await stocked(c, '2');
  const blocked = failed(await c.purchasing.registerMovement(t.id, { type: 'manual_out', quantity: '5', unit: 'kg' }), 409);
  assert.equal(blocked.items?.length, 1);
  assert.equal((await row(c, t.id)).stock, '2'); // no se aplicó
  assert.equal(must(await c.purchasing.listMovements(t.id)).length, 1);

  failed(await c.purchasing.registerMovement(t.id, { type: 'manual_out', quantity: '5', unit: 'kg', allowNegative: true }), 400); // sin explicación

  const forced = must(await c.purchasing.registerMovement(t.id, { type: 'manual_out', quantity: '5', unit: 'kg', allowNegative: true, negativeReason: 'Se sirvió antes de registrar la entrega' }));
  assert.equal(forced.row.stock, '-3');
  assert.equal(forced.row.status, 'out');
  assert.equal(forced.row.value, '0'); // las existencias negativas no restan valor
  assert.equal(forced.movement.negativeAuthorized, true);
  assert.equal(forced.movement.negativeReason, 'Se sirvió antes de registrar la entrega');

  // autorizar "por si acaso" no marca como negativo un movimiento que no lo es
  const t2 = await stocked(c, '5');
  const normal = must(await c.purchasing.registerMovement(t2.id, { type: 'manual_out', quantity: '1', unit: 'kg', allowNegative: true, negativeReason: 'por si acaso' }));
  assert.equal(normal.movement.negativeAuthorized, false);
  assert.equal(normal.movement.negativeReason, null);
});

test('idempotencia: reenviar el mismo movimiento (doble clic) no lo registra dos veces', async () => {
  const c = setup();
  const t = await stocked(c, '10');
  const body = { type: 'manual_out', quantity: '2', unit: 'kg', idempotencyKey: key() };
  const a = must(await c.purchasing.registerMovement(t.id, body));
  const b = must(await c.purchasing.registerMovement(t.id, body));
  assert.equal(a.duplicate, false);
  assert.equal(b.duplicate, true);
  assert.equal(b.movement.id, a.movement.id);
  assert.equal((await row(c, t.id)).stock, '8');
  assert.equal(must(await c.purchasing.listMovements(t.id)).length, 2);

  // la misma clave en otro ingrediente es un error, no un duplicado silencioso
  const other = await mkIngredient(c, { name: 'Cebolla' });
  failed(await c.purchasing.registerMovement(other.id, body), 409);
});

test('movimientos: unidad de otro tipo, ingrediente inexistente y cantidad no válida', async () => {
  const c = setup();
  const t = await stocked(c);
  assert.ok(failed(await c.purchasing.registerMovement(t.id, { type: 'manual_out', quantity: '1', unit: 'l' }), 400).errors?.unit);
  failed(await c.purchasing.registerMovement('99999999-9999-4999-8999-999999999999', { type: 'manual_out', quantity: '1', unit: 'kg' }), 404);
  failed(await c.purchasing.registerMovement(t.id, { type: 'manual_out', quantity: '0', unit: 'kg' }), 400);
  failed(await c.purchasing.registerMovement(t.id, { type: 'purchase_in', quantity: '1', unit: 'kg' }), 400); // las entradas solo vienen de compras recibidas
  failed(await c.purchasing.listMovements('99999999-9999-4999-8999-999999999999'), 404);
});

test('stock mínimo: estado "bajo" al llegar al mínimo y "sin existencias" a 0', async () => {
  const c = setup();
  const t = await stocked(c, '10');
  const low = must(await c.purchasing.setMinStock(t.id, { minStock: '8', unit: 'kg' }));
  assert.equal(low.status, 'ok');
  assert.equal(low.minStock, '8');
  assert.equal(must(await c.purchasing.registerMovement(t.id, { type: 'manual_out', quantity: '2', unit: 'kg' })).row.status, 'low');
  assert.equal(must(await c.purchasing.registerMovement(t.id, { type: 'manual_out', quantity: '6', unit: 'kg' })).row.status, 'low');
  assert.equal(must(await c.purchasing.registerMovement(t.id, { type: 'manual_out', quantity: '2', unit: 'kg' })).row.status, 'out');
  failed(await c.purchasing.setMinStock(t.id, { minStock: '-1', unit: 'kg' }), 400);
  const inv = await c.purchasing.inventory();
  assert.equal(inv.summary.outCount, 1);
  assert.equal(inv.summary.lowCount, 0);
});

// ═════════════ Proveedores ═════════════

test('proveedores: alta mínima, CIF/NIF opcional, nombre único y validación de contacto', async () => {
  const c = setup();
  const s = await mkSupplier(c, 'Frutas Pepe');
  assert.equal(s.taxId, null);
  assert.equal(s.active, true);
  const full = await mkSupplier(c, 'Pescados Mar', { taxId: 'b 12345678', contactName: 'Marta', phone: '+34 600 000 000', email: 'm@mar.es', address: 'Calle Mar 1', notes: 'Entrega lunes', active: true });
  assert.equal(full.taxId, 'B12345678');
  assert.ok(failed(await c.purchasing.createSupplier({ name: 'frutas pepe' }), 409).errors?.name); // sin distinguir mayúsculas
  assert.ok(failed(await c.purchasing.createSupplier({ name: 'X', email: 'mal' }), 400).errors?.email);
  failed(await c.purchasing.updateSupplier('99999999-9999-4999-8999-999999999999', { name: 'Z' }), 404);
  failed(await c.purchasing.updateSupplier(full.id, { name: 'FRUTAS PEPE' }), 409);
  const upd = must(await c.purchasing.updateSupplier(full.id, { name: 'Pescados del Mar', active: false }));
  assert.equal(upd.active, false);
  assert.equal(upd.createdAt, full.createdAt);
});

test('proveedores: no se inventan datos (solo lo introducido) y se puede borrar solo sin dependencias', async () => {
  const c = setup();
  const s = await mkSupplier(c, 'Sin datos');
  assert.deepEqual([s.taxId, s.contactName, s.phone, s.email, s.address], [null, null, null, null, null]);

  const used = await mkSupplier(c, 'Con compras');
  const tomato = await mkIngredient(c);
  await mkPurchase(c, used.id, [line(tomato.id)]);
  assert.match(failed(await c.purchasing.deleteSupplier(used.id), 409).error, /compras/);

  const linked = await mkSupplier(c, 'Con ingredientes');
  await mkIngredient(c, { name: 'Pimiento', supplierId: linked.id });
  assert.match(failed(await c.purchasing.deleteSupplier(linked.id), 409).error, /ingrediente/);

  must(await c.purchasing.deleteSupplier(s.id));
  failed(await c.purchasing.supplierDetail(s.id), 404);
  failed(await c.purchasing.deleteSupplier(s.id), 404);
});

test('asociar ingredientes a proveedores: por id, por nombre existente; nunca se crean proveedores desde texto libre', async () => {
  const c = setup();
  const s = await mkSupplier(c, 'Frutas Pepe');
  const byId = await mkIngredient(c, { name: 'Pera', supplierId: s.id });
  assert.equal(byId.supplierId, s.id);
  assert.equal(byId.supplier, 'Frutas Pepe');

  const byName = await mkIngredient(c, { name: 'Manzana', supplier: 'frutas pepe' });
  assert.equal(byName.supplierId, s.id);
  assert.equal(byName.supplier, 'Frutas Pepe');

  const free = await mkIngredient(c, { name: 'Kiwi', supplier: 'Proveedor desconocido' });
  assert.equal(free.supplierId, null);
  assert.equal(free.supplier, 'Proveedor desconocido');
  assert.equal((await c.purchasing.listSuppliers()).length, 1); // no apareció uno nuevo

  assert.ok(failed(await c.kitchen.createIngredient({ name: 'Uva', category: 'Fruta', supplier: '', supplierId: '99999999-9999-4999-8999-999999999999', purchasePrice: '1', purchaseQuantity: '1', purchaseUnit: 'kg', consumptionUnit: 'g', wastePct: '0' }), 400).errors?.supplierId);

  must(await c.purchasing.updateSupplier(s.id, { name: 'Frutería Pepe' })); // renombrar se refleja en sus ingredientes
  assert.equal((await ingredientOf(c, byId.id)).supplier, 'Frutería Pepe');
  const list = (await c.purchasing.listSuppliers()).find((x) => x.id === s.id);
  assert.equal(list?.ingredientCount, 2);
});

test('detalle de proveedor: historial de compras y de precios solo con compras RECIBIDAS', async () => {
  const c = setup();
  const tomato = await mkIngredient(c);
  const s = await mkSupplier(c);
  const a = await mkPurchase(c, s.id, [line(tomato.id, { quantity: '5', unitPrice: '2.4' })], { date: '2026-11-01', documentNumber: 'A' });
  await mkPurchase(c, s.id, [line(tomato.id, { unitPrice: '9' })], { date: '2026-12-01', documentNumber: 'B' }); // pendiente
  await receive(c, a.id);
  const d = must(await c.purchasing.supplierDetail(s.id));
  assert.equal(d.purchases.length, 2);
  assert.equal(d.priceHistory.length, 1);
  assert.equal(d.priceHistory[0]?.pricePerComparable, '2.4');
  assert.equal(d.priceHistory[0]?.comparableUnit, 'kg');
  assert.equal(d.totals.receivedCount, 1);
  assert.equal(d.totals.receivedNet, '12');
  assert.equal(d.totals.receivedTotal, '13.2');
});

// ═════════════ Comparador ═════════════

test('comparador de proveedores: 12 € por 5 kg frente a 26,40 € por 10 kg → gana 2,40 €/kg', async () => {
  const c = setup();
  const tomato = await mkIngredient(c);
  const a = await mkSupplier(c, 'Proveedor A');
  const b = await mkSupplier(c, 'Proveedor B');
  await receive(c, (await mkPurchase(c, a.id, [line(tomato.id, { quantity: '5', unitPrice: '2.4' })], { date: '2026-12-01' })).id); // 12 € / 5 kg
  await receive(c, (await mkPurchase(c, b.id, [line(tomato.id, { quantity: '10', unitPrice: '2.64' })], { date: '2026-12-02' })).id); // 26,40 € / 10 kg
  const cmp = must(await c.purchasing.compareSuppliers(tomato.id));
  assert.equal(cmp.error, null);
  assert.equal(cmp.comparableUnit, 'kg');
  assert.deepEqual(cmp.rows.map((r) => r.supplierName), ['Proveedor A', 'Proveedor B']);
  assert.equal(cmp.rows[0]?.costPerComparable, '2.4');
  assert.equal(cmp.rows[0]?.cheapest, true);
  assert.equal(cmp.rows[0]?.price, '12');
  assert.equal(cmp.rows[0]?.quantity, '5');
  assert.equal(cmp.rows[0]?.lastPurchaseDate, '2026-12-01');
  assert.equal(cmp.rows[1]?.costPerComparable, '2.64');
  assert.equal(cmp.rows[1]?.differencePct, '10');
});

test('comparador: usa la última compra de cada proveedor, ignora pendientes/anuladas y avisa si faltan datos', async () => {
  const c = setup();
  const tomato = await mkIngredient(c);
  const a = await mkSupplier(c, 'A');
  const b = await mkSupplier(c, 'B');
  const only = must(await c.purchasing.compareSuppliers(tomato.id));
  assert.ok(only.error);
  assert.equal(only.rows.length, 0);

  await receive(c, (await mkPurchase(c, a.id, [line(tomato.id, { unitPrice: '3' })], { date: '2026-11-01' })).id);
  await mkPurchase(c, b.id, [line(tomato.id, { unitPrice: '1' })]); // pendiente: no cuenta
  assert.ok(must(await c.purchasing.compareSuppliers(tomato.id)).error); // solo un proveedor con datos
  const bVoid = await mkPurchase(c, b.id, [line(tomato.id, { unitPrice: '1' })]);
  await receive(c, bVoid.id);
  must(await c.purchasing.voidPurchase(bVoid.id, { reason: 'x' })); // anulada: no cuenta
  assert.ok(must(await c.purchasing.compareSuppliers(tomato.id)).error);

  await receive(c, (await mkPurchase(c, b.id, [line(tomato.id, { unitPrice: '2' })], { date: '2026-11-05' })).id);
  await receive(c, (await mkPurchase(c, a.id, [line(tomato.id, { unitPrice: '1.5' })], { date: '2026-12-01' })).id); // más reciente de A
  const cmp = must(await c.purchasing.compareSuppliers(tomato.id));
  assert.equal(cmp.error, null);
  assert.equal(cmp.rows[0]?.supplierName, 'A');
  assert.equal(cmp.rows[0]?.costPerComparable, '1.5');
  failed(await c.purchasing.compareSuppliers('99999999-9999-4999-8999-999999999999'), 404);
});

test('comparador libre: normaliza formatos y rechaza unidades incompatibles o datos incompletos', async () => {
  const c = setup();
  const ok = must(c.purchasing.compareFreeOffers({ offers: [
    { label: 'Saco 10 kg', price: '26.40', quantity: '10', unit: 'kg' },
    { label: 'Caja 5 kg', price: '12', quantity: '5', unit: 'kg' },
    { label: 'Granel 500 g', price: '1.30', quantity: '500', unit: 'g' },
  ] }));
  assert.equal(ok.comparableUnit, 'kg');
  assert.equal(ok.results[0]?.label, 'Caja 5 kg');
  assert.equal(ok.results[0]?.costPerComparable, '2.4');
  assert.deepEqual(ok.results.map((r) => r.label), ['Caja 5 kg', 'Granel 500 g', 'Saco 10 kg']);
  assert.equal(ok.results[1]?.costPerComparable, '2.6'); // 1,30 € por 500 g = 2,60 €/kg
  assert.equal(ok.results[2]?.costPerComparable, '2.64');

  failed(c.purchasing.compareFreeOffers({ offers: [{ price: '1', quantity: '1', unit: 'kg' }, { price: '1', quantity: '1', unit: 'l' }] }), 400);
  failed(c.purchasing.compareFreeOffers({ offers: [{ price: '1', quantity: '1', unit: 'kg' }] }), 400);
  failed(c.purchasing.compareFreeOffers({ offers: [{ price: '', quantity: '0', unit: 'kg' }, { price: '1', quantity: '1', unit: 'kg' }] }), 400);
  failed(c.purchasing.compareFreeOffers({}), 400);
});

// ═════════════ Reglas sobre ingredientes e historial ═════════════

test('un ingrediente con compras o movimientos no se elimina; sin ellos sí', async () => {
  const c = setup();
  const t = await stocked(c);
  assert.match(failed(await c.kitchen.deleteIngredient(t.id), 409).error, /historial/);
  const free = await mkIngredient(c, { name: 'Libre' });
  must(await c.kitchen.deleteIngredient(free.id));
});

test('no se puede cambiar el tipo de unidad de compra con existencias, pero sí con otra unidad del mismo tipo', async () => {
  const c = setup();
  const t = await stocked(c, '10');
  const body = { name: 'Tomate', category: 'Verdura', supplier: '', purchasePrice: '2', purchaseQuantity: '1', purchaseUnit: 'l', consumptionUnit: 'ml', wastePct: '0' };
  failed(await c.kitchen.updateIngredient(t.id, body), 409);
  must(await c.kitchen.updateIngredient(t.id, { ...body, purchaseUnit: 'g', purchaseQuantity: '1000', consumptionUnit: 'g', purchasePrice: '2' }));
  assert.equal((await row(c, t.id)).stock, '10000'); // 10 kg = 10000 g, ahora en la nueva unidad
  // editar un ingrediente nunca toca sus existencias ni su mínimo
  assert.equal((await ingredientOf(c, t.id)).stockBase, '10000');
});

test('editar un ingrediente conserva su histórico previo y no pierde el vínculo con compras', async () => {
  const c = setup();
  const t = await stocked(c);
  const body = { name: 'Tomate pera', category: 'Verdura', supplier: '', purchasePrice: '2', purchaseQuantity: '1', purchaseUnit: 'kg', consumptionUnit: 'g', wastePct: '5' };
  must(await c.kitchen.updateIngredient(t.id, body));
  assert.equal(must(await c.purchasing.listMovements(t.id)).length, 1);
  assert.ok(must(await c.kitchen.priceHistory(t.id)).length >= 1);
  const p = must(await c.purchasing.listPurchases()).purchases[0];
  assert.equal(p?.lines[0]?.ingredientName, 'Tomate pera');
});

test('los datos demo no se borran si ya tienen compras o movimientos del usuario', async () => {
  const c = setup();
  must(await c.kitchen.loadDemoData());
  const demo = (await c.repo.listIngredients()).find((i) => i.isDemo);
  assert.ok(demo);
  const s = await mkSupplier(c);
  const p = await mkPurchase(c, s.id, [line(demo.id, { unit: demo.purchaseUnit, quantity: '1', unitPrice: '1' })]);
  await receive(c, p.id);
  must(await c.kitchen.deleteDemoData());
  assert.ok(await c.repo.getIngredient(demo.id)); // se conserva por tener historial
  assert.equal(must(await c.purchasing.listMovements(demo.id)).length, 1);
});

// ═════════════ Panel ═════════════

test('panel: valor del inventario, bajo mínimo, sin existencias, compras del mes y gasto por proveedor (solo datos reales)', async () => {
  const c = setup({ start: '2026-12-15T10:00:00.000Z' });
  const empty = await c.purchasing.dashboardExtras();
  assert.equal(empty.inventory.summary.hasStockData, false);
  assert.equal(empty.inventory.summary.totalValue, '0');
  assert.equal(empty.purchasing.monthCount, 0);
  assert.equal(empty.purchasing.latest.length, 0);

  const tomato = await mkIngredient(c);
  const onion = await mkIngredient(c, { name: 'Cebolla', purchasePrice: '1' });
  const salt = await mkIngredient(c, { name: 'Sal', purchasePrice: '1' });
  const a = await mkSupplier(c, 'A');
  const b = await mkSupplier(c, 'B');
  await receive(c, (await mkPurchase(c, a.id, [line(tomato.id, { quantity: '10', unitPrice: '2.5' })], { date: '2026-12-10' })).id); // 25 + 2,50
  await receive(c, (await mkPurchase(c, b.id, [line(onion.id, { quantity: '4', unitPrice: '1' })], { date: '2026-12-11' })).id); // 4 + 0,40
  await receive(c, (await mkPurchase(c, a.id, [line(salt.id, { quantity: '1', unitPrice: '9' })], { date: '2026-11-30' })).id); // mes anterior
  await mkPurchase(c, a.id, [line(tomato.id, { quantity: '1', unitPrice: '100' })], { date: '2026-12-12' }); // pendiente: no gasta
  must(await c.purchasing.setMinStock(onion.id, { minStock: '5', unit: 'kg' })); // 4 ≤ 5 → bajo
  must(await c.purchasing.registerMovement(salt.id, { type: 'manual_out', quantity: '1', unit: 'kg' })); // → sin existencias

  const d = await c.purchasing.dashboardExtras();
  assert.equal(d.inventory.summary.hasStockData, true);
  assert.equal(d.inventory.summary.totalValue, '29'); // 10 kg × 2,5 + 4 kg × 1 + 0 × 9
  assert.equal(d.inventory.summary.lowCount, 1);
  assert.equal(d.inventory.summary.outCount, 1);
  assert.deepEqual(d.inventory.attention.map((x) => [x.name, x.status]), [['Sal', 'out'], ['Cebolla', 'low']]);

  assert.equal(d.purchasing.month, '2026-12');
  assert.equal(d.purchasing.monthCount, 2);
  assert.equal(d.purchasing.monthNet, '29');
  assert.equal(d.purchasing.monthTotal, '31.9');
  assert.deepEqual(d.purchasing.bySupplier.map((x) => [x.name, x.net]), [['A', '25'], ['B', '4']]);
  assert.equal(d.purchasing.pendingCount, 1);
  assert.equal(d.purchasing.latest.length, 4);
  assert.equal(d.purchasing.latest[0]?.date, '2026-12-12');

  // la zona horaria del negocio decide el mes: 31 dic 23:30 UTC ya es enero en Madrid
  const ny = setup({ start: '2026-12-31T23:30:00.000Z' });
  assert.equal((await ny.purchasing.dashboardExtras()).purchasing.month, '2027-01');
});

// ═════════════ Migraciones ═════════════

const LEGACY_V0 = `
CREATE TABLE ingredients (id TEXT PRIMARY KEY, name TEXT NOT NULL, category TEXT NOT NULL, supplier TEXT,
  purchase_price TEXT NOT NULL, purchase_quantity TEXT NOT NULL, purchase_unit TEXT NOT NULL, consumption_unit TEXT NOT NULL,
  waste_pct TEXT NOT NULL, price_updated_at TEXT NOT NULL, is_demo INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE recipes (id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', category TEXT NOT NULL,
  servings INTEGER NOT NULL CHECK (servings >= 1), vat_rate_pct TEXT NOT NULL, selling_price_gross TEXT, target_food_cost_pct TEXT NOT NULL,
  is_demo INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE recipe_lines (recipe_id TEXT NOT NULL REFERENCES recipes(id) ON DELETE CASCADE, position INTEGER NOT NULL,
  ingredient_id TEXT NOT NULL REFERENCES ingredients(id) ON DELETE RESTRICT, quantity TEXT NOT NULL, unit TEXT NOT NULL,
  PRIMARY KEY (recipe_id, position), UNIQUE (recipe_id, ingredient_id));
CREATE TABLE ingredient_price_history (id TEXT PRIMARY KEY, ingredient_id TEXT NOT NULL REFERENCES ingredients(id) ON DELETE CASCADE,
  purchase_price TEXT NOT NULL, purchase_quantity TEXT NOT NULL, purchase_unit TEXT NOT NULL, waste_pct TEXT NOT NULL,
  consumption_unit TEXT NOT NULL, recorded_at TEXT NOT NULL);
`;

const T1 = '2026-11-01T09:00:00.000Z';

function legacyDb(file: string): void {
  const db = new DatabaseSync(file);
  db.exec(LEGACY_V0);
  const ing = db.prepare('INSERT INTO ingredients VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)');
  ing.run('a1', 'Tomate', 'Verdura', 'Frutas Pepe', '12', '5', 'kg', 'g', '20', T1, 0, T1, T1);
  ing.run('a2', 'Pera', 'Fruta', '  frutas pepe ', '3', '1', 'kg', 'g', '10', T1, 0, T1, T1); // mismo proveedor, otra grafía
  ing.run('a3', 'Aceite', 'Despensa', 'Aceites Sur', '20', '5', 'l', 'ml', '0', T1, 0, T1, T1);
  ing.run('a4', 'Sal', 'Despensa', null, '1', '1', 'kg', 'g', '0', T1, 0, T1, T1);
  ing.run('a5', 'Pan', 'Panadería', '   ', '2', '1', 'kg', 'g', '0', T1, 0, T1, T1);
  db.prepare('INSERT INTO recipes VALUES (?,?,?,?,?,?,?,?,?,?,?)').run('r1', 'Tosta', 'desc', 'Desayunos', 1, '10', '5.5', '30', 0, T1, T1);
  db.prepare('INSERT INTO recipe_lines VALUES (?,?,?,?,?)').run('r1', 0, 'a1', '100', 'g');
  db.prepare('INSERT INTO ingredient_price_history VALUES (?,?,?,?,?,?,?,?)').run('h1', 'a1', '10', '5', 'kg', '20', 'g', '2026-10-01T09:00:00.000Z');
  db.prepare('INSERT INTO ingredient_price_history VALUES (?,?,?,?,?,?,?,?)').run('h2', 'a1', '12', '5', 'kg', '20', 'g', T1);
  db.close();
}

test('migración v0 → v1 sobre una base real de las fases 1-2: conserva todo, enlaza proveedores y guarda copia', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'brandium-mig-'));
  const file = join(dir, 'legacy.db');
  try {
    legacyDb(file);
    const repo = new SqliteRepository(file);
    const probe = new DatabaseSync(file);
    assert.equal(Number((probe.prepare('PRAGMA user_version').get() as { user_version: number }).user_version), SCHEMA_VERSION);

    // datos de cocina intactos
    const ings = await repo.listIngredients();
    assert.equal(ings.length, 5);
    const tomato = ings.find((i) => i.id === 'a1');
    assert.equal(tomato?.purchasePrice, '12');
    assert.equal(tomato?.stockBase, '0');
    assert.equal(tomato?.minStockBase, '0');
    assert.equal((await repo.getRecipe('r1'))?.lines[0]?.ingredientId, 'a1');
    const hist = await repo.listPriceHistory('a1');
    assert.deepEqual(hist.map((h) => [h.id, h.source, h.purchaseId]), [['h1', 'manual', null], ['h2', 'manual', null]]);
    assert.equal((await repo.listAllPriceHistory()).length, 6); // 2 existentes + 1 inicial por cada ingrediente sin histórico (fase 2)

    // el texto libre de proveedor se convirtió en proveedores reales, sin duplicados ni datos inventados
    const suppliers = await repo.listSuppliers();
    assert.deepEqual(suppliers.map((s) => s.name), ['Aceites Sur', 'Frutas Pepe']);
    assert.ok(suppliers.every((s) => s.taxId === null && s.email === null && s.phone === null && s.active));
    const pepe = suppliers.find((s) => s.name === 'Frutas Pepe');
    assert.equal(ings.find((i) => i.id === 'a1')?.supplierId, pepe?.id);
    assert.equal(ings.find((i) => i.id === 'a2')?.supplierId, pepe?.id);
    assert.equal(ings.find((i) => i.id === 'a2')?.supplier, 'Frutas Pepe');
    assert.equal(ings.find((i) => i.id === 'a4')?.supplierId, null);
    assert.equal(ings.find((i) => i.id === 'a5')?.supplierId, null);

    // copia de seguridad previa a la migración
    const backups = readdirSync(dir).filter((f) => f.includes('.pre-v1-'));
    assert.equal(backups.length, 1);
    const old = new DatabaseSync(join(dir, backups[0] as string));
    assert.equal((old.prepare('SELECT COUNT(*) AS n FROM ingredients').get() as { n: number }).n, 5);
    assert.equal(Number((old.prepare('PRAGMA user_version').get() as { user_version: number }).user_version), 0);
    old.close();
    probe.close();

    // el servicio funciona sobre la base migrada
    const c = setup({ repo });
    const s = must(await c.purchasing.createSupplier({ name: 'Nuevo' }));
    const p = must(await c.purchasing.createPurchase({ supplierId: s.id, date: '2026-12-05', lines: [line('a1', { unitPrice: '2.5' })], receiveNow: true }));
    assert.equal(p.receive?.recipeImpacts[0]?.name, 'Tosta');
    repo.close();

    // reabrir es idempotente: ni proveedores duplicados, ni otra copia, ni otro histórico
    const again = new SqliteRepository(file);
    assert.equal((await again.listSuppliers()).length, 3);
    assert.equal(readdirSync(dir).filter((f) => f.includes('.pre-v1-')).length, 1);
    again.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('migración: una base vacía o nueva no genera copia de seguridad y queda en la versión actual', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'brandium-mig-'));
  const file = join(dir, 'fresh.db');
  try {
    const repo = new SqliteRepository(file);
    assert.equal((await repo.listSuppliers()).length, 0);
    repo.close();
    assert.equal(readdirSync(dir).filter((f) => f.includes('.bak')).length, 0);
    assert.ok(existsSync(file));
    const probe = new DatabaseSync(file);
    assert.equal(Number((probe.prepare('PRAGMA user_version').get() as { user_version: number }).user_version), SCHEMA_VERSION);
    probe.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('integridad: el libro de movimientos es inmutable y las claves duplicadas se rechazan en la propia base de datos', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'brandium-int-'));
  const file = join(dir, 'int.db');
  try {
    const repo = new SqliteRepository(file);
    const c = setup({ repo });
    const t = await stocked(c, '10');
    const k = key();
    must(await c.purchasing.registerMovement(t.id, { type: 'manual_out', quantity: '1', unit: 'kg', idempotencyKey: k }));

    const raw = new DatabaseSync(file);
    raw.exec('PRAGMA foreign_keys = ON');
    assert.throws(() => raw.exec("UPDATE inventory_movements SET quantity_base = '999'"), /no se pueden modificar/);
    assert.throws(() => raw.exec('DELETE FROM inventory_movements'), /no se pueden eliminar/);
    // sin pasar por el servicio, la base tampoco admite la misma clave dos veces
    assert.throws(() => raw.exec(`INSERT INTO inventory_movements (id, ingredient_id, type, quantity_base, quantity, unit, stock_before_base, stock_after_base, idempotency_key, created_at)
      VALUES ('dup', '${t.id}', 'manual_out', '-1000', '1', 'kg', '9000', '8000', '${k}', '2026-12-05T10:00:00.000Z')`), /UNIQUE/);
    // y no deja borrar compras o ingredientes con historia
    assert.throws(() => raw.exec('DELETE FROM ingredients'), /FOREIGN KEY/);
    assert.throws(() => raw.exec('DELETE FROM purchases'), /FOREIGN KEY/);
    raw.close();
    repo.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
