import { randomUUID } from 'node:crypto';
import type { Repository } from '../data/repository.ts';
import { Decimal } from '../shared/engine/decimal.ts';
import {
  analyzeRecipe,
  costPerConsumptionUnit,
  priceChangePct,
  usableQuantity,
  type PriceMetrics,
  type RecipeLineInput,
} from '../shared/engine/kitchen.ts';
import { summarizePortfolio, type DishSnapshot } from '../shared/engine/portfolio.ts';
import { areCompatible, UNITS, type UnitCode } from '../shared/engine/units.ts';
import type {
  KitchenDashboardView,
  FieldErrors,
  Ingredient,
  IngredientView,
  PriceAlert,
  PriceHistoryEntry,
  PriceHistoryPoint,
  PriceMetricsView,
  Recipe,
  RecipeView,
} from '../shared/types.ts';
import { validateIngredientInput, validateRecipeInput } from '../shared/validation.ts';
import { buildDemoData } from '../data/demo.ts';
import { fail, ok, type ServiceResult } from './result.ts';

export type { ServiceResult };

/** Una subida de coste se considera alerta si es ≥ 5 % y ocurrió en los últimos 30 días. */
export const PRICE_ALERT_MIN_PCT = 5;
export const PRICE_ALERT_WINDOW_DAYS = 30;

export interface ServiceDeps {
  repo: Repository;
  now?: () => Date;
  newId?: () => string;
}

export class KitchenService {
  private readonly repo: Repository;
  private readonly now: () => Date;
  private readonly newId: () => string;

  constructor(deps: ServiceDeps) {
    this.repo = deps.repo;
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? randomUUID;
  }

  // ───────── Vistas calculadas ─────────

  static ingredientView(i: Ingredient): IngredientView {
    const input = {
      purchasePrice: Decimal.parse(i.purchasePrice),
      purchaseQuantity: Decimal.parse(i.purchaseQuantity),
      purchaseUnit: i.purchaseUnit,
      consumptionUnit: i.consumptionUnit,
      wastePct: Decimal.parse(i.wastePct),
    };
    return {
      ...i,
      usableQuantity: usableQuantity(input).toString(),
      costPerUnit: costPerConsumptionUnit(input).toString(),
      lastChangePct: null,
    };
  }

  static recipeView(recipe: Recipe, ingredients: ReadonlyMap<string, Ingredient>): RecipeView {
    const lineInputs: RecipeLineInput[] = [];
    const names: string[] = [];
    for (const line of recipe.lines) {
      const ing = ingredients.get(line.ingredientId);
      if (!ing) throw new Error(`Integridad: la receta ${recipe.id} referencia un ingrediente inexistente`);
      names.push(ing.name);
      lineInputs.push({
        quantity: Decimal.parse(line.quantity),
        unit: line.unit,
        ingredientCostPerUnit: costPerConsumptionUnit({
          purchasePrice: Decimal.parse(ing.purchasePrice),
          purchaseQuantity: Decimal.parse(ing.purchaseQuantity),
          purchaseUnit: ing.purchaseUnit,
          consumptionUnit: ing.consumptionUnit,
          wastePct: Decimal.parse(ing.wastePct),
        }),
        ingredientUnit: ing.consumptionUnit,
      });
    }
    const m = analyzeRecipe({
      lines: lineInputs,
      servings: recipe.servings,
      vatPct: Decimal.parse(recipe.vatRatePct),
      sellingPriceGross: recipe.sellingPriceGross === null ? null : Decimal.parse(recipe.sellingPriceGross),
      targetFoodCostPct: Decimal.parse(recipe.targetFoodCostPct),
    });
    return {
      ...recipe,
      lines: recipe.lines.map((l, idx) => ({
        ...l,
        ingredientName: names[idx] as string,
        cost: (m.lineCosts[idx] as Decimal).toString(),
      })),
      totalCost: m.totalCost.toString(),
      costPerServing: m.costPerServing.toString(),
      recommendedNetPrice: m.recommendedNetPrice.toString(),
      recommendedGrossPrice: m.recommendedGrossPrice.toString(),
      current: m.current ? priceMetricsView(m.current) : null,
      aboveTarget: m.aboveTarget,
    };
  }

