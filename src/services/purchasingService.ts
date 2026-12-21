import { randomUUID } from 'node:crypto';
import type { Repository } from '../data/repository.ts';
import { Decimal } from '../shared/engine/decimal.ts';
import {
  compareOffers,
  effectivePricePerBase,
  fromBase,
  inventoryValue,
  movementDelta,
  priceForIngredientFormat,
  purchaseCostPerUnit,
  purchaseLineAmounts,
  purchaseTotals,
  stockStatus,
  toBase,
  PurchasingError,
  comparableUnit,
  type Offer,
} from '../shared/engine/purchasing.ts';
import { isUnitCode, UNITS, type UnitCode } from '../shared/engine/units.ts';
import type {
  AmountsView,
  CompareView,
  CostChangeView,
  Ingredient,
  InventoryDashboard,
  InventoryMovement,
  InventoryRowView,
  InventorySummary,
  MovementResult,
  MovementView,
  PriceHistoryEntry,
  Purchase,
  PurchaseLineView,
  PurchaseListView,
  PurchaseStatus,
  PurchaseView,
  PurchasingDashboard,
  ReceiveResult,
  RecipeImpactView,
  RecipeSnapshotView,
  RecipeView,
  Supplier,
  SupplierDetailView,
  SupplierView,
  VoidResult,
} from '../shared/types.ts';
import {
  isValidDate,
  readPurchaseExtras,
  validateMinStockInput,
  validateMovementInput,
  validatePurchaseInput,
  validateReceiveInput,
  validateSupplierInput,
  validateVoidInput,
} from '../shared/validationPurchasing.ts';
import { KitchenService } from './kitchenService.ts';
import { fail, ok, type ServiceResult } from './result.ts';
import type { LocationsStore } from '../locations/store.ts';
import { resolveLocationId } from '../locations/resolve.ts';
import { currentTenantId } from '../tenancy/context.ts';
import { isRecord } from '../shared/validation.ts';

/**
 * Inventario, compras y proveedores.
 *
 * Criterio de valoración (documentado en el README): ÚLTIMO PRECIO DE COMPRA. El coste actual de un
 * ingrediente es el de la compra recibida más reciente (por fecha de compra; con la misma fecha manda la
 * última recibida). Una compra recibida con fecha anterior a otra ya recibida suma existencias pero NO cambia
 * el coste, y se avisa. Las compras pendientes no tocan existencias ni costes ni histórico.
 */

export interface PurchasingDeps {
  repo: Repository;
  locations?: LocationsStore;
  now?: () => Date;
  newId?: () => string;
  /** Zona horaria del negocio para "compras del mes". */
  timeZone?: string;
}

export interface PurchaseFilter {
  locationId?: string;
  supplierId?: string;
  status?: PurchaseStatus;
  from?: string;
  to?: string;
  q?: string;
  minTotal?: string;
  maxTotal?: string;
}

export interface CreatePurchaseResult {
  purchase: PurchaseView;
  /** La clave de idempotencia ya existía: se devuelve la compra anterior sin crear otra. */
  duplicate: boolean;
  receive: ReceiveResult | null;
}

const PRICE_EPSILON_REASON_OLDER = 'Existe una compra recibida de este ingrediente con fecha posterior; se mantiene su coste';

const snapshot = (v: RecipeView): RecipeSnapshotView => ({
  costPerServing: v.costPerServing,
  foodCostPct: v.current?.foodCostPct ?? null,
  grossMarginPerServing: v.current?.grossMarginPerServing ?? null,
  grossMarginPct: v.current?.grossMarginPct ?? null,
  recommendedGrossPrice: v.recommendedGrossPrice,
});

function historyFrom(i: Ingredient, id: string, recordedAt: string, source: 'purchase' | 'void', purchaseId: string): PriceHistoryEntry {
  return {
    id,
    ingredientId: i.id,
    purchasePrice: i.purchasePrice,
    purchaseQuantity: i.purchaseQuantity,
    purchaseUnit: i.purchaseUnit,
    wastePct: i.wastePct,
    consumptionUnit: i.consumptionUnit,
    recordedAt,
    source,
    purchaseId,
  };
}

export class PurchasingService {
  private readonly repo: Repository;
  private readonly locations: LocationsStore | undefined;
  private readonly now: () => Date;
  private readonly newId: () => string;
  private readonly timeZone: string;

  constructor(deps: PurchasingDeps) {
    this.repo = deps.repo;
    this.locations = deps.locations;
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? randomUUID;
    this.timeZone = deps.timeZone ?? 'Europe/Madrid';
  }

  // ───────────────────────── Inventario ─────────────────────────

  static inventoryRow(i: Ingredient, movementCount: number, lastMovementAt: string | null): InventoryRowView {
    const stock = Decimal.parse(i.stockBase);
    const min = Decimal.parse(i.minStockBase);
    const price = Decimal.parse(i.purchasePrice);
    const qty = Decimal.parse(i.purchaseQuantity);
    return {
      ingredientId: i.id,
      name: i.name,
      category: i.category,
      supplierId: i.supplierId,
      supplier: i.supplier,
      unit: i.purchaseUnit,
      stock: fromBase(stock, i.purchaseUnit).toString(),
      minStock: fromBase(min, i.purchaseUnit).toString(),
      status: stockStatus(stock, min),
      costPerUnit: purchaseCostPerUnit(price, qty).toString(),
      value: inventoryValue({ stockBase: stock, purchasePrice: price, purchaseQuantity: qty, purchaseUnit: i.purchaseUnit }).toString(),
      movementCount,
      lastMovementAt,
    };
  }

  private async movementStats(): Promise<Map<string, { count: number; last: string | null }>> {
    const stats = new Map<string, { count: number; last: string | null }>();
    for (const m of await this.repo.listMovements()) {
      const s = stats.get(m.ingredientId);
      if (!s) stats.set(m.ingredientId, { count: 1, last: m.createdAt }); // más reciente primero
      else s.count += 1;
    }
    return stats;
  }

