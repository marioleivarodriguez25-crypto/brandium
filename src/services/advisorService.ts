import type { Repository } from '../data/repository.ts';
import { Decimal } from '../shared/engine/decimal.ts';
import {
  answerQuestion, buildInsights, fmtEur, fmtPct, previousMonth, SUGGESTED_QUESTIONS,
  type Answer, type AdvisorInput, type AdvisorMonth, type Fact, type Insight,
} from '../shared/engine/index.ts';
import { priceMetrics } from '../shared/engine/kitchen.ts';
import type { Ingredient, Recipe } from '../shared/types.ts';
import { FinanceService, type FinanceSummaryView, type MonthRowView } from './financeService.ts';
import { KitchenService } from './kitchenService.ts';
import { PurchasingService } from './purchasingService.ts';
import { fail, ok, type ServiceResult } from './result.ts';

/**
 * Brandium AI (basado en reglas, sin modelo de lenguaje). Reúne una foto de los datos de las otras
 * áreas, aplica las reglas de `shared/engine/advisor.ts` y ofrece simulaciones. NUNCA modifica datos:
 * ni recetas, ni precios de venta, ni compras, ni apuntes.
 */

export interface AdvisorDeps {
  repo: Repository;
  kitchen: KitchenService;
  purchasing: PurchasingService;
  finance: FinanceService;
  now?: () => Date;
  timeZone?: string;
}

export const QUESTION_MAX = 300;
export const SCENARIO_LIMITS = { minPct: -90, maxPct: 500 } as const;

export interface InsightsView {
  generatedAt: string;
  insights: Insight[];
  suggestedQuestions: readonly string[];
  /** Cuántas fuentes de datos tenían contenido, para saber qué está "ciego". */
  coverage: { recipes: number; ingredientsWithStock: number; purchases: number; financeEntries: number };
}

export interface ScenarioRow {
  name: string;
  costBefore: string;
  costAfter: string;
  foodCostBefore: string | null;
  foodCostAfter: string | null;
  marginBefore: string | null;
  marginAfter: string | null;
  target: string;
  /** Pasa de estar dentro del objetivo a superarlo. */
  crossesTarget: boolean;
  /** PVP (con IVA) que mantendría el food cost objetivo con el coste nuevo. */
  recommendedGrossPrice: string;
  currentGrossPrice: string | null;
}

export interface ScenarioResult {
  kind: 'ingredient_price' | 'dish_price';
  title: string;
  summary: string[];
  rows: ScenarioRow[];
  facts: Fact[];
  /** Lo que la simulación NO puede saber. */
  caveats: string[];
}

const month = (m: MonthRowView): AdvisorMonth => ({
  month: m.month, income: m.income, rawMaterials: m.rawMaterials, expenses: m.expenses, result: m.result,
  resultPct: m.resultPct, foodCostPct: m.foodCostPct, incomeCount: m.incomeCount, expenseCount: m.expenseCount,
});

function parsePct(v: unknown): Decimal | null {
  if (typeof v !== 'string' && typeof v !== 'number') return null;
  const d = Decimal.tryParse(v);
  if (!d || d.lt(SCENARIO_LIMITS.minPct) || d.gt(SCENARIO_LIMITS.maxPct)) return null;
  return d;
}

export class AdvisorService {
  private readonly d: AdvisorDeps;
  private readonly now: () => Date;
  private readonly timeZone: string;

  constructor(deps: AdvisorDeps) {
    this.d = deps;
    this.now = deps.now ?? (() => new Date());
    this.timeZone = deps.timeZone ?? 'Europe/Madrid';
  }

