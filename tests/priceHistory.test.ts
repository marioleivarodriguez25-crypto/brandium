import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { SqliteRepository } from '../src/data/sqlite.ts';
import { KitchenService } from '../src/services/kitchenService.ts';
import type { IngredientView, RecipeView } from '../src/shared/types.ts';

const DAY = 86_400_000;

function setup(start = '2026-12-01T10:00:00.000Z') {
  const repo = new SqliteRepository(':memory:');
  const clock = { t: new Date(start).getTime() };
  const service = new KitchenService({ repo, now: () => new Date(clock.t) });
  return { repo, service, clock };
}

const tomato = {
  name: 'Tomate', category: 'Verdura', supplier: '',
  purchasePrice: '12', purchaseQuantity: '5', purchaseUnit: 'kg', consumptionUnit: 'g', wastePct: '20',
};

async function ingredient(service: KitchenService, body: object): Promise<IngredientView> {
  const r = await service.createIngredient(body);
  assert.ok(r.ok);
  return r.value;
}

async function history(service: KitchenService, id: string) {
  const r = await service.priceHistory(id);
  assert.ok(r.ok);
  return r.value;
}

test('crear un ingrediente registra el primer punto del histórico, sin variación', async () => {
  const { service } = setup();
  const t = await ingredient(service, tomato);
  const h = await history(service, t.id);
  assert.equal(h.length, 1);
  assert.equal(h[0]?.changePct, null);
  assert.equal(h[0]?.costPerUnit, '0.003');
});

test('cambiar el precio añade un punto con su variación (12 → 13,2 € = +10 %)', async () => {
  const { service, clock } = setup();
  const t = await ingredient(service, tomato);
  clock.t += 5 * DAY;
  await service.updateIngredient(t.id, { ...tomato, purchasePrice: '13.2' });
  const h = await history(service, t.id);
  assert.equal(h.length, 2);
  assert.equal(Number(h[1]?.changePct).toFixed(2), '10.00');
  assert.equal(h[1]?.costPerUnit, '0.0033');
  assert.equal(h[0]?.costPerUnit, '0.003'); // el pasado no cambia
});

test('editar sin tocar precio/cantidad/unidad de compra no añade punto', async () => {
  const { service } = setup();
  const t = await ingredient(service, tomato);
  await service.updateIngredient(t.id, { ...tomato, name: 'Tomate pera', category: 'Hortalizas', wastePct: '25' });
  assert.equal((await history(service, t.id)).length, 1);
});

test('cambio de formato (5 kg por 12 € → 10 kg por 24 €) se registra pero NO es una subida', async () => {
  const { service } = setup();
  const t = await ingredient(service, tomato);
  await service.updateIngredient(t.id, { ...tomato, purchasePrice: '24', purchaseQuantity: '10' });
  const h = await history(service, t.id);
  assert.equal(h.length, 2);
  assert.equal(h[1]?.changePct, '0');
});

test('el histórico se expresa en la unidad de consumo actual aunque cambie después', async () => {
  const { service } = setup();
  const t = await ingredient(service, tomato); // 0,003 €/g
  // Se pasa a consumir en kg: 3 €/kg. Los puntos antiguos deben mostrarse también en €/kg.
  await service.updateIngredient(t.id, { ...tomato, consumptionUnit: 'kg', purchasePrice: '13.2' });
  const h = await history(service, t.id);
  assert.equal(h[0]?.costPerUnit, '3');
  assert.equal(h[1]?.costPerUnit, '3.3');
  assert.equal(Number(h[1]?.changePct).toFixed(2), '10.00');
});

test('historial de un ingrediente inexistente → 404', async () => {
  const { service } = setup();
  const r = await service.priceHistory(randomUUID());
  assert.equal(r.ok, false);
});

async function withRecipe(service: KitchenService, t: IngredientView): Promise<RecipeView> {
  const r = await service.createRecipe({
    name: 'Ensalada', description: '', category: 'Entrantes', servings: 2, vatRatePct: '10',
    sellingPriceGross: '10', targetFoodCostPct: '30',
    lines: [{ ingredientId: t.id, quantity: '200', unit: 'g' }],
  });
  assert.ok(r.ok);
  return r.value;
}