  async inventory(): Promise<{ rows: InventoryRowView[]; summary: InventorySummary }> {
    const [ingredients, stats] = await Promise.all([this.repo.listIngredients(), this.movementStats()]);
    const rows = ingredients.map((i) => PurchasingService.inventoryRow(i, stats.get(i.id)?.count ?? 0, stats.get(i.id)?.last ?? null));
    return { rows, summary: summarize(rows) };
  }

  private async rowFor(ingredientId: string): Promise<InventoryRowView> {
    const i = (await this.repo.getIngredient(ingredientId)) as Ingredient;
    const moves = await this.repo.listMovements({ ingredientId });
    return PurchasingService.inventoryRow(i, moves.length, moves[0]?.createdAt ?? null);
  }

  private async toMovementView(m: InventoryMovement, ing: Ingredient, docs: Map<string, string | null>): Promise<MovementView> {
    return {
      ...m,
      quantityInUnit: fromBase(Decimal.parse(m.quantityBase), ing.purchaseUnit).toString(),
      stockAfterInUnit: fromBase(Decimal.parse(m.stockAfterBase), ing.purchaseUnit).toString(),
      unitLabel: ing.purchaseUnit,
      documentNumber: m.purchaseId ? (docs.get(m.purchaseId) ?? null) : null,
    };
  }

  private async docMap(): Promise<Map<string, string | null>> {
    return new Map((await this.repo.listPurchases()).map((p) => [p.id, p.documentNumber]));
  }

  async listMovements(ingredientId: string, limit = 200, locationId?: string): Promise<ServiceResult<MovementView[]>> {
    const ing = await this.repo.getIngredient(ingredientId);
    if (!ing) return fail(404, 'Ingrediente no encontrado');
    const [moves, docs] = await Promise.all([this.repo.listMovements({ ingredientId, limit, ...(locationId ? { locationId } : {}) }), this.docMap()]);
    return ok(await Promise.all(moves.map((m) => this.toMovementView(m, ing, docs))));
  }

  /** Últimos movimientos de todo el inventario (para la vista general). */
  async recentMovements(limit = 50, locationId?: string): Promise<{ ingredientName: string; view: MovementView }[]> {
    const [moves, ingredients, docs] = await Promise.all([this.repo.listMovements({ limit, ...(locationId ? { locationId } : {}) }), this.repo.listIngredients(), this.docMap()]);
    const map = new Map(ingredients.map((i) => [i.id, i]));
    const out: { ingredientName: string; view: MovementView }[] = [];
    for (const m of moves) {
      const ing = map.get(m.ingredientId);
      if (ing) out.push({ ingredientName: ing.name, view: await this.toMovementView(m, ing, docs) });
    }
    return out;
  }

  /**
   * Salida manual, merma, ajuste o corrección de existencias. Atómico e idempotente (clave del cliente).
   * Dejar las existencias en negativo exige autorización explícita y una explicación, que queda registrada.
   */
  async registerMovement(ingredientId: string, raw: unknown): Promise<ServiceResult<MovementResult>> {
    return this.repo.transaction(async () => {
      const ing = await this.repo.getIngredient(ingredientId);
      if (!ing) return fail(404, 'Ingrediente no encontrado');
      const v = validateMovementInput(raw, ing.purchaseUnit);
      if (!v.ok) return fail(400, 'Datos no válidos', { errors: v.errors });
      const req = v.value;

      if (req.idempotencyKey) {
        const prior = await this.repo.findMovementByKey(req.idempotencyKey);
        if (prior) {
          if (prior.ingredientId !== ingredientId) return fail(409, 'Esa clave de operación ya se usó en otro ingrediente');
          const docs = await this.docMap();
          return ok({ movement: await this.toMovementView(prior, ing, docs), row: await this.rowFor(ingredientId), duplicate: true });
        }
      }

      const current = Decimal.parse(ing.stockBase);
      let delta: Decimal;
      try {
        delta = movementDelta({
          type: req.type,
          quantityBase: toBase(Decimal.parse(req.quantity), req.unit),
          ...(req.direction ? { direction: req.direction } : {}),
          currentStockBase: current,
        });
      } catch (e) {
        if (e instanceof PurchasingError) return fail(400, e.message);
        throw e;
      }
      if (delta.isZero()) return fail(400, 'El recuento coincide con las existencias actuales: no hay nada que corregir');

      const after = current.add(delta);
      const negative = after.isNegative();
      if (negative && !req.allowNegative) {
        return fail(409, 'El movimiento dejaría las existencias en negativo. Si es correcto, autorízalo y explica el motivo', {
          items: [`${ing.name}: ${fromBase(current, ing.purchaseUnit).toString()} ${ing.purchaseUnit} → ${fromBase(after, ing.purchaseUnit).toString()} ${ing.purchaseUnit}`],
        });
      }

      const loc = await resolveLocationId(this.locations, currentTenantId(), req.locationId ?? undefined);
      if (!loc.ok) return loc;
      const stamp = this.now().toISOString();
      const movement: InventoryMovement = {
        id: this.newId(),
        locationId: loc.value,
        ingredientId,
        type: req.type,
        quantityBase: delta.toString(),
        quantity: req.quantity,
        unit: req.unit,
        stockBeforeBase: current.toString(),
        stockAfterBase: after.toString(),
        reason: req.reason,
        purchaseId: null,
        idempotencyKey: req.idempotencyKey,
        negativeAuthorized: negative,
        negativeReason: negative ? req.negativeReason : null,
        actor: null,
        createdAt: stamp,
      };
      await this.repo.addMovement(movement);
      await this.repo.setIngredientStock(ingredientId, after.toString(), stamp);
      const docs = await this.docMap();
      return ok({ movement: await this.toMovementView(movement, ing, docs), row: await this.rowFor(ingredientId), duplicate: false });
    });
  }