  private today(): string {
    return new Intl.DateTimeFormat('en-CA', { timeZone: this.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(this.now());
  }

  private async summaryOf(m: string, months: number): Promise<FinanceSummaryView> {
    const r = await this.d.finance.summary({ month: m, months });
    if (!r.ok) throw new Error(r.error);
    return r.value;
  }

  /** Foto de los datos del negocio sobre la que trabajan las reglas. */
  async snapshot(): Promise<{ input: AdvisorInput; coverage: InsightsView['coverage'] }> {
    const { kitchen, purchasing, finance } = this.d;
    const cur = finance.currentMonth();
    const last = previousMonth(cur);
    const prev = previousMonth(last);
    const today = this.today();

    const [recipes, dash, inv, pending, ingredients, entries, sCur, sLast, sPrev] = await Promise.all([
      kitchen.listRecipes(),
      kitchen.dashboard(),
      purchasing.inventory(),
      purchasing.listPurchases({ status: 'pending' }),
      this.d.repo.listIngredients(),
      finance.listEntries(),
      this.summaryOf(cur, 3),
      this.summaryOf(last, 2),
      this.summaryOf(prev, 2),
    ]);
    if (!pending.ok || !entries.ok) throw new Error('No se pudieron leer los datos');

    const gaps: AdvisorInput['supplierGaps'] = [];
    for (const ing of ingredients) {
      const cmp = await purchasing.compareSuppliers(ing.id);
      if (!cmp.ok || cmp.value.error) continue;
      const rows = cmp.value.rows.filter((r) => r.supplierActive);
      if (rows.length < 2) continue;
      const sorted = rows.slice().sort((a, b) => Decimal.parse(a.costPerComparable).cmp(b.costPerComparable));
      const cheapest = sorted[0]!;
      const priciest = sorted[sorted.length - 1]!;
      const base = Decimal.parse(cheapest.costPerComparable);
      if (base.lte(0)) continue;
      gaps.push({
        ingredient: ing.name,
        unit: cmp.value.comparableUnit,
        cheapest: { supplier: cheapest.supplierName, cost: cheapest.costPerComparable },
        priciest: { supplier: priciest.supplierName, cost: priciest.costPerComparable },
        gapPct: Decimal.parse(priciest.costPerComparable).sub(base).div(base).mul(100).toString(),
      });
    }

    const ageDays = (ymd: string): number => Math.max(0, Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${ymd}T00:00:00Z`)) / 86_400_000));
    const input: AdvisorInput = {
      recipes: recipes.map((r) => ({
        id: r.id, name: r.name, foodCostPct: r.current?.foodCostPct ?? null, targetFoodCostPct: r.targetFoodCostPct,
        costPerServing: r.costPerServing, marginPct: r.current?.grossMarginPct ?? null, marginPerServing: r.current?.grossMarginPerServing ?? null,
      })),
      priceAlerts: dash.priceAlerts.map((a) => ({ name: a.name, changePct: a.changePct, recipes: a.recipes.map((r) => ({ name: r.name, costIncreasePerServing: r.costIncreasePerServing })) })),
      stock: inv.rows.flatMap((r) => r.locations
        .filter((l) => l.tracked && l.status !== 'ok' && l.movementCount > 0)
        .map((l) => ({
          name: r.name, locationName: inv.locations.length > 1 ? l.locationName : null,
          status: l.status as 'low' | 'out', stock: l.stock, minStock: l.minStock, unit: r.unit,
        }))),
      untrackedStock: inv.rows.filter((r) => r.movementCount === 0).map((r) => r.name).sort((a, b) => a.localeCompare(b, 'es')),
      pending: pending.value.purchases.map((p) => ({ supplier: p.supplierName, date: p.date, total: p.totals.total, ageDays: ageDays(p.date) })),
      supplierGaps: gaps,
      finance: {
        hasEntries: entries.value.totals.count > 0,
        last: month(sCur.months[1] as MonthRowView),
        prev: month(sCur.months[0] as MonthRowView),
        current: month(sCur.current),
        lastExpenses: sLast.expensesByCategory.map((c) => ({ category: c.category, amount: c.amount })),
        prevExpenses: sPrev.expensesByCategory.map((c) => ({ category: c.category, amount: c.amount })),
      },
    };
    return {
      input,
      coverage: {
        recipes: recipes.length,
        ingredientsWithStock: inv.rows.filter((r) => r.movementCount > 0).length,
        purchases: (await this.d.repo.listPurchases()).length,
        financeEntries: entries.value.totals.count,
      },
    };
  }

  async insights(): Promise<ServiceResult<InsightsView>> {
    const { input, coverage } = await this.snapshot();
    return ok({ generatedAt: this.now().toISOString(), insights: buildInsights(input), suggestedQuestions: SUGGESTED_QUESTIONS, coverage });
  }

  async ask(raw: unknown): Promise<ServiceResult<Answer>> {
    const q = typeof raw === 'object' && raw !== null && 'question' in raw ? (raw as { question: unknown }).question : undefined;
    if (typeof q !== 'string' || q.trim() === '') return fail(400, 'Escribe una pregunta');
    if (q.length > QUESTION_MAX) return fail(400, `La pregunta es demasiado larga (máximo ${QUESTION_MAX} caracteres)`);
    const { input } = await this.snapshot();
    return ok(answerQuestion(q, input));
  }

  // ───────── Simulaciones (no guardan nada) ─────────

  async scenario(raw: unknown): Promise<ServiceResult<ScenarioResult>> {
    if (typeof raw !== 'object' || raw === null) return fail(400, 'Datos no válidos');
    const r = raw as Record<string, unknown>;
    if (r.type === 'ingredient_price') return this.ingredientScenario(r);
    if (r.type === 'dish_price') return this.dishScenario(r);
    return fail(400, 'Tipo de simulación no válido', { errors: { type: 'Elige "ingredient_price" o "dish_price"' } });
  }

  private async ingredientScenario(r: Record<string, unknown>): Promise<ServiceResult<ScenarioResult>> {
    const pct = parsePct(r.changePct);
    if (!pct) return fail(400, 'Revisa los campos marcados', { errors: { changePct: `La variación debe estar entre ${SCENARIO_LIMITS.minPct} % y ${SCENARIO_LIMITS.maxPct} %` } });
    const ingredients = await this.d.repo.listIngredients();
    const ing = ingredients.find((i) => i.id === r.ingredientId);
    if (!ing) return fail(404, 'El ingrediente no existe');
    const before = new Map(ingredients.map((i) => [i.id, i]));
    const newPrice = Decimal.parse(ing.purchasePrice).mul(Decimal.ONE.add(pct.div(100))).round(4);
    const after = new Map(before).set(ing.id, { ...ing, purchasePrice: newPrice.toString() } as Ingredient);

    const recipes = (await this.d.repo.listRecipes()).filter((rec) => rec.lines.some((l) => l.ingredientId === ing.id));
    const rows = recipes.map((rec) => this.row(rec, before, after)).sort((a, b) => Decimal.parse(b.costAfter).sub(b.costBefore).cmp(Decimal.parse(a.costAfter).sub(a.costBefore)));
    const crossing = rows.filter((x) => x.crossesTarget);
    const sign = pct.gte(0) ? '+' : '';
    return ok({
      kind: 'ingredient_price',
      title: `Si ${ing.name} cambia un ${sign}${fmtPct(pct)}`,
      summary: [
        rows.length === 0 ? `${ing.name} no se usa en ningún plato: no cambia el coste de ninguno.` : `Afecta a ${rows.length} ${rows.length === 1 ? 'plato' : 'platos'}.`,
        ...(crossing.length ? [`${crossing.map((x) => x.name).join(', ')} pasaría${crossing.length === 1 ? '' : 'n'} a superar su food cost objetivo.`] : []),
        `El precio de compra pasaría de ${fmtEur(ing.purchasePrice)} a ${fmtEur(newPrice)}.`,
      ],
      rows,
      facts: [{ label: 'Precio de compra actual', value: fmtEur(ing.purchasePrice), basis: 'real' }, { label: 'Precio simulado', value: fmtEur(newPrice), basis: 'estimate' }],
      caveats: ['Es una simulación: no se ha cambiado ningún precio, receta ni compra.', 'Supone que el resto de ingredientes y las mermas no cambian.', 'No sé cuánto vendes de cada plato, así que no puedo estimar el impacto en euros al mes.'],
    });
  }

  private row(rec: Recipe, before: Map<string, Ingredient>, after: Map<string, Ingredient>): ScenarioRow {
    const a = KitchenService.recipeView(rec, before);
    const b = KitchenService.recipeView(rec, after);
    const aboveBefore = a.aboveTarget === true;
    return {
      name: rec.name,
      costBefore: a.costPerServing, costAfter: b.costPerServing,
      foodCostBefore: a.current?.foodCostPct ?? null, foodCostAfter: b.current?.foodCostPct ?? null,
      marginBefore: a.current?.grossMarginPct ?? null, marginAfter: b.current?.grossMarginPct ?? null,
      target: rec.targetFoodCostPct,
      crossesTarget: !aboveBefore && b.aboveTarget === true,
      recommendedGrossPrice: b.recommendedGrossPrice,
      currentGrossPrice: rec.sellingPriceGross,
    };
  }

  private async dishScenario(r: Record<string, unknown>): Promise<ServiceResult<ScenarioResult>> {
    const recipe = (await this.d.repo.listRecipes()).find((x) => x.id === r.recipeId);
    if (!recipe) return fail(404, 'El plato no existe');
    if (!recipe.sellingPriceGross || Decimal.parse(recipe.sellingPriceGross).lte(0)) {
      return fail(400, 'Este plato no tiene precio de venta: defínelo en Kitchen para poder simular cambios', { errors: { recipeId: 'El plato no tiene precio de venta' } });
    }
    const pct = parsePct(r.changePct);
    if (!pct) return fail(400, 'Revisa los campos marcados', { errors: { changePct: `La variación debe estar entre ${SCENARIO_LIMITS.minPct} % y ${SCENARIO_LIMITS.maxPct} %` } });
    const ingredients = new Map((await this.d.repo.listIngredients()).map((i) => [i.id, i]));
    const view = KitchenService.recipeView(recipe, ingredients);
    const current = Decimal.parse(recipe.sellingPriceGross);
    const newGross = current.mul(Decimal.ONE.add(pct.div(100))).round(2);
    if (newGross.lte(0)) return fail(400, 'El precio resultante debe ser mayor que 0', { errors: { changePct: 'El precio resultante sería 0' } });
    const m = priceMetrics(Decimal.parse(view.costPerServing), newGross, Decimal.parse(recipe.vatRatePct));
    const sign = pct.gte(0) ? '+' : '';
    const row: ScenarioRow = {
      name: recipe.name,
      costBefore: view.costPerServing, costAfter: view.costPerServing,
      foodCostBefore: view.current?.foodCostPct ?? null, foodCostAfter: m.foodCostPct?.toString() ?? null,
      marginBefore: view.current?.grossMarginPct ?? null, marginAfter: m.grossMarginPct?.toString() ?? null,
      target: recipe.targetFoodCostPct,
      crossesTarget: view.aboveTarget === false && m.foodCostPct !== null && m.foodCostPct.gt(recipe.targetFoodCostPct),
      recommendedGrossPrice: view.recommendedGrossPrice,
      currentGrossPrice: recipe.sellingPriceGross,
    };
    const meets = m.foodCostPct !== null && m.foodCostPct.lte(recipe.targetFoodCostPct);
    return ok({
      kind: 'dish_price',
      title: `Si ${recipe.name} pasa de ${fmtEur(current)} a ${fmtEur(newGross)} (${sign}${fmtPct(pct)})`,
      summary: [
        `Food cost: ${view.current?.foodCostPct ? fmtPct(view.current.foodCostPct) : '—'} → ${m.foodCostPct ? fmtPct(m.foodCostPct) : '—'} (objetivo ${fmtPct(recipe.targetFoodCostPct)}). ${meets ? 'Cumpliría el objetivo.' : 'No cumpliría el objetivo.'}`,
        `Margen por ración: ${fmtEur(view.current?.grossMarginPerServing ?? '0')} → ${fmtEur(m.grossMarginPerServing)} sin IVA.`,
        `Para cumplir el objetivo con el coste actual, el PVP recomendado es ${fmtEur(view.recommendedGrossPrice)}.`,
      ],
      rows: [row],
      facts: [{ label: 'PVP actual', value: fmtEur(current), basis: 'real' }, { label: 'PVP simulado', value: fmtEur(newGross), basis: 'estimate' }],
      caveats: ['Es una simulación: no se ha cambiado el precio de venta.', 'No sé cómo reaccionaría tu clientela a un cambio de precio ni cuántos platos vendes, así que no estimo ventas ni beneficio total.'],
    });
  }
}
