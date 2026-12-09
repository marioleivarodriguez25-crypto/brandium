import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Decimal } from '../src/shared/engine/decimal.ts';
import {
  analyzeRecipe,
  costPerConsumptionUnit,
  costPerServing,
  EngineError,
  foodCostPct,
  grossMarginPct,
  grossMarginPerServing,
  grossPrice,
  lineCost,
  markupPct,
  netPrice,
  priceChangePct,
  priceMetrics,
  recipeCost,
  recommendedNetPrice,
  usableQuantity,
  type IngredientCostInput,
  type RecipeLineInput,
} from '../src/shared/engine/kitchen.ts';

const d = (v: string | number) => Decimal.parse(v);

// ───── Ingredientes: coste = precio de compra / cantidad útil real ─────

const tomato: IngredientCostInput = {
  purchasePrice: d('12'),
  purchaseQuantity: d('5'),
  purchaseUnit: 'kg',
  consumptionUnit: 'g',
  wastePct: d('20'),
};

test('cantidad útil: 5 kg con 20 % de merma = 4000 g', () => {
  assert.equal(usableQuantity(tomato).toString(), '4000');
});

test('coste por unidad de consumo: 12 € / 4000 g = 0,003 €/g (3 €/kg útil)', () => {
  assert.equal(costPerConsumptionUnit(tomato).toString(), '0.003');
});

test('sin merma, el coste es precio / cantidad convertida', () => {
  const eggs: IngredientCostInput = {
    purchasePrice: d('2.40'),
    purchaseQuantity: d('1'),
    purchaseUnit: 'docena',
    consumptionUnit: 'ud',
    wastePct: d('0'),
  };
  assert.equal(costPerConsumptionUnit(eggs).toString(), '0.2');
});

test('aceite: 30 € por 5 l, consumo en ml = 0,006 €/ml', () => {
  const oil: IngredientCostInput = {
    purchasePrice: d('30'),
    purchaseQuantity: d('5'),
    purchaseUnit: 'l',
    consumptionUnit: 'ml',
    wastePct: d('0'),
  };
  assert.equal(costPerConsumptionUnit(oil).toString(), '0.006');
});

test('la merma sube el coste: 20 % de merma → coste/0,8', () => {
  const noWaste = costPerConsumptionUnit({ ...tomato, wastePct: d('0') });
  const withWaste = costPerConsumptionUnit(tomato);
  assert.equal(withWaste.div(noWaste).toString(), '1.25');
});

test('ingrediente: entradas no válidas lanzan EngineError', () => {
  assert.throws(() => usableQuantity({ ...tomato, purchaseQuantity: d('0') }), EngineError);
  assert.throws(() => usableQuantity({ ...tomato, wastePct: d('100') }), EngineError);
  assert.throws(() => usableQuantity({ ...tomato, wastePct: d('-1') }), EngineError);
  assert.throws(() => costPerConsumptionUnit({ ...tomato, purchasePrice: d('-1') }), EngineError);
});

test('variación de precio: 0,003 → 0,0033 €/g = +10 %; bajada = negativa; base 0 = null', () => {
  assert.equal(priceChangePct(d('0.003'), d('0.0033'))?.toFixed(2), '10.00');
  assert.equal(priceChangePct(d('0.004'), d('0.003'))?.toFixed(2), '-25.00');
  assert.equal(priceChangePct(d('0.003'), d('0.003'))?.toString(), '0');
  assert.equal(priceChangePct(d('0'), d('1')), null);
});

test('cambiar de formato no es una subida: 12 € por 5 kg → 24 € por 10 kg = 0 %', () => {
  const before = costPerConsumptionUnit({ ...tomato, purchasePrice: d('12'), purchaseQuantity: d('5') });
  const after = costPerConsumptionUnit({ ...tomato, purchasePrice: d('24'), purchaseQuantity: d('10') });
  assert.equal(priceChangePct(before, after)?.toString(), '0');
});

// ───── Recetas ─────

const lines: RecipeLineInput[] = [
  { quantity: d('200'), unit: 'g', ingredientCostPerUnit: d('0.003'), ingredientUnit: 'g' }, // 0,60
  { quantity: d('2'), unit: 'ud', ingredientCostPerUnit: d('0.2'), ingredientUnit: 'ud' }, // 0,40
  { quantity: d('0.03'), unit: 'l', ingredientCostPerUnit: d('0.006'), ingredientUnit: 'ml' }, // 30 ml → 0,18
];

test('coste de línea convierte unidades: 0,03 l de aceite = 30 ml × 0,006 = 0,18', () => {
  assert.equal(lineCost(lines[2] as RecipeLineInput).toString(), '0.18');
});

test('coste de receta = suma de líneas (0,60 + 0,40 + 0,18 = 1,18)', () => {
  assert.equal(recipeCost(lines).toString(), '1.18');
});

test('coste por ración = coste total / raciones', () => {
  assert.equal(costPerServing(d('1.18'), 2).toString(), '0.59');
  assert.throws(() => costPerServing(d('1'), 0), EngineError);
  assert.throws(() => costPerServing(d('1'), 1.5), EngineError);
});

// ───── IVA, Food Cost, margen, markup, precio recomendado ─────

test('IVA: PVP 12,10 con 10 % → neto 11,00 e IVA 1,10 (el IVA no es ingreso)', () => {
  assert.equal(netPrice(d('12.10'), d('10')).toFixed(2), '11.00');
  const m = priceMetrics(d('3'), d('12.10'), d('10'));
  assert.equal(m.netPrice.toFixed(2), '11.00');
  assert.equal(m.vatAmount.toFixed(2), '1.10');
});