  async setMinStock(ingredientId: string, raw: unknown): Promise<ServiceResult<InventoryRowView>> {
    const ing = await this.repo.getIngredient(ingredientId);
    if (!ing) return fail(404, 'Ingrediente no encontrado');
    const v = validateMinStockInput(raw, ing.purchaseUnit);
    if (!v.ok) return fail(400, 'Datos no válidos', { errors: v.errors });
    const stamp = this.now().toISOString();
    await this.repo.updateIngredient({ ...ing, minStockBase: toBase(Decimal.parse(v.value.minStock), v.value.unit).toString(), updatedAt: stamp });
    return ok(await this.rowFor(ingredientId));
  }

  // ───────────────────────── Proveedores ─────────────────────────

  async listSuppliers(): Promise<SupplierView[]> {
    const [suppliers, ingredients, purchases] = await Promise.all([this.repo.listSuppliers(), this.repo.listIngredients(), this.repo.listPurchases()]);
    return suppliers.map((s) => ({
      ...s,
      ingredientCount: ingredients.filter((i) => i.supplierId === s.id).length,
      purchaseCount: purchases.filter((p) => p.supplierId === s.id).length,
    }));
  }

  async createSupplier(raw: unknown): Promise<ServiceResult<Supplier>> {
    const v = validateSupplierInput(raw);
    if (!v.ok) return fail(400, 'Datos no válidos', { errors: v.errors });
    if (await this.repo.findSupplierByName(v.value.name)) {
      return fail(409, 'Ya existe un proveedor con ese nombre', { errors: { name: 'Ya existe un proveedor con ese nombre' } });
    }
    const stamp = this.now().toISOString();
    const supplier: Supplier = { ...v.value, id: this.newId(), createdAt: stamp, updatedAt: stamp };
    await this.repo.createSupplier(supplier);
    return ok(supplier);
  }

  async updateSupplier(id: string, raw: unknown): Promise<ServiceResult<Supplier>> {
    const existing = await this.repo.getSupplier(id);
    if (!existing) return fail(404, 'Proveedor no encontrado');
    const v = validateSupplierInput(raw);
    if (!v.ok) return fail(400, 'Datos no válidos', { errors: v.errors });
    const dup = await this.repo.findSupplierByName(v.value.name);
    if (dup && dup.id !== id) return fail(409, 'Ya existe un proveedor con ese nombre', { errors: { name: 'Ya existe un proveedor con ese nombre' } });
    return this.repo.transaction(async () => {
      const stamp = this.now().toISOString();
      const supplier: Supplier = { ...v.value, id, createdAt: existing.createdAt, updatedAt: stamp };
      await this.repo.updateSupplier(supplier);
      if (existing.name !== supplier.name) {
        // El nombre en cada ingrediente enlazado sigue al del proveedor (el enlace real es supplierId).
        for (const i of await this.repo.listIngredients()) {
          if (i.supplierId === id) await this.repo.updateIngredient({ ...i, supplier: supplier.name });
        }
      }
      return ok(supplier);
    });
  }

  async deleteSupplier(id: string): Promise<ServiceResult<null>> {
    const existing = await this.repo.getSupplier(id);
    if (!existing) return fail(404, 'Proveedor no encontrado');
    const deps = await this.repo.supplierDependencies(id);
    if (deps.purchases > 0) {
      return fail(409, 'El proveedor tiene compras registradas y no se puede eliminar para conservar el historial. Márcalo como inactivo');
    }
    if (deps.ingredients > 0) {
      return fail(409, `El proveedor está asignado a ${deps.ingredients} ingrediente(s). Cambia su proveedor o márcalo como inactivo`);
    }
    await this.repo.deleteSupplier(id);
    return ok(null);
  }

  async supplierDetail(id: string): Promise<ServiceResult<SupplierDetailView>> {
    const supplier = await this.repo.getSupplier(id);
    if (!supplier) return fail(404, 'Proveedor no encontrado');
    const [ingredients, all] = await Promise.all([this.repo.listIngredients(), this.repo.listPurchases()]);
    const names = new Map(ingredients.map((i) => [i.id, i.name]));
    const mine = all.filter((p) => p.supplierId === id);
    const purchases = mine.map((p) => {
      const t = totalsOf(p);
      return { id: p.id, date: p.date, documentNumber: p.documentNumber, status: p.status, net: t.net, total: t.total };
    });
    const received = mine.filter((p) => p.status === 'received');
    const priceHistory = received
      .flatMap((p) =>
        p.lines.map((l) => {
          const cmp = comparableUnit(UNITS[l.unit].dimension);
          const perBase = effectivePricePerBase(Decimal.parse(l.unitPrice), Decimal.parse(l.discountPct), l.unit);
          return {
            purchaseId: p.id,
            date: p.date,
            documentNumber: p.documentNumber,
            ingredientId: l.ingredientId,
            ingredientName: names.get(l.ingredientId) ?? '—',
            quantity: l.quantity,
            unit: l.unit,
            unitPrice: l.unitPrice,
            discountPct: l.discountPct,
            comparableUnit: cmp,
            pricePerComparable: perBase.mul(UNITS[cmp].toBase).toString(),
          };
        }),
      )
      .sort((a, b) => b.date.localeCompare(a.date));
    const rt = received.map((p) => totalsOf(p));
    return ok({
      supplier,
      ingredients: ingredients.filter((i) => i.supplierId === id).map((i) => ({ id: i.id, name: i.name })),
      purchases,
      priceHistory,
      totals: {
        receivedNet: Decimal.sum(rt.map((t) => Decimal.parse(t.net))).toString(),
        receivedTotal: Decimal.sum(rt.map((t) => Decimal.parse(t.total))).toString(),
        receivedCount: received.length,
      },
    });
  }