  // ───────── Ingredientes ─────────

  async listIngredients(): Promise<IngredientView[]> {
    const [ingredients, all] = await Promise.all([this.repo.listIngredients(), this.repo.listAllPriceHistory()]);
    const byIngredient = new Map<string, PriceHistoryEntry[]>();
    for (const e of all) byIngredient.set(e.ingredientId, [...(byIngredient.get(e.ingredientId) ?? []), e]);
    return ingredients.map((i) => {
      const entries = byIngredient.get(i.id) ?? [];
      const last = entries[entries.length - 1];
      const prev = entries[entries.length - 2];
      const change = last && prev ? priceChangePct(normalizedCost(prev), normalizedCost(last)) : null;
      return { ...KitchenService.ingredientView(i), lastChangePct: change ? change.toString() : null };
    });
  }

  async createIngredient(raw: unknown): Promise<ServiceResult<IngredientView>> {
    const v = validateIngredientInput(raw);
    if (!v.ok) return fail(400, 'Datos no válidos', { errors: v.errors });
    const link = await this.resolveSupplier(v.value.supplierId ?? null, v.value.supplier);
    if (!link.ok) return link;
    const stamp = this.now().toISOString();
    const ingredient: Ingredient = {
      ...v.value,
      supplier: link.value.name,
      supplierId: link.value.id,
      id: this.newId(),
      priceUpdatedAt: stamp,
      stockBase: '0',
      minStockBase: '0',
      isDemo: false,
      createdAt: stamp,
      updatedAt: stamp,
    };
    await this.repo.createIngredient(ingredient);
    await this.repo.addPriceHistory(this.historyEntry(ingredient, stamp));
    return ok(KitchenService.ingredientView(ingredient));
  }

  async updateIngredient(id: string, raw: unknown): Promise<ServiceResult<IngredientView>> {
    const existing = await this.repo.getIngredient(id);
    if (!existing) return fail(404, 'Ingrediente no encontrado');
    const v = validateIngredientInput(raw);
    if (!v.ok) return fail(400, 'Datos no válidos', { errors: v.errors });

    if (!areCompatible(v.value.consumptionUnit, existing.consumptionUnit)) {
      const users = await this.repo.recipesUsingIngredient(id);
      if (users.length > 0) {
        return fail(409, 'No se puede cambiar el tipo de unidad de consumo mientras el ingrediente esté en recetas', {
          recipes: users.map((r) => r.name),
        });
      }
    }

    if (!areCompatible(v.value.purchaseUnit, existing.purchaseUnit)) {
      const deps = await this.repo.ingredientDependencies(id);
      if (deps.purchaseLines > 0 || deps.movements > 0 || !Decimal.parse(existing.stockBase).isZero()) {
        return fail(
          409,
          'No se puede cambiar el tipo de unidad de compra (peso, volumen, unidades) porque el ingrediente tiene existencias, movimientos o compras',
        );
      }
    }
    const link = await this.resolveSupplier(v.value.supplierId ?? null, v.value.supplier);
    if (!link.ok) return link;

    const priceChanged =
      !Decimal.parse(existing.purchasePrice).eq(v.value.purchasePrice) ||
      !Decimal.parse(existing.purchaseQuantity).eq(v.value.purchaseQuantity) ||
      existing.purchaseUnit !== v.value.purchaseUnit;
    const stamp = this.now().toISOString();
    const updated: Ingredient = {
      ...v.value,
      supplier: link.value.name,
      supplierId: link.value.id,
      id,
      stockBase: existing.stockBase,
      minStockBase: existing.minStockBase,
      priceUpdatedAt: priceChanged ? stamp : existing.priceUpdatedAt,
      isDemo: false, // al editarlo pasa a ser un dato del usuario
      createdAt: existing.createdAt,
      updatedAt: stamp,
    };
    await this.repo.updateIngredient(updated);
    if (priceChanged) await this.repo.addPriceHistory(this.historyEntry(updated, stamp));
    return ok(KitchenService.ingredientView(updated));
  }