test('Food Cost % = coste ración / precio SIN IVA × 100 (3 / 11 = 27,27 %)', () => {
  assert.equal(foodCostPct(d('3'), d('11'))?.toFixed(2), '27.27');
  // Con el PVP con IVA saldría 24,79 %: error típico que evitamos.
  assert.notEqual(foodCostPct(d('3'), d('12.10'))?.toFixed(2), '27.27');
});

test('margen bruto por ración y % (11 − 3 = 8; 8/11 = 72,73 %)', () => {
  assert.equal(grossMarginPerServing(d('11'), d('3')).toString(), '8');
  assert.equal(grossMarginPct(d('11'), d('3'))?.toFixed(2), '72.73');
});

test('margen ≠ markup: coste 3, precio neto 10 → margen 70 %, markup 233,33 %', () => {
  assert.equal(grossMarginPct(d('10'), d('3'))?.toFixed(2), '70.00');
  assert.equal(markupPct(d('10'), d('3'))?.toFixed(2), '233.33');
});

test('Food Cost + margen % = 100 %', () => {
  const fc = foodCostPct(d('3.17'), d('9.5')) as Decimal;
  const mg = grossMarginPct(d('9.5'), d('3.17')) as Decimal;
  assert.equal(fc.add(mg).toFixed(6), '100.000000');
});

test('precio recomendado = coste ración / Food Cost objetivo (3 / 0,30 = 10 sin IVA; 11 con 10 % IVA)', () => {
  const net = recommendedNetPrice(d('3'), d('30'));
  assert.equal(net.toString(), '10');
  assert.equal(grossPrice(net, d('10')).toString(), '11');
});

test('con el precio recomendado, el Food Cost resultante es el objetivo', () => {
  const cps = d('0.59');
  for (const target of ['25', '30', '33.33', '40']) {
    const net = recommendedNetPrice(cps, d(target));
    assert.equal(foodCostPct(cps, net)?.toFixed(6), d(target).toFixed(6));
  }
});

test('precio recomendado: objetivo fuera de rango lanza error', () => {
  assert.throws(() => recommendedNetPrice(d('3'), d('0')), EngineError);
  assert.throws(() => recommendedNetPrice(d('3'), d('101')), EngineError);
});

test('precio neto 0 → Food Cost y margen % no definidos (null), sin dividir por cero', () => {
  assert.equal(foodCostPct(d('3'), d('0')), null);
  assert.equal(grossMarginPct(d('0'), d('3')), null);
  assert.equal(markupPct(d('5'), d('0')), null);
});

// ───── analyzeRecipe: flujo completo ─────

test('analyzeRecipe: plato de ejemplo calculado a mano', () => {
  // Coste total 1,18; 2 raciones → 0,59. PVP 10 € con 10 % IVA → neto 9,0909…
  const m = analyzeRecipe({
    lines,
    servings: 2,
    vatPct: d('10'),
    sellingPriceGross: d('10'),
    targetFoodCostPct: d('30'),
  });
  assert.equal(m.totalCost.toString(), '1.18');
  assert.equal(m.costPerServing.toString(), '0.59');
  assert.equal(m.current?.netPrice.toFixed(2), '9.09');
  assert.equal(m.current?.foodCostPct?.toFixed(2), '6.49'); // 0,59 × 1,1 / 10
  assert.equal(m.current?.grossMarginPerServing.toFixed(2), '8.50');
  assert.equal(m.current?.grossMarginPct?.toFixed(2), '93.51');
  assert.equal(m.recommendedNetPrice.toFixed(2), '1.97'); // 0,59 / 0,30
  assert.equal(m.recommendedGrossPrice.toFixed(2), '2.16'); // × 1,10
  assert.equal(m.aboveTarget, false);
});

test('analyzeRecipe: Food Cost sobre el objetivo se marca', () => {
  const m = analyzeRecipe({
    lines,
    servings: 1,
    vatPct: d('10'),
    sellingPriceGross: d('3.30'), // neto 3,00 → coste 1,18 → 39,33 %
    targetFoodCostPct: d('30'),
  });
  assert.equal(m.current?.foodCostPct?.toFixed(2), '39.33');
  assert.equal(m.aboveTarget, true);
});

test('analyzeRecipe: sin precio no inventa Food Cost ni margen', () => {
  const m = analyzeRecipe({ lines, servings: 2, vatPct: d('10'), sellingPriceGross: null, targetFoodCostPct: d('30') });
  assert.equal(m.current, null);
  assert.equal(m.aboveTarget, null);
  assert.equal(m.costPerServing.toString(), '0.59'); // el coste sí se conoce
});

test('el coste de una receta no depende del precio ni del IVA', () => {
  const a = analyzeRecipe({ lines, servings: 2, vatPct: d('10'), sellingPriceGross: d('10'), targetFoodCostPct: d('30') });
  const b = analyzeRecipe({ lines, servings: 2, vatPct: d('21'), sellingPriceGross: d('99'), targetFoodCostPct: d('30') });
  assert.equal(a.totalCost.toString(), b.totalCost.toString());
});

test('simulador: priceMetrics a otro PVP no altera el coste', () => {
  const cps = d('0.59');
  const at10 = priceMetrics(cps, d('10'), d('10'));
  const at12 = priceMetrics(cps, d('12'), d('10'));
  assert.ok((at12.foodCostPct as Decimal).lt(at10.foodCostPct as Decimal));
  assert.ok(at12.grossMarginPerServing.gt(at10.grossMarginPerServing));
});