  // ───────────────────────── Compras ─────────────────────────

  private async purchaseView(p: Purchase): Promise<PurchaseView> {
    const [supplier, ingredients] = await Promise.all([this.repo.getSupplier(p.supplierId), this.repo.listIngredients()]);
    const names = new Map(ingredients.map((i) => [i.id, i.name]));
    return buildPurchaseView(p, supplier?.name ?? '—', names);
  }

  private async ingredientPurchaseUnits(): Promise<Map<string, UnitCode>> {
    return new Map((await this.repo.listIngredients()).map((i) => [i.id, i.purchaseUnit]));
  }

  async listPurchases(filter: PurchaseFilter = {}): Promise<ServiceResult<PurchaseListView>> {
    if ((filter.from && !isValidDate(filter.from)) || (filter.to && !isValidDate(filter.to))) return fail(400, 'Las fechas del filtro no son válidas');
    const min = filter.minTotal !== undefined && filter.minTotal !== '' ? Decimal.tryParse(filter.minTotal) : null;
    const max = filter.maxTotal !== undefined && filter.maxTotal !== '' ? Decimal.tryParse(filter.maxTotal) : null;
    if ((filter.minTotal && !min) || (filter.maxTotal && !max)) return fail(400, 'Los importes del filtro no son válidos');
    const [all, suppliers, ingredients] = await Promise.all([this.repo.listPurchases(), this.repo.listSuppliers(), this.repo.listIngredients()]);
    const sNames = new Map(suppliers.map((s) => [s.id, s.name]));
    const iNames = new Map(ingredients.map((i) => [i.id, i.name]));
    const q = filter.q?.trim().toLowerCase();
    const views = all
      .filter((p) => !filter.locationId || p.locationId === filter.locationId)
      .filter((p) => !filter.supplierId || p.supplierId === filter.supplierId)
      .filter((p) => !filter.status || p.status === filter.status)
      .filter((p) => !filter.from || p.date >= filter.from)
      .filter((p) => !filter.to || p.date <= filter.to)
      .map((p) => buildPurchaseView(p, sNames.get(p.supplierId) ?? '—', iNames))
      .filter((v) => !min || Decimal.parse(v.totals.total).gte(min))
      .filter((v) => !max || Decimal.parse(v.totals.total).lte(max))
      .filter((v) => !q || v.supplierName.toLowerCase().includes(q) || (v.documentNumber ?? '').toLowerCase().includes(q));
    const received = views.filter((v) => v.status === 'received');
    const pending = views.filter((v) => v.status === 'pending');
    const sum = (xs: PurchaseView[], k: 'net' | 'total') => Decimal.sum(xs.map((v) => Decimal.parse(v.totals[k]))).toString();
    return ok({
      purchases: views,
      totals: {
        count: views.length,
        receivedNet: sum(received, 'net'),
        receivedTotal: sum(received, 'total'),
        pendingTotal: sum(pending, 'total'),
        pendingCount: pending.length,
      },
    });
  }

  async getPurchase(id: string): Promise<ServiceResult<PurchaseView>> {
    const p = await this.repo.getPurchase(id);
    if (!p) return fail(404, 'Compra no encontrada');
    return ok(await this.purchaseView(p));
  }

  /** Comprobaciones comunes de crear/editar. */
  private async checkPurchaseInput(
    raw: unknown,
    excludeId: string | null,
    requireActiveSupplier: boolean,
  ): Promise<ServiceResult<PurchaseBody>> {
    const v = validatePurchaseInput(raw, { ingredientUnits: await this.ingredientPurchaseUnits() });
    if (!v.ok) return fail(400, 'Datos no válidos', { errors: v.errors });
    const supplier = await this.repo.getSupplier(v.value.supplierId);
    if (!supplier) return fail(400, 'Datos no válidos', { errors: { supplierId: 'El proveedor no existe' } });
    if (requireActiveSupplier && !supplier.active) {
      return fail(400, 'Datos no válidos', { errors: { supplierId: 'El proveedor está inactivo' } });
    }
    if (v.value.documentNumber) {
      const dup = await this.repo.findPurchaseByDocument(v.value.supplierId, v.value.documentNumber, excludeId ?? undefined);
      if (dup) {
        return fail(409, `Ya existe una compra de este proveedor con el documento ${v.value.documentNumber}`, {
          errors: { documentNumber: 'Este número de factura o albarán ya está registrado para el proveedor' },
        });
      }
    }
    const loc = await resolveLocationId(this.locations, currentTenantId(),
      isRecord(raw) && 'locationId' in raw ? raw.locationId : undefined,
      excludeId ? (await this.repo.getPurchase(excludeId))?.locationId ?? null : null);
    if (!loc.ok) return loc;
    return ok({ ...v.value, locationId: loc.value });
  }

  async createPurchase(raw: unknown): Promise<ServiceResult<CreatePurchaseResult>> {
    const extras = readPurchaseExtras(raw);
    if (!extras.ok) return fail(400, 'Datos no válidos', { errors: extras.errors });
    return this.repo.transaction(async () => {
      if (extras.value.idempotencyKey) {
        const prior = await this.repo.findPurchaseByKey(extras.value.idempotencyKey);
        if (prior) return ok({ purchase: await this.purchaseView(prior), duplicate: true, receive: null });
      }
      const checked = await this.checkPurchaseInput(raw, null, true);
      if (!checked.ok) return checked;
      const stamp = this.now().toISOString();
      const purchase: Purchase = {
        ...checked.value,
        id: this.newId(),
        status: 'pending',
        receivedAt: null,
        voidedAt: null,
        voidReason: null,
        idempotencyKey: extras.value.idempotencyKey,
        createdAt: stamp,
        updatedAt: stamp,
      };
      await this.repo.createPurchase(purchase);
      let receive: ReceiveResult | null = null;
      if (extras.value.receiveNow) receive = await this.applyReceive(purchase);
      const current = (await this.repo.getPurchase(purchase.id)) as Purchase;
      return ok({ purchase: await this.purchaseView(current), duplicate: false, receive });
    });
  }