test('alerta: subida de 10 % con receta afectada y su impacto por ración', async () => {
  const { service, clock } = setup();
  const t = await ingredient(service, tomato);
  const recipe = await withRecipe(service, t);
  clock.t += 3 * DAY;
  await service.updateIngredient(t.id, { ...tomato, purchasePrice: '13.2' });
  const { priceAlerts } = await service.dashboard();
  assert.equal(priceAlerts.length, 1);
  const a = priceAlerts[0]!;
  assert.equal(a.name, 'Tomate');
  assert.equal(Number(a.changePct).toFixed(2), '10.00');
  assert.equal(a.previousCostPerUnit, '0.003');
  assert.equal(a.costPerUnit, '0.0033');
  assert.equal(a.recipes.length, 1);
  assert.equal(a.recipes[0]?.id, recipe.id);
  // Línea ahora: 200 g × 0,0033 = 0,66 €. Antes: 0,60 €. Subida 0,06 € total → 0,03 € por ración (2 raciones).
  assert.equal(Number(a.recipes[0]?.costIncreasePerServing).toFixed(4), '0.0300');
});

test('no hay alerta si la subida es < 5 %, si es una bajada o si pasaron más de 30 días', async () => {
  const small = setup();
  const t1 = await ingredient(small.service, tomato);
  await small.service.updateIngredient(t1.id, { ...tomato, purchasePrice: '12.48' }); // +4 %
  assert.equal((await small.service.dashboard()).priceAlerts.length, 0);

  const down = setup();
  const t2 = await ingredient(down.service, tomato);
  await down.service.updateIngredient(t2.id, { ...tomato, purchasePrice: '9' });
  assert.equal((await down.service.dashboard()).priceAlerts.length, 0);

  const old = setup();
  const t3 = await ingredient(old.service, tomato);
  await old.service.updateIngredient(t3.id, { ...tomato, purchasePrice: '14' });
  assert.equal((await old.service.dashboard()).priceAlerts.length, 1);
  old.clock.t += 31 * DAY;
  assert.equal((await old.service.dashboard()).priceAlerts.length, 0);
});

test('un ingrediente con una sola entrada nunca genera alerta; solo cuenta la última variación', async () => {
  const { service } = setup();
  const t = await ingredient(service, tomato);
  assert.equal((await service.dashboard()).priceAlerts.length, 0);
  await service.updateIngredient(t.id, { ...tomato, purchasePrice: '14' }); // +16,7 %
  await service.updateIngredient(t.id, { ...tomato, purchasePrice: '13' }); // última: bajada
  assert.equal((await service.dashboard()).priceAlerts.length, 0);
});

test('alertas ordenadas de mayor a menor subida; ingrediente sin recetas aparece con lista vacía', async () => {
  const { service } = setup();
  const a = await ingredient(service, { ...tomato, name: 'A' });
  const b = await ingredient(service, { ...tomato, name: 'B' });
  await service.updateIngredient(a.id, { ...tomato, name: 'A', purchasePrice: '13.2' }); // +10 %
  await service.updateIngredient(b.id, { ...tomato, name: 'B', purchasePrice: '18' }); // +50 %
  const alerts = (await service.dashboard()).priceAlerts;
  assert.deepEqual(alerts.map((x) => x.name), ['B', 'A']);
  assert.deepEqual(alerts[0]?.recipes, []);
});

test('borrar un ingrediente borra su histórico', async () => {
  const { service, repo } = setup();
  const t = await ingredient(service, tomato);
  await service.updateIngredient(t.id, { ...tomato, purchasePrice: '14' });
  assert.equal((await repo.listAllPriceHistory()).length, 2);
  await service.deleteIngredient(t.id);
  assert.equal((await repo.listAllPriceHistory()).length, 0);
});

test('datos demo: cada ingrediente nace con su primer punto de histórico y no hay alertas', async () => {
  const { service, repo } = setup();
  await service.loadDemoData();
  const ings = await repo.listIngredients();
  const all = await repo.listAllPriceHistory();
  assert.equal(all.length, ings.length);
  assert.equal((await service.dashboard()).priceAlerts.length, 0);
});

test('migración: ingredientes anteriores al histórico reciben un único punto inicial (idempotente)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'brandium-'));
  const file = join(dir, 'old.db');
  try {
    const first = new SqliteRepository(file);
    // Simula una BD de la Fase 1: ingrediente sin histórico.
    await first.createIngredient({
      id: randomUUID(), name: 'Antiguo', category: 'X', supplier: null, supplierId: null, purchasePrice: '12', purchaseQuantity: '5',
      purchaseUnit: 'kg', consumptionUnit: 'g', wastePct: '20', priceUpdatedAt: '2026-11-01T09:00:00.000Z',
      stockBase: '0', minStockBase: '0', isDemo: false, createdAt: '2026-11-01T09:00:00.000Z', updatedAt: '2026-11-01T09:00:00.000Z',
    });
    first.close();
    for (let i = 0; i < 2; i++) {
      const repo = new SqliteRepository(file);
      const h = await repo.listAllPriceHistory();
      repo.close();
      assert.equal(h.length, 1, `apertura ${i + 1}`);
      assert.equal(h[0]?.recordedAt, '2026-11-01T09:00:00.000Z'); // no se inventa una fecha nueva
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
