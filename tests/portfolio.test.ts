import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Decimal } from '../src/shared/engine/decimal.ts';
import { classifyMenu, summarizePortfolio, type DishSnapshot } from '../src/shared/engine/portfolio.ts';

const d = (v: string | number) => Decimal.parse(v);

function dish(id: string, cps: string, fc: string | null, marginEur: string | null, marginPct: string | null, target = '30'): DishSnapshot {
  return {
    id,
    name: id,
    costPerServing: d(cps),
    targetFoodCostPct: d(target),
    foodCostPct: fc === null ? null : d(fc),
    grossMarginPerServing: marginEur === null ? null : d(marginEur),
    grossMarginPct: marginPct === null ? null : d(marginPct),
  };
}

test('sin platos: todo es null, nada inventado', () => {
  const s = summarizePortfolio([]);
  assert.equal(s.recipeCount, 0);
  assert.equal(s.avgCostPerServing, null);
  assert.equal(s.avgFoodCostPct, null);
  assert.equal(s.avgGrossMarginPct, null);
  assert.deepEqual(s.aboveTarget, []);
});

test('medias simples y platos sobre objetivo (ordenados por exceso)', () => {
  const s = summarizePortfolio([
    dish('A', '2', '25', '6', '75'),
    dish('B', '4', '40', '6', '60'), // +10 pp
    dish('C', '3', '35', '5.57', '65'), // +5 pp
    dish('D', '6', null, null, null), // sin precio
  ]);
  assert.equal(s.recipeCount, 4);
  assert.equal(s.withPriceCount, 3);
  assert.equal(s.withoutPriceCount, 1);
  assert.equal(s.avgCostPerServing?.toString(), '3.75'); // (2+4+3+6)/4
  assert.equal(s.avgFoodCostPct?.toFixed(2), '33.33'); // (25+40+35)/3, excluye D
  assert.equal(s.avgGrossMarginPct?.toFixed(2), '66.67'); // (75+60+65)/3
  assert.deepEqual(
    s.aboveTarget.map((x) => x.id),
    ['B', 'C'],
  );
});

test('cada plato se compara con SU objetivo de Food Cost', () => {
  const s = summarizePortfolio([dish('Premium', '4', '35', '6', '65', '40'), dish('Tapa', '1', '35', '2', '65', '30')]);
  assert.deepEqual(
    s.aboveTarget.map((x) => x.id),
    ['Tapa'],
  );
});

test('ingeniería de menú: sin ventas devuelve null (no se inventa popularidad)', () => {
  assert.equal(classifyMenu([]), null);
  assert.equal(classifyMenu([{ id: 'A', unitsSold: 0, grossMarginPerServing: d('5') }]), null);
});

test('ingeniería de menú: estrella, caballo, puzle y perro', () => {
  // Total 200 uds; margen medio ponderado = (500+160+60+10)/200 = 3,65; umbral popularidad = 50 × 0,7 = 35
  const r = classifyMenu([
    { id: 'A', unitsSold: 100, grossMarginPerServing: d('5') },
    { id: 'B', unitsSold: 80, grossMarginPerServing: d('2') },
    { id: 'C', unitsSold: 10, grossMarginPerServing: d('6') },
    { id: 'D', unitsSold: 10, grossMarginPerServing: d('1') },
  ]);
  assert.deepEqual(
    r?.map((x) => [x.id, x.class]),
    [
      ['A', 'star'],
      ['B', 'plowhorse'],
      ['C', 'puzzle'],
      ['D', 'dog'],
    ],
  );
});
