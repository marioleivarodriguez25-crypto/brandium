import { Decimal } from './decimal.ts';
import { convert, type UnitCode } from './units.ts';

/**
 * Motor financiero de Brandium Kitchen.
 *
 * Todas las fórmulas viven aquí, sin dependencias de UI ni de base de datos.
 * Convenciones:
 *  - Los precios de COMPRA de ingredientes y los COSTES se entienden SIN IVA.
 *  - El PVP (precio de venta al público) se introduce CON IVA; el motor extrae el neto.
 *  - Food Cost, margen y precio recomendado se calculan siempre sobre el precio SIN IVA.
 *  - Los porcentajes se expresan en escala 0–100 (30 = 30 %).
 *  - Margen ≠ markup: margen se calcula sobre el precio de venta; markup sobre el coste.
 */

export class EngineError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EngineError';
  }
}

// ───────────────────────── Ingredientes ─────────────────────────

export interface IngredientCostInput {
  /** Precio pagado por la cantidad comprada (sin IVA). */
  purchasePrice: Decimal;
  purchaseQuantity: Decimal;
  purchaseUnit: UnitCode;
  consumptionUnit: UnitCode;
  /** Merma estimada, 0 ≤ merma < 100. */
  wastePct: Decimal;
}

function assertIngredient(input: IngredientCostInput): void {
  if (input.purchasePrice.isNegative()) throw new EngineError('El precio de compra no puede ser negativo');
  if (input.purchaseQuantity.lte(0)) throw new EngineError('La cantidad comprada debe ser mayor que 0');
  if (input.wastePct.isNegative() || input.wastePct.gte(100)) {
    throw new EngineError('La merma debe estar entre 0 y 100 (sin incluir 100)');
  }
}

/**
 * Cantidad útil real, expresada en la unidad de consumo:
 *   cantidad comprada (convertida a unidad de consumo) × (1 − merma/100)
 */
export function usableQuantity(input: IngredientCostInput): Decimal {
  assertIngredient(input);
  const inConsumption = convert(input.purchaseQuantity, input.purchaseUnit, input.consumptionUnit);
  const keep = Decimal.ONE.sub(input.wastePct.div(100));
  return inConsumption.mul(keep);
}

/**
 * Coste por unidad de consumo:
 *   precio de compra / cantidad útil real
 */
export function costPerConsumptionUnit(input: IngredientCostInput): Decimal {
  return input.purchasePrice.div(usableQuantity(input));
}

/**
 * Variación porcentual del coste: (nuevo − anterior) / anterior × 100.
 * Se aplica al COSTE POR UNIDAD DE CONSUMO (no al precio de compra), para que un cambio de
 * formato (5 kg → 10 kg) no se confunda con una subida de precio.
 * Null si el coste anterior no es > 0 (no hay base de comparación).
 */
export function priceChangePct(previousCost: Decimal, newCost: Decimal): Decimal | null {
  if (previousCost.lte(0)) return null;
  return newCost.sub(previousCost).div(previousCost).mul(100);
}

// ───────────────────────── Recetas ─────────────────────────

export interface RecipeLineInput {
  quantity: Decimal;
  unit: UnitCode;
  /** Coste por unidad de consumo del ingrediente (resultado de costPerConsumptionUnit). */
  ingredientCostPerUnit: Decimal;
  /** Unidad de consumo del ingrediente. */
  ingredientUnit: UnitCode;
}

/** Coste de una línea: cantidad (convertida a la unidad de consumo) × coste por unidad. */
export function lineCost(line: RecipeLineInput): Decimal {
  if (line.quantity.isNegative()) throw new EngineError('La cantidad no puede ser negativa');
  return convert(line.quantity, line.unit, line.ingredientUnit).mul(line.ingredientCostPerUnit);
}

/** Coste de receta: suma del coste de todas sus líneas. */
export function recipeCost(lines: readonly RecipeLineInput[]): Decimal {
  return Decimal.sum(lines.map(lineCost));
}

/** Coste por ración: coste total de receta / número de raciones. */
export function costPerServing(totalCost: Decimal, servings: number): Decimal {
  if (!Number.isInteger(servings) || servings < 1) throw new EngineError('Las raciones deben ser un entero ≥ 1');
  return totalCost.div(servings);
}

// ───────────────────────── Precios, IVA y márgenes ─────────────────────────

/** Precio sin IVA: PVP / (1 + IVA/100). */
export function netPrice(grossPrice: Decimal, vatPct: Decimal): Decimal {
  if (vatPct.isNegative()) throw new EngineError('El IVA no puede ser negativo');
  return grossPrice.div(Decimal.ONE.add(vatPct.div(100)));
}