  async deleteIngredient(id: string): Promise<ServiceResult<null>> {
    const existing = await this.repo.getIngredient(id);
    if (!existing) return fail(404, 'Ingrediente no encontrado');
    const users = await this.repo.recipesUsingIngredient(id);
    if (users.length > 0) {
      return fail(409, 'El ingrediente se usa en recetas; quítalo de ellas antes de eliminarlo', {
        recipes: users.map((r) => r.name),
      });
    }
    const deps = await this.repo.ingredientDependencies(id);
    if (deps.purchaseLines > 0 || deps.movements > 0) {
      return fail(409, 'El ingrediente tiene compras o movimientos de inventario y no se puede eliminar para conservar el historial');
    }
    await this.repo.deleteIngredient(id);
    return ok(null);
  }

  /**
   * Proveedor elegido por id (debe existir) o, si solo llega texto libre, el proveedor con ese nombre si existe.
   * Nunca se crean proveedores a partir de texto libre: no se inventan datos de proveedores.
   */
  private async resolveSupplier(
    supplierId: string | null,
    freeText: string | null,
  ): Promise<ServiceResult<{ id: string | null; name: string | null }>> {
    if (supplierId) {
      const s = await this.repo.getSupplier(supplierId);
      if (!s) return fail(400, 'Datos no válidos', { errors: { supplierId: 'El proveedor no existe' } });
      return ok({ id: s.id, name: s.name });
    }
    if (freeText) {
      const s = await this.repo.findSupplierByName(freeText);
      if (s) return ok({ id: s.id, name: s.name });
    }
    return ok({ id: null, name: freeText });
  }

  // ───────── Histórico de precios ─────────

  private historyEntry(i: Ingredient, recordedAt: string): PriceHistoryEntry {
    return {
      id: this.newId(),
      ingredientId: i.id,
      purchasePrice: i.purchasePrice,
      purchaseQuantity: i.purchaseQuantity,
      purchaseUnit: i.purchaseUnit,
      wastePct: i.wastePct,
      consumptionUnit: i.consumptionUnit,
      recordedAt,
      source: 'manual',
      purchaseId: null,
    };
  }

  async priceHistory(ingredientId: string): Promise<ServiceResult<PriceHistoryPoint[]>> {
    const ingredient = await this.repo.getIngredient(ingredientId);
    if (!ingredient) return fail(404, 'Ingrediente no encontrado');
    const entries = await this.repo.listPriceHistory(ingredientId);
    return ok(historyPoints(entries, ingredient.consumptionUnit));
  }

  /** Subidas recientes de coste y el efecto en cada receta que usa el ingrediente. */
  private async priceAlerts(recipes: RecipeView[]): Promise<PriceAlert[]> {
    const [ingredients, all] = await Promise.all([this.repo.listIngredients(), this.repo.listAllPriceHistory()]);
    const byIngredient = new Map<string, PriceHistoryEntry[]>();
    for (const e of all) byIngredient.set(e.ingredientId, [...(byIngredient.get(e.ingredientId) ?? []), e]);
    const since = this.now().getTime() - PRICE_ALERT_WINDOW_DAYS * 86_400_000;
    const alerts: PriceAlert[] = [];
    for (const ing of ingredients) {
      const entries = byIngredient.get(ing.id) ?? [];
      if (entries.length < 2) continue;
      const last = entries[entries.length - 1] as PriceHistoryEntry;
      const prev = entries[entries.length - 2] as PriceHistoryEntry;
      if (new Date(last.recordedAt).getTime() < since) continue;
      const change = priceChangePct(normalizedCost(prev), normalizedCost(last));
      if (!change || change.lt(PRICE_ALERT_MIN_PCT)) continue;
      const toCurrent = UNITS[ing.consumptionUnit].toBase;
      const affected = recipes.flatMap((r) => {
        const line = r.lines.find((l) => l.ingredientId === ing.id);
        if (!line) return [];
        // coste antes = coste ahora / (1 + c); el aumento por ración = ahora × c / (100 + c) / raciones
        const increase = Decimal.parse(line.cost).mul(change).div(Decimal.HUNDRED.add(change)).div(r.servings);
        return [{ id: r.id, name: r.name, costIncreasePerServing: increase.toString() }];
      });
      alerts.push({
        ingredientId: ing.id,
        name: ing.name,
        changePct: change.toString(),
        recordedAt: last.recordedAt,
        previousCostPerUnit: normalizedCost(prev).mul(toCurrent).toString(),
        costPerUnit: normalizedCost(last).mul(toCurrent).toString(),
        consumptionUnit: ing.consumptionUnit,
        recipes: affected,
      });
    }
    return alerts.sort((a, b) => Decimal.parse(b.changePct).cmp(a.changePct));
  }

