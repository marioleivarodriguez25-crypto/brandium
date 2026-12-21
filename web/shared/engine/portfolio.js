import { Decimal } from "./decimal.js";
function average(values) {
    if (values.length === 0)
        return null;
    return Decimal.sum(values).div(values.length);
}
/**
 * Medias SIMPLES (cada plato pesa igual): sin datos de ventas no se pueden ponderar.
 */
export function summarizePortfolio(dishes) {
    const priced = dishes.filter((d) => d.foodCostPct !== null);
    const aboveTarget = priced
        .filter((d) => d.foodCostPct.gt(d.targetFoodCostPct))
        .sort((a, b) => b.foodCostPct.sub(b.targetFoodCostPct).cmp(a.foodCostPct.sub(a.targetFoodCostPct)));
    return {
        recipeCount: dishes.length,
        withPriceCount: priced.length,
        withoutPriceCount: dishes.length - priced.length,
        avgCostPerServing: average(dishes.map((d) => d.costPerServing)),
        avgFoodCostPct: average(priced.map((d) => d.foodCostPct)),
        avgGrossMarginPerServing: average(priced.map((d) => d.grossMarginPerServing)),
        avgGrossMarginPct: average(priced.filter((d) => d.grossMarginPct).map((d) => d.grossMarginPct)),
        aboveTarget,
    };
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
export function classifyMenu(items) {
    const totalUnits = items.reduce((s, i) => s + i.unitsSold, 0);
    if (items.length === 0 || totalUnits <= 0)
        return null;
    const weightedMargin = Decimal.sum(items.map((i) => i.grossMarginPerServing.mul(i.unitsSold))).div(totalUnits);
    const popularityThreshold = (totalUnits / items.length) * 0.7;
    return items.map((i) => {
        const popular = i.unitsSold >= popularityThreshold;
        const profitable = i.grossMarginPerServing.gte(weightedMargin);
        const cls = popular ? (profitable ? 'star' : 'plowhorse') : profitable ? 'puzzle' : 'dog';
        return { id: i.id, popular, profitable, class: cls };
    });
}