/** PVP con IVA: precio sin IVA × (1 + IVA/100). */
export function grossPrice(net: Decimal, vatPct: Decimal): Decimal {
  if (vatPct.isNegative()) throw new EngineError('El IVA no puede ser negativo');
  return net.mul(Decimal.ONE.add(vatPct.div(100)));
}

/** Food Cost %: coste por ración / precio de venta sin IVA × 100. Null si el precio neto no es > 0. */
export function foodCostPct(cps: Decimal, net: Decimal): Decimal | null {
  if (net.lte(0)) return null;
  return cps.div(net).mul(100);
}

/** Margen bruto por ración: precio de venta sin IVA − coste por ración. */
export function grossMarginPerServing(net: Decimal, cps: Decimal): Decimal {
  return net.sub(cps);
}

/** Margen bruto %: margen bruto por ración / precio de venta sin IVA × 100. Null si el precio neto no es > 0. */
export function grossMarginPct(net: Decimal, cps: Decimal): Decimal | null {
  if (net.lte(0)) return null;
  return grossMarginPerServing(net, cps).div(net).mul(100);
}

/**
 * Markup % (NO es el margen): (precio sin IVA − coste) / coste × 100.
 * Se incluye para poder contrastarlo con el margen; la interfaz muestra margen.
 * Null si el coste no es > 0.
 */
export function markupPct(net: Decimal, cps: Decimal): Decimal | null {
  if (cps.lte(0)) return null;
  return net.sub(cps).div(cps).mul(100);
}

/** Precio recomendado SIN IVA: coste por ración / Food Cost objetivo (objetivo en % → 30 = 0,30). */
export function recommendedNetPrice(cps: Decimal, targetFoodCostPct: Decimal): Decimal {
  if (targetFoodCostPct.lte(0) || targetFoodCostPct.gt(100)) {
    throw new EngineError('El Food Cost objetivo debe estar entre 0 (excluido) y 100');
  }
  return cps.div(targetFoodCostPct.div(100));
}

// ───────────────────────── Análisis completo de una receta ─────────────────────────

export interface RecipeInput {
  lines: readonly RecipeLineInput[];
  servings: number;
  vatPct: Decimal;
  /** PVP actual con IVA, o null si todavía no tiene precio. */
  sellingPriceGross: Decimal | null;
  targetFoodCostPct: Decimal;
}

export interface PriceMetrics {
  grossPrice: Decimal;
  netPrice: Decimal;
  vatAmount: Decimal;
  foodCostPct: Decimal | null;
  grossMarginPerServing: Decimal;
  grossMarginPct: Decimal | null;
}

export interface RecipeMetrics {
  lineCosts: Decimal[];
  totalCost: Decimal;
  costPerServing: Decimal;
  recommendedNetPrice: Decimal;
  recommendedGrossPrice: Decimal;
  /** Null si la receta no tiene precio de venta. */
  current: PriceMetrics | null;
  /** True si Food Cost actual > objetivo. Null si no hay precio. */
  aboveTarget: boolean | null;
}

/** Métricas a un PVP concreto (con IVA). Sirve tanto para el precio actual como para el simulador. */
export function priceMetrics(cps: Decimal, gross: Decimal, vatPct: Decimal): PriceMetrics {
  if (gross.isNegative()) throw new EngineError('El precio de venta no puede ser negativo');
  const net = netPrice(gross, vatPct);
  return {
    grossPrice: gross,
    netPrice: net,
    vatAmount: gross.sub(net),
    foodCostPct: foodCostPct(cps, net),
    grossMarginPerServing: grossMarginPerServing(net, cps),
    grossMarginPct: grossMarginPct(net, cps),
  };
}

export function analyzeRecipe(input: RecipeInput): RecipeMetrics {
  const lineCosts = input.lines.map(lineCost);
  const totalCost = Decimal.sum(lineCosts);
  const cps = costPerServing(totalCost, input.servings);
  const recNet = recommendedNetPrice(cps, input.targetFoodCostPct);
  const current =
    input.sellingPriceGross && input.sellingPriceGross.gt(0)
      ? priceMetrics(cps, input.sellingPriceGross, input.vatPct)
      : null;
  return {
    lineCosts,
    totalCost,
    costPerServing: cps,
    recommendedNetPrice: recNet,
    recommendedGrossPrice: grossPrice(recNet, input.vatPct),
    current,
    aboveTarget: current && current.foodCostPct ? current.foodCostPct.gt(input.targetFoodCostPct) : null,
  };
}