  async updatePurchase(id: string, raw: unknown): Promise<ServiceResult<PurchaseView>> {
    return this.repo.transaction(async () => {
      const existing = await this.repo.getPurchase(id);
      if (!existing) return fail(404, 'Compra no encontrada');
      if (existing.status === 'voided') return fail(409, 'Una compra anulada no se puede editar');
      const checked = await this.checkPurchaseInput(raw, id, existing.status === 'pending');
      if (!checked.ok) return checked;
      const stamp = this.now().toISOString();
      if (existing.status === 'received') {
        // Ya movió existencias y costes: solo se corrigen datos administrativos. Lo demás exige anular y rehacer,
        // para que el historial conserve qué pasó realmente.
        const same =
          (checked.value.locationId ?? null) === (existing.locationId ?? null) &&
          checked.value.supplierId === existing.supplierId &&
          checked.value.date === existing.date &&
          JSON.stringify(checked.value.lines) === JSON.stringify(existing.lines);
        if (!same) {
          return fail(409, 'Esta compra ya está recibida: solo se pueden editar el número de documento y las observaciones. Para cambiar líneas, precios, proveedor o fecha, anúlala y regístrala de nuevo');
        }
      }
      const updated: Purchase = {
        ...existing,
        ...(existing.status === 'pending'
          ? { supplierId: checked.value.supplierId, date: checked.value.date, lines: checked.value.lines, locationId: checked.value.locationId }
          : {}),
        documentNumber: checked.value.documentNumber,
        notes: checked.value.notes,
        updatedAt: stamp,
      };
      await this.repo.updatePurchase(updated);
      return ok(await this.purchaseView(updated));
    });
  }

  async deletePurchase(id: string): Promise<ServiceResult<null>> {
    const p = await this.repo.getPurchase(id);
    if (!p) return fail(404, 'Compra no encontrada');
    if (p.status !== 'pending') {
      return fail(409, p.status === 'received' ? 'Una compra recibida no se elimina: anúlala para revertir su efecto conservando el historial' : 'Una compra anulada se conserva como historial');
    }
    await this.repo.deletePurchase(id);
    return ok(null);
  }

  // ───────── Recepción ─────────

  async receivePurchase(id: string, raw?: unknown): Promise<ServiceResult<ReceiveResult>> {
    const v = validateReceiveInput(raw);
    if (!v.ok) return fail(400, 'Datos no válidos', { errors: v.errors });
    return this.repo.transaction(async () => {
      const p = await this.repo.getPurchase(id);
      if (!p) return fail(404, 'Compra no encontrada');
      if (p.status === 'voided') return fail(409, 'Una compra anulada no se puede recibir');
      if (p.status === 'received') {
        // Reabrir y volver a pulsar "Recibir" no duplica nada.
        return ok({ purchase: await this.purchaseView(p), alreadyReceived: true, movementCount: 0, costChanges: [], recipeImpacts: [], costNotUpdated: [] });
      }
      return ok(await this.applyReceive(p));
    });
  }

  /** Debe ejecutarse dentro de una transacción. */
  private async applyReceive(p: Purchase): Promise<ReceiveResult> {
    const stamp = this.now().toISOString();
    const [beforeIngredients, recipes, purchases] = await Promise.all([
      this.repo.listIngredients(),
      this.repo.listRecipes(),
      this.repo.listPurchases(),
    ]);
    const beforeMap = new Map(beforeIngredients.map((i) => [i.id, i]));
    const costChanges: CostChangeView[] = [];
    const costNotUpdated: ReceiveResult['costNotUpdated'] = [];
    let movementCount = 0;

    for (const line of p.lines) {
      const ing = (await this.repo.getIngredient(line.ingredientId)) as Ingredient;
      const key = `receive:${p.id}:${ing.id}`;
      if (!(await this.repo.findMovementByKey(key))) {
        const qBase = toBase(Decimal.parse(line.quantity), line.unit);
        const before = Decimal.parse(ing.stockBase);
        const after = before.add(qBase);
        await this.repo.addMovement({
          id: this.newId(),
          locationId: p.locationId ?? null,
          ingredientId: ing.id,
          type: 'purchase_in',
          quantityBase: qBase.toString(),
          quantity: line.quantity,
          unit: line.unit,
          stockBeforeBase: before.toString(),
          stockAfterBase: after.toString(),
          reason: null,
          purchaseId: p.id,
          idempotencyKey: key,
          negativeAuthorized: false,
          negativeReason: null,
          actor: null,
          createdAt: stamp,
        });
        await this.repo.setIngredientStock(ing.id, after.toString(), stamp);
        movementCount += 1;
      }

      const perBase = effectivePricePerBase(Decimal.parse(line.unitPrice), Decimal.parse(line.discountPct), line.unit);
      if (perBase.lte(0)) {
        costNotUpdated.push({ ingredientId: ing.id, name: ing.name, reason: 'El precio de la línea es 0: no se actualiza el coste' });
        continue;
      }
      const newerExists = purchases.some(
        (o) => o.id !== p.id && o.status === 'received' && o.date > p.date && o.lines.some((l) => l.ingredientId === ing.id),
      );
      if (newerExists) {
        costNotUpdated.push({ ingredientId: ing.id, name: ing.name, reason: PRICE_EPSILON_REASON_OLDER });
        continue;
      }
      const newPrice = priceForIngredientFormat({
        pricePerBase: perBase,
        purchaseQuantity: Decimal.parse(ing.purchaseQuantity),
        purchaseUnit: ing.purchaseUnit,
      });
      if (newPrice.lte(0)) {
        costNotUpdated.push({ ingredientId: ing.id, name: ing.name, reason: 'El precio resultante es demasiado pequeño para guardarse' });
        continue;
      }
      if (newPrice.eq(ing.purchasePrice)) continue; // mismo precio: sin cambio y sin registro de histórico

      const updated: Ingredient = { ...ing, purchasePrice: newPrice.toString(), priceUpdatedAt: stamp, updatedAt: stamp };
      await this.repo.updateIngredient(updated);
      await this.repo.addPriceHistory(historyFrom(updated, this.newId(), stamp, 'purchase', p.id));
      const prevCost = KitchenService.ingredientView(ing).costPerUnit;
      const newCost = KitchenService.ingredientView(updated).costPerUnit;
      const prev = Decimal.parse(prevCost);
      costChanges.push({
        ingredientId: ing.id,
        name: ing.name,
        consumptionUnit: ing.consumptionUnit,
        previousCostPerUnit: prevCost,
        newCostPerUnit: newCost,
        changePct: prev.gt(0) ? Decimal.parse(newCost).sub(prev).div(prev).mul(100).toString() : null,
        previousPurchasePrice: ing.purchasePrice,
        newPurchasePrice: updated.purchasePrice,
      });
    }

    const received: Purchase = { ...p, status: 'received', receivedAt: stamp, updatedAt: stamp };
    await this.repo.updatePurchase(received);

    const afterMap = new Map((await this.repo.listIngredients()).map((i) => [i.id, i]));
    const recipeImpacts = this.impacts(recipes, beforeMap, afterMap, costChanges);
    return { purchase: await this.purchaseView(received), alreadyReceived: false, movementCount, costChanges, recipeImpacts, costNotUpdated };
  }