  // ───────── Recetas ─────────

  private async ingredientMap(): Promise<Map<string, Ingredient>> {
    return new Map((await this.repo.listIngredients()).map((i) => [i.id, i]));
  }

  async listRecipes(): Promise<RecipeView[]> {
    const map = await this.ingredientMap();
    return (await this.repo.listRecipes()).map((r) => KitchenService.recipeView(r, map));
  }

  async getRecipe(id: string): Promise<ServiceResult<RecipeView>> {
    const recipe = await this.repo.getRecipe(id);
    if (!recipe) return fail(404, 'Receta no encontrada');
    return ok(KitchenService.recipeView(recipe, await this.ingredientMap()));
  }

  async createRecipe(raw: unknown): Promise<ServiceResult<RecipeView>> {
    const map = await this.ingredientMap();
    const v = validateRecipeInput(raw, unitMap(map));
    if (!v.ok) return fail(400, 'Datos no válidos', { errors: v.errors });
    const stamp = this.now().toISOString();
    const recipe: Recipe = { ...v.value, id: this.newId(), isDemo: false, createdAt: stamp, updatedAt: stamp };
    await this.repo.createRecipe(recipe);
    return ok(KitchenService.recipeView(recipe, map));
  }

  async updateRecipe(id: string, raw: unknown): Promise<ServiceResult<RecipeView>> {
    const existing = await this.repo.getRecipe(id);
    if (!existing) return fail(404, 'Receta no encontrada');
    const map = await this.ingredientMap();
    const v = validateRecipeInput(raw, unitMap(map));
    if (!v.ok) return fail(400, 'Datos no válidos', { errors: v.errors });
    const recipe: Recipe = {
      ...v.value,
      id,
      isDemo: false, // al editarla pasa a ser un dato del usuario
      createdAt: existing.createdAt,
      updatedAt: this.now().toISOString(),
    };
    await this.repo.updateRecipe(recipe);
    return ok(KitchenService.recipeView(recipe, map));
  }

  async deleteRecipe(id: string): Promise<ServiceResult<null>> {
    if (!(await this.repo.deleteRecipe(id))) return fail(404, 'Receta no encontrada');
    return ok(null);
  }

  // ───────── Dashboard ─────────

