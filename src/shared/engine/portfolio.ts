import { Decimal } from './decimal.ts';

/**
 * Agregados sobre el conjunto de platos (Dashboard) y clasificación de carta.
 * Funciones puras; reciben datos ya calculados por el motor de receta.
 */

export interface DishSnapshot {
  id: string;
  name: string;
  costPerServing: Decimal;
  targetFoodCostPct: Decimal;
  /** Null si el plato no tiene precio de venta. */
  foodCostPct: Decimal | null;
  grossMarginPerServing: Decimal | null;
  grossMarginPct: Decimal | null;
}

export interface PortfolioSummary {
  recipeCount: number;
  withPriceCount: number;
  withoutPriceCount: number;
  /** Media simple del coste por ración de todos los platos. Null sin platos. */
  avgCostPerServing: Decimal | null;
  /** Medias simples sobre los platos CON precio. Null si ninguno tiene precio. */
  avgFoodCostPct: Decimal | null;
  avgGrossMarginPerServing: Decimal | null;
  avgGrossMarginPct: Decimal | null;
  /** Platos con Food Cost actual > su objetivo, ordenados de mayor a menor exceso. */
  aboveTarget: DishSnapshot[];
}

function average(values: Decimal[]): Decimal | null {
  if (values.length === 0) return null;
  return Decimal.sum(values).div(values.length);
}

/**
 * Medias SIMPLES (cada plato pesa igual): sin datos de ventas no se pueden ponderar.
 */
export function summarizePortfolio(dishes: readonly DishSnapshot[]): PortfolioSummary {
  const priced = dishes.filter((d) => d.foodCostPct !== null);
  const aboveTarget = priced
    .filter((d) => (d.foodCostPct as Decimal).gt(d.targetFoodCostPct))
    .sort((a, b) =>
      (b.foodCostPct as Decimal).sub(b.targetFoodCostPct).cmp((a.foodCostPct as Decimal).sub(a.targetFoodCostPct)),
    );
  return {
    recipeCount: dishes.length,
    withPriceCount: priced.length,
    withoutPriceCount: dishes.length - priced.length,
    avgCostPerServing: average(dishes.map((d) => d.costPerServing)),
    avgFoodCostPct: average(priced.map((d) => d.foodCostPct as Decimal)),
    avgGrossMarginPerServing: average(priced.map((d) => d.grossMarginPerServing as Decimal)),
    avgGrossMarginPct: average(priced.filter((d) => d.grossMarginPct).map((d) => d.grossMarginPct as Decimal)),
    aboveTarget,
  };
}

// ───────────────────────── Ingeniería de menú ─────────────────────────

export type MenuClass = 'star' | 'plowhorse' | 'puzzle' | 'dog';

export interface MenuItemSales {
  id: string;
  unitsSold: number;
  /** Margen bruto por ración (sin IVA). */
  grossMarginPerServing: Decimal;
}

export interface MenuItemClassification {
  id: string;
  popular: boolean;
  profitable: boolean;
  class: MenuClass;
}

/**
 * Matriz de ingeniería de menú (Kasavana–Smith):
 *  - Popular: unidades vendidas ≥ 70 % de la media de unidades por plato.
 *  - Rentable: margen bruto por ración ≥ margen medio ponderado por ventas.
 *
 *  popular + rentable  → star (estrella)
 *  popular + no rent.  → plowhorse (caballo de batalla)
 *  no pop. + rentable  → puzzle (puzle)
 *  no pop. + no rent.  → dog (perro)
 *
 * Necesita datos reales de ventas. Con lista vacía o 0 ventas devuelve null (no inventa nada).
 * En la Fase 1 NO existe fuente de ventas, por lo que la interfaz muestra "no disponible".
 */
export function classifyMenu(items: readonly MenuItemSales[]): MenuItemClassification[] | null {
  const totalUnits = items.reduce((s, i) => s + i.unitsSold, 0);
  if (items.length === 0 || totalUnits <= 0) return null;
  const weightedMargin = Decimal.sum(items.map((i) => i.grossMarginPerServing.mul(i.unitsSold))).div(totalUnits);
  const popularityThreshold = (totalUnits / items.length) * 0.7;
  return items.map((i) => {
    const popular = i.unitsSold >= popularityThreshold;
    const profitable = i.grossMarginPerServing.gte(weightedMargin);
    const cls: MenuClass = popular ? (profitable ? 'star' : 'plowhorse') : profitable ? 'puzzle' : 'dog';
    return { id: i.id, popular, profitable, class: cls };
  });
}