  /** Recetas cuyo coste cambia por los ingredientes con nuevo coste. NO se modifica ninguna receta ni precio de venta. */
  private impacts(
    recipes: readonly import('../shared/types.ts').Recipe[],
    before: ReadonlyMap<string, Ingredient>,
    after: ReadonlyMap<string, Ingredient>,
    changes: readonly CostChangeView[],
  ): RecipeImpactView[] {
    const changed = new Map(changes.map((c) => [c.ingredientId, c.name]));
    const out: RecipeImpactView[] = [];
    for (const r of recipes) {
      const causedBy = r.lines.filter((l) => changed.has(l.ingredientId)).map((l) => changed.get(l.ingredientId) as string);
      if (causedBy.length === 0) continue;
      const b = KitchenService.recipeView(r, before);
      const a = KitchenService.recipeView(r, after);
      const delta = Decimal.parse(a.costPerServing).sub(b.costPerServing);
      out.push({
        id: r.id,
        name: r.name,
        servings: r.servings,
        causedBy,
        before: snapshot(b),
        after: snapshot(a),
        costDeltaPerServing: delta.toString(),
        sellingPriceGross: r.sellingPriceGross,
      });
    }
    return out.sort((x, y) => Decimal.parse(y.costDeltaPerServing).cmp(x.costDeltaPerServing));
  }

  // ───────── Anulación ─────────

  /**
   * Anula una compra. Si ya estaba recibida, revierte sus existencias con movimientos compensatorios (el
   * historial original se conserva) y restaura el coste anterior solo si nadie lo cambió después.
   */
  async voidPurchase(id: string, raw: unknown): Promise<ServiceResult<VoidResult>> {
    const v = validateVoidInput(raw);
    if (!v.ok) return fail(400, 'Datos no válidos', { errors: v.errors });
    return this.repo.transaction(async () => {
      const p = await this.repo.getPurchase(id);
      if (!p) return fail(404, 'Compra no encontrada');
      if (p.status === 'voided') return fail(409, 'La compra ya está anulada');
      const stamp = this.now().toISOString();
      const costsRestored: VoidResult['costsRestored'] = [];
      const costsKept: VoidResult['costsKept'] = [];
      let movementCount = 0;

      if (p.status === 'received') {
        const offenders: string[] = [];
        for (const line of p.lines) {
          const ing = (await this.repo.getIngredient(line.ingredientId)) as Ingredient;
          const after = Decimal.parse(ing.stockBase).sub(toBase(Decimal.parse(line.quantity), line.unit));
          if (after.isNegative()) offenders.push(`${ing.name}: quedaría en ${fromBase(after, ing.purchaseUnit).toString()} ${ing.purchaseUnit}`);
        }
        if (offenders.length > 0 && !v.value.allowNegative) {
          return fail(409, 'Anular esta compra dejaría existencias en negativo (ya se consumió parte de la mercancía). Si es correcto, autorízalo y explica el motivo', { items: offenders });
        }
        for (const line of p.lines) {
          const ing = (await this.repo.getIngredient(line.ingredientId)) as Ingredient;
          const key = `void:${p.id}:${ing.id}`;
          if (await this.repo.findMovementByKey(key)) continue;
          const qBase = toBase(Decimal.parse(line.quantity), line.unit);
          const before = Decimal.parse(ing.stockBase);
          const after = before.sub(qBase);
          await this.repo.addMovement({
            id: this.newId(),
            locationId: p.locationId ?? null,
            ingredientId: ing.id,
            type: 'void_reversal',
            quantityBase: qBase.neg().toString(),
            quantity: line.quantity,
            unit: line.unit,
            stockBeforeBase: before.toString(),
            stockAfterBase: after.toString(),
            reason: `Anulación de la compra: ${v.value.reason}`,
            purchaseId: p.id,
            idempotencyKey: key,
            negativeAuthorized: after.isNegative(),
            negativeReason: after.isNegative() ? v.value.negativeReason : null,
            actor: null,
            createdAt: stamp,
          });
          await this.repo.setIngredientStock(ing.id, after.toString(), stamp);
          movementCount += 1;
        }

        for (const line of p.lines) {
          const ing = (await this.repo.getIngredient(line.ingredientId)) as Ingredient;
          const history = await this.repo.listPriceHistory(ing.id);
          const idx = history.findIndex((h) => h.purchaseId === p.id && h.source === 'purchase');
          if (idx < 0) continue; // esta compra no cambió el coste
          if (idx !== history.length - 1) {
            costsKept.push({ ingredientId: ing.id, name: ing.name, reason: 'El coste cambió después de esta compra; se mantiene el actual' });
            continue;
          }
          const prev = history[idx - 1];
          if (!prev) continue;
          const restored: Ingredient = {
            ...ing,
            purchasePrice: prev.purchasePrice,
            purchaseQuantity: prev.purchaseQuantity,
            purchaseUnit: prev.purchaseUnit,
            priceUpdatedAt: stamp,
            updatedAt: stamp,
          };
          await this.repo.updateIngredient(restored);
          await this.repo.addPriceHistory(historyFrom(restored, this.newId(), stamp, 'void', p.id));
          costsRestored.push({ ingredientId: ing.id, name: ing.name });
        }
      }

      const voided: Purchase = { ...p, status: 'voided', voidedAt: stamp, voidReason: v.value.reason, updatedAt: stamp };
      await this.repo.updatePurchase(voided);
      return ok({ purchase: await this.purchaseView(voided), movementCount, costsRestored, costsKept });
    });
  }