  async dashboard(): Promise<KitchenDashboardView> {
    const [recipes, ingredients, hasDemoData] = await Promise.all([
      this.listRecipes(),
      this.repo.listIngredients(),
      this.repo.hasDemoData(),
    ]);
    const snapshots: DishSnapshot[] = recipes.map((r) => ({
      id: r.id,
      name: r.name,
      costPerServing: Decimal.parse(r.costPerServing),
      targetFoodCostPct: Decimal.parse(r.targetFoodCostPct),
      foodCostPct: r.current?.foodCostPct ? Decimal.parse(r.current.foodCostPct) : null,
      grossMarginPerServing: r.current ? Decimal.parse(r.current.grossMarginPerServing) : null,
      grossMarginPct: r.current?.grossMarginPct ? Decimal.parse(r.current.grossMarginPct) : null,
    }));
    const s = summarizePortfolio(snapshots);
    const str = (d: Decimal | null) => (d ? d.toString() : null);
    return {
      recipeCount: s.recipeCount,
      ingredientCount: ingredients.length,
      withPriceCount: s.withPriceCount,
      withoutPriceCount: s.withoutPriceCount,
      avgCostPerServing: str(s.avgCostPerServing),
      avgFoodCostPct: str(s.avgFoodCostPct),
      avgGrossMarginPerServing: str(s.avgGrossMarginPerServing),
      avgGrossMarginPct: str(s.avgGrossMarginPct),
      aboveTarget: s.aboveTarget.map((d) => ({
        id: d.id,
        name: d.name,
        foodCostPct: (d.foodCostPct as Decimal).toString(),
        targetFoodCostPct: d.targetFoodCostPct.toString(),
      })),
      dishes: snapshots.map((d) => ({
        id: d.id,
        name: d.name,
        costPerServing: d.costPerServing.toString(),
        foodCostPct: str(d.foodCostPct),
        targetFoodCostPct: d.targetFoodCostPct.toString(),
      })),
      hasDemoData,
      priceAlerts: await this.priceAlerts(recipes),
    };
  }

  // ───────── Datos de demostración ─────────

  async loadDemoData(): Promise<ServiceResult<{ ingredients: number; recipes: number }>> {
    if (await this.repo.hasDemoData()) return fail(409, 'Los datos de demostración ya están cargados');
    const demo = buildDemoData(this.now().toISOString(), this.newId);
    for (const i of demo.ingredients) {
      await this.repo.createIngredient(i);
      await this.repo.addPriceHistory(this.historyEntry(i, i.priceUpdatedAt));
    }
    for (const r of demo.recipes) await this.repo.createRecipe(r);
    return ok({ ingredients: demo.ingredients.length, recipes: demo.recipes.length });
  }

  async deleteDemoData(): Promise<ServiceResult<{ recipes: number; ingredients: number }>> {
    return ok(await this.repo.deleteDemoData());
  }
}

/** Coste por unidad BASE (g, ml, ud) con las condiciones de un registro. Comparable aunque cambie la unidad de consumo. */
function normalizedCost(e: PriceHistoryEntry): Decimal {
  return costPerConsumptionUnit({
    purchasePrice: Decimal.parse(e.purchasePrice),
    purchaseQuantity: Decimal.parse(e.purchaseQuantity),
    purchaseUnit: e.purchaseUnit,
    consumptionUnit: e.consumptionUnit,
    wastePct: Decimal.parse(e.wastePct),
  }).div(UNITS[e.consumptionUnit].toBase);
}

function historyPoints(entries: readonly PriceHistoryEntry[], currentUnit: UnitCode): PriceHistoryPoint[] {
  const toCurrent = UNITS[currentUnit].toBase;
  return entries.map((e, idx) => {
    const cost = normalizedCost(e);
    const prev = idx > 0 ? normalizedCost(entries[idx - 1] as PriceHistoryEntry) : null;
    const change = prev ? priceChangePct(prev, cost) : null;
    return {
      id: e.id,
      recordedAt: e.recordedAt,
      purchasePrice: e.purchasePrice,
      purchaseQuantity: e.purchaseQuantity,
      purchaseUnit: e.purchaseUnit,
      costPerUnit: cost.mul(toCurrent).toString(),
      changePct: change ? change.toString() : null,
      source: e.source,
      purchaseId: e.purchaseId,
    };
  });
}

function unitMap(ingredients: ReadonlyMap<string, Ingredient>): Map<string, UnitCode> {
  return new Map([...ingredients].map(([id, i]) => [id, i.consumptionUnit]));
}

function priceMetricsView(p: PriceMetrics): PriceMetricsView {
  return {
    grossPrice: p.grossPrice.toString(),
    netPrice: p.netPrice.toString(),
    vatAmount: p.vatAmount.toString(),
    foodCostPct: p.foodCostPct ? p.foodCostPct.toString() : null,
    grossMarginPerServing: p.grossMarginPerServing.toString(),
    grossMarginPct: p.grossMarginPct ? p.grossMarginPct.toString() : null,
  };
}