  // ───────────────────────── Comparador ─────────────────────────

  /** Compara proveedores de un ingrediente con su última compra recibida, en unidad comparable (€/kg, €/l, €/ud). */
  async compareSuppliers(ingredientId: string): Promise<ServiceResult<CompareView>> {
    const ing = await this.repo.getIngredient(ingredientId);
    if (!ing) return fail(404, 'Ingrediente no encontrado');
    const [purchases, suppliers] = await Promise.all([this.repo.listPurchases(), this.repo.listSuppliers()]);
    const sMap = new Map(suppliers.map((s) => [s.id, s]));
    const latest = new Map<string, { purchase: Purchase; line: Purchase['lines'][number] }>();
    for (const p of purchases) {
      if (p.status !== 'received') continue;
      const line = p.lines.find((l) => l.ingredientId === ingredientId);
      if (!line) continue;
      const cur = latest.get(p.supplierId);
      if (!cur || p.date > cur.purchase.date || (p.date === cur.purchase.date && (p.receivedAt ?? '') > (cur.purchase.receivedAt ?? ''))) {
        latest.set(p.supplierId, { purchase: p, line });
      }
    }
    const base: CompareView = { ingredient: { id: ing.id, name: ing.name }, comparableUnit: comparableUnit(UNITS[ing.purchaseUnit].dimension), rows: [], error: null };
    const entries = [...latest.entries()];
    if (entries.length < 2) {
      return ok({ ...base, error: 'Hace falta al menos una compra recibida de este ingrediente en dos proveedores distintos para poder compararlos' });
    }
    const offers: Offer[] = entries.map(([supplierId, { line }]) => ({
      label: supplierId,
      price: Decimal.parse(line.unitPrice).mul(line.quantity),
      quantity: Decimal.parse(line.quantity),
      unit: line.unit,
      discountPct: Decimal.parse(line.discountPct),
    }));
    const outcome = compareOffers(offers);
    if (!outcome.ok) return ok({ ...base, error: outcome.error });
    const rows = outcome.results.map((r) => {
      const { purchase } = latest.get(r.label) as { purchase: Purchase; line: Purchase['lines'][number] };
      const s = sMap.get(r.label) as Supplier;
      return {
        supplierId: s.id,
        supplierName: s.name,
        supplierActive: s.active,
        price: r.price.toString(),
        quantity: r.quantity.toString(),
        unit: r.unit,
        discountPct: r.discountPct.toString(),
        costPerComparable: r.costPerComparable.toString(),
        cheapest: r.cheapest,
        differencePct: r.differencePct ? r.differencePct.toString() : null,
        lastPurchaseDate: purchase.date,
        documentNumber: purchase.documentNumber,
      };
    });
    return ok({ ...base, comparableUnit: outcome.comparableUnit, rows });
  }

  /** Comparador libre: ofertas escritas a mano (p. ej. 12 € por 5 kg frente a 26,40 € por 10 kg). */
  compareFreeOffers(raw: unknown): ServiceResult<{
    comparableUnit: UnitCode;
    results: { label: string; price: string; quantity: string; unit: UnitCode; discountPct: string; costPerComparable: string; cheapest: boolean; differencePct: string | null }[];
  }> {
    const list = (raw as { offers?: unknown } | null)?.offers;
    if (!Array.isArray(list)) return fail(400, 'Indica las ofertas a comparar');
    if (list.length > 20) return fail(400, 'Compara como máximo 20 ofertas a la vez');
    const offers: Offer[] = [];
    const errors: Record<string, string> = {};
    list.forEach((o: unknown, i: number) => {
      const r = (o ?? {}) as Record<string, unknown>;
      const price = typeof r.price === 'string' || typeof r.price === 'number' ? Decimal.tryParse(r.price) : null;
      const quantity = typeof r.quantity === 'string' || typeof r.quantity === 'number' ? Decimal.tryParse(r.quantity) : null;
      const discount = r.discountPct === undefined || r.discountPct === '' ? Decimal.ZERO : typeof r.discountPct === 'string' || typeof r.discountPct === 'number' ? Decimal.tryParse(r.discountPct) : null;
      const label = typeof r.label === 'string' && r.label.trim() ? r.label.trim().slice(0, 120) : `Oferta ${i + 1}`;
      if (!price || price.isNegative()) errors[`offers.${i}.price`] = 'El precio debe ser un número igual o mayor que 0';
      if (!quantity || quantity.lte(0)) errors[`offers.${i}.quantity`] = 'La cantidad debe ser mayor que 0';
      if (!discount || discount.isNegative() || discount.gt(100)) errors[`offers.${i}.discountPct`] = 'El descuento debe estar entre 0 y 100';
      if (!isUnitCode(r.unit)) errors[`offers.${i}.unit`] = 'La unidad no es válida';
      if (price && quantity && discount && isUnitCode(r.unit)) offers.push({ label, price, quantity, unit: r.unit, discountPct: discount });
    });
    if (Object.keys(errors).length > 0) return fail(400, 'Datos no válidos', { errors });
    const outcome = compareOffers(offers);
    if (!outcome.ok) return fail(400, outcome.error);
    return ok({
      comparableUnit: outcome.comparableUnit,
      results: outcome.results.map((r) => ({
        label: r.label,
        price: r.price.toString(),
        quantity: r.quantity.toString(),
        unit: r.unit,
        discountPct: r.discountPct.toString(),
        costPerComparable: r.costPerComparable.toString(),
        cheapest: r.cheapest,
        differencePct: r.differencePct ? r.differencePct.toString() : null,
      })),
    });
  }

  // ───────────────────────── Panel ─────────────────────────

  private currentMonth(): string {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: this.timeZone, year: 'numeric', month: '2-digit' }).formatToParts(this.now());
    const y = parts.find((p) => p.type === 'year')?.value ?? '';
    const m = parts.find((p) => p.type === 'month')?.value ?? '';
    return `${y}-${m}`;
  }

  async dashboardExtras(): Promise<{ inventory: InventoryDashboard; purchasing: PurchasingDashboard }> {
    const [{ rows, summary }, listed] = await Promise.all([this.inventory(), this.listPurchases()]);
    const views = listed.ok ? listed.value.purchases : [];
    const attention = rows
      .filter((r) => r.status !== 'ok')
      .sort((a, b) => (a.status === b.status ? a.name.localeCompare(b.name, 'es') : a.status === 'out' ? -1 : 1))
      .map((r) => ({ ingredientId: r.ingredientId, name: r.name, status: r.status, stock: r.stock, minStock: r.minStock, unit: r.unit }));

    const month = this.currentMonth();
    const inMonth = views.filter((v) => v.status === 'received' && v.date.startsWith(month));
    const bySupplier = new Map<string, { supplierId: string; name: string; net: Decimal; total: Decimal; count: number }>();
    for (const v of inMonth) {
      const cur = bySupplier.get(v.supplierId) ?? { supplierId: v.supplierId, name: v.supplierName, net: Decimal.ZERO, total: Decimal.ZERO, count: 0 };
      cur.net = cur.net.add(v.totals.net);
      cur.total = cur.total.add(v.totals.total);
      cur.count += 1;
      bySupplier.set(v.supplierId, cur);
    }
    return {
      inventory: { summary, attention },
      purchasing: {
        month,
        monthNet: Decimal.sum(inMonth.map((v) => Decimal.parse(v.totals.net))).toString(),
        monthTotal: Decimal.sum(inMonth.map((v) => Decimal.parse(v.totals.total))).toString(),
        monthCount: inMonth.length,
        bySupplier: [...bySupplier.values()]
          .sort((a, b) => b.net.cmp(a.net))
          .map((s) => ({ supplierId: s.supplierId, name: s.name, net: s.net.toString(), total: s.total.toString(), count: s.count })),
        pendingCount: views.filter((v) => v.status === 'pending').length,
        latest: views
          .slice(0, 5)
          .map((v) => ({ id: v.id, date: v.date, supplierName: v.supplierName, documentNumber: v.documentNumber, status: v.status, total: v.totals.total })),
      },
    };
  }
}

// ───────────────────────── Auxiliares ─────────────────────────

type PurchaseBody = Pick<Purchase, 'locationId' | 'supplierId' | 'date' | 'documentNumber' | 'notes' | 'lines'>;

function summarize(rows: readonly InventoryRowView[]): InventorySummary {
  return {
    itemCount: rows.length,
    totalValue: Decimal.sum(rows.map((r) => Decimal.parse(r.value))).toString(),
    lowCount: rows.filter((r) => r.status === 'low').length,
    outCount: rows.filter((r) => r.status === 'out').length,
    hasStockData: rows.some((r) => r.movementCount > 0),
  };
}

function amountsView(a: { gross: Decimal; discount: Decimal; net: Decimal; vat: Decimal; total: Decimal }): AmountsView {
  return { gross: a.gross.toString(), discount: a.discount.toString(), net: a.net.toString(), vat: a.vat.toString(), total: a.total.toString() };
}

function lineAmounts(l: Purchase['lines'][number]) {
  return purchaseLineAmounts({
    quantity: Decimal.parse(l.quantity),
    unitPrice: Decimal.parse(l.unitPrice),
    discountPct: Decimal.parse(l.discountPct),
    vatPct: Decimal.parse(l.vatPct),
  });
}

function totalsOf(p: Purchase): AmountsView {
  return amountsView(purchaseTotals(p.lines.map(lineAmounts)));
}

function buildPurchaseView(p: Purchase, supplierName: string, ingredientNames: ReadonlyMap<string, string>): PurchaseView {
  const lines: PurchaseLineView[] = p.lines.map((l) => ({
    ...l,
    ...amountsView(lineAmounts(l)),
    ingredientName: ingredientNames.get(l.ingredientId) ?? '—',
  }));
  const { idempotencyKey: _k, lines: _l, ...rest } = p;
  return { ...rest, supplierName, lines, totals: totalsOf(p) };
}
