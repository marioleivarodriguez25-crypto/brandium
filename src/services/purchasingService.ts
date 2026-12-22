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
  InventoryLocationView,
  InventoryRowView,
  InventorySummary,
  InventoryView,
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
import type { LocationRecord, LocationsStore } from '../locations/store.ts';
import { ensurePrimaryLocation, matchesLocationFilter, resolveLocationId } from '../locations/resolve.ts';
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
    // Los repositorios reales también son LocationsStore: si no se pasa
    // aparte, se usa el propio repo para resolver locales y existencias.
    this.locations = deps.locations
      ?? (typeof (deps.repo as Partial<LocationsStore>).listLocations === 'function'
        ? deps.repo as unknown as LocationsStore
        : undefined);
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? randomUUID;
    this.timeZone = deps.timeZone ?? 'Europe/Madrid';
  }

  // ───────────────────────── Inventario ─────────────────────────
  //
  // Existencias SEPARADAS por local (ingredient_location_stock) y mínimo
  // POR LOCAL. La vista sin local suma todos (totales exactos) y desglosa;
  // la vista de un local muestra solo ese. Un local alerta solo si está
  // «seguido» para ese ingrediente: tiene mínimo, existencias o
  // movimientos allí (no se marca agotado en un local donde nunca hubo).

  private async locationList(): Promise<LocationRecord[]> {
    if (!this.locations) return [];
    await ensurePrimaryLocation(this.locations, currentTenantId(), { now: this.now, newId: this.newId });
    return this.locations.listLocations();
  }

  private async locationNames(): Promise<Map<string, string>> {
    return new Map((await this.locationList()).map((l) => [l.id, l.name]));
  }

  /** Existencias actuales de un ingrediente en un local (null = principal). */
  private async stockAt(ingredientId: string, locationId: string | null): Promise<Decimal> {
    const row = await this.repo.getLocationStock(ingredientId, locationId);
    return Decimal.parse(row?.stockBase ?? '0');
  }

  async inventory(locationId?: string): Promise<InventoryView> {
    const [ingredients, locations, stockRows, movements] = await Promise.all([
      this.repo.listIngredients(), this.locationList(),
      this.repo.listLocationStock(), this.repo.listMovements(),
    ]);
    const primary = locations.find((l) => l.isPrimary) ?? locations[0] ?? null;
    const selected = locationId ? locations.find((l) => l.id === locationId) ?? null : null;
    const scope = selected ? [selected] : locations;
    const stockBy = new Map(stockRows.map((r) => [`${r.ingredientId}:${r.locationId}`, r]));
    const stats = new Map<string, { count: number; last: string | null }>();
    for (const m of movements) {
      const locId = m.locationId ?? primary?.id ?? '';
      const key = `${m.ingredientId}:${locId}`;
      const st = stats.get(key);
      if (!st) stats.set(key, { count: 1, last: m.createdAt }); // más reciente primero
      else st.count += 1;
    }

    // ¿El ingrediente está seguido en algún local? Si no lo está en
    // ninguno, el principal cuenta como seguido (comportamiento histórico:
    // un ingrediente recién creado sin existencias avisa en el principal).
    const trackedSomewhere = new Set<string>();
    for (const r of stockRows) {
      if (!Decimal.parse(r.stockBase).isZero() || Decimal.parse(r.minStockBase).gt(0)) {
        trackedSomewhere.add(r.ingredientId);
      }
    }
    for (const m of movements) trackedSomewhere.add(m.ingredientId);

    const rows: InventoryRowView[] = ingredients.map((i) => {
      const price = Decimal.parse(i.purchasePrice);
      const qty = Decimal.parse(i.purchaseQuantity);
      const views: InventoryLocationView[] = scope.map((loc) => {
        const row = stockBy.get(`${i.id}:${loc.id}`);
        const stock = Decimal.parse(row?.stockBase ?? '0');
        const min = Decimal.parse(row?.minStockBase ?? '0');
        const st = stats.get(`${i.id}:${loc.id}`);
        const tracked = (st?.count ?? 0) > 0 || min.gt(0) || !stock.isZero()
          || (loc.isPrimary && !trackedSomewhere.has(i.id));
        return {
          locationId: loc.id, locationName: loc.name, isPrimary: loc.isPrimary, active: loc.active,
          stock: fromBase(stock, i.purchaseUnit).toString(),
          minStock: fromBase(min, i.purchaseUnit).toString(),
          status: tracked ? stockStatus(stock, min) : 'ok',
          tracked,
          value: inventoryValue({ stockBase: stock, purchasePrice: price, purchaseQuantity: qty, purchaseUnit: i.purchaseUnit }).toString(),
          movementCount: st?.count ?? 0,
          lastMovementAt: st?.last ?? null,
        };
      });
      // Sin locales conocidos (servicio sin store): total del ingrediente.
      const totalStock = views.length
        ? Decimal.sum(scope.map((loc) => Decimal.parse(stockBy.get(`${i.id}:${loc.id}`)?.stockBase ?? '0')))
        : Decimal.parse(i.stockBase);
      const totalMin = views.length
        ? Decimal.sum(scope.map((loc) => Decimal.parse(stockBy.get(`${i.id}:${loc.id}`)?.minStockBase ?? '0')))
        : Decimal.parse(i.minStockBase);
      const status = views.some((v) => v.status === 'out') ? 'out'
        : views.some((v) => v.status === 'low') ? 'low'
        : views.length ? 'ok' : stockStatus(totalStock, totalMin);
      const lastMovementAt = views.map((v) => v.lastMovementAt).filter(Boolean).sort().at(-1) ?? null;
      return {
        ingredientId: i.id, name: i.name, category: i.category,
        supplierId: i.supplierId, supplier: i.supplier, unit: i.purchaseUnit,
        stock: fromBase(totalStock, i.purchaseUnit).toString(),
        minStock: fromBase(totalMin, i.purchaseUnit).toString(),
        status,
        costPerUnit: purchaseCostPerUnit(price, qty).toString(),
        value: Decimal.sum(views.map((v) => Decimal.parse(v.value))).toString(),
        movementCount: views.reduce((n, v) => n + v.movementCount, 0),
        lastMovementAt,
        locationId: selected?.id ?? null,
        locationName: selected?.name ?? null,
        locations: views,
      };
    });
    return {
      rows,
      summary: summarize(rows),
      locationId: selected?.id ?? null,
      locationName: selected?.name ?? null,
      locations: locations.map((l) => ({ id: l.id, name: l.name, isPrimary: l.isPrimary, active: l.active })),
    };
  }

  private async rowFor(ingredientId: string, locationId?: string): Promise<InventoryRowView> {
    const inv = await this.inventory(locationId);
    return inv.rows.find((r) => r.ingredientId === ingredientId) as InventoryRowView;
  }

  private async toMovementView(
    m: InventoryMovement, ing: Ingredient, docs: Map<string, string | null>,
    names?: Map<string, string>,
  ): Promise<MovementView> {
    const map = names ?? await this.locationNames();
    return {
      ...m,
      locationName: m.locationId ? (map.get(m.locationId) ?? null) : null,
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
    const [moves, docs, names] = await Promise.all([
      this.repo.listMovements({ ingredientId, limit, ...(locationId ? { locationId } : {}) }),
      this.docMap(), this.locationNames(),
    ]);
    return ok(await Promise.all(moves.map((m) => this.toMovementView(m, ing, docs, names))));
  }

  /** Últimos movimientos de todo el inventario (para la vista general). */
  async recentMovements(limit = 50, locationId?: string): Promise<{ ingredientName: string; view: MovementView }[]> {
    const [moves, ingredients, docs, names] = await Promise.all([
      this.repo.listMovements({ limit, ...(locationId ? { locationId } : {}) }),
      this.repo.listIngredients(), this.docMap(), this.locationNames(),
    ]);
    const map = new Map(ingredients.map((i) => [i.id, i]));
    const out: { ingredientName: string; view: MovementView }[] = [];
    for (const m of moves) {
      const ing = map.get(m.ingredientId);
      if (ing) out.push({ ingredientName: ing.name, view: await this.toMovementView(m, ing, docs, names) });
    }
    return out;
  }

  /**
   * Salida manual, merma, ajuste o corrección de existencias EN UN LOCAL
   * (sin locationId, el principal). Atómico e idempotente. El negativo se
   * juzga en ese local: tener stock en otro no lo cubre. Dejarlo en
   * negativo exige autorización explícita y explicación registrada.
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
          return ok({
            movement: await this.toMovementView(prior, ing, docs),
            row: await this.rowFor(ingredientId, prior.locationId ?? undefined),
            duplicate: true,
          });
        }
      }

      const loc = await resolveLocationId(this.locations, currentTenantId(), req.locationId ?? undefined);
      if (!loc.ok) return loc;
      const current = await this.stockAt(ingredientId, loc.value);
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
      if (delta.isZero()) return fail(400, 'El recuento coincide con las existencias actuales de ese local: no hay nada que corregir');

      const after = current.add(delta);
      const negative = after.isNegative();
      if (negative && !req.allowNegative) {
        const names = await this.locationNames();
        const where = loc.value ? (names.get(loc.value) ?? 'ese local') : 'el local principal';
        return fail(409, 'El movimiento dejaría las existencias en negativo en ese local. Si es correcto, autorízalo y explica el motivo', {
          items: [`${ing.name} en ${where}: ${fromBase(current, ing.purchaseUnit).toString()} ${ing.purchaseUnit} → ${fromBase(after, ing.purchaseUnit).toString()} ${ing.purchaseUnit}`],
        });
      }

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
      await this.repo.setLocationStock(ingredientId, loc.value, after.toString(), stamp);
      const docs = await this.docMap();
      return ok({
        movement: await this.toMovementView(movement, ing, docs),
        row: await this.rowFor(ingredientId, loc.value ?? undefined),
        duplicate: false,
      });
    });
  }

  /** Mínimo POR LOCAL (sin locationId, el principal). */
  async setMinStock(ingredientId: string, raw: unknown): Promise<ServiceResult<InventoryRowView>> {
    const ing = await this.repo.getIngredient(ingredientId);
    if (!ing) return fail(404, 'Ingrediente no encontrado');
    const v = validateMinStockInput(raw, ing.purchaseUnit);
    if (!v.ok) return fail(400, 'Datos no válidos', { errors: v.errors });
    const loc = await resolveLocationId(this.locations, currentTenantId(), v.value.locationId ?? undefined);
    if (!loc.ok) return loc;
    const stamp = this.now().toISOString();
    const done = await this.repo.setLocationMinStock(
      ingredientId, loc.value,
      toBase(Decimal.parse(v.value.minStock), v.value.unit).toString(), stamp);
    if (!done) return fail(400, 'Revisa los campos marcados', { errors: { locationId: 'El local no existe en esta empresa' } });
    return ok(await this.rowFor(ingredientId, loc.value ?? undefined));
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
    const supplier: Supplier = { ...v.value, id: this.newId(), directoryEntryId: null, createdAt: stamp, updatedAt: stamp };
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
      const supplier: Supplier = { ...v.value, id, directoryEntryId: existing.directoryEntryId ?? null, createdAt: existing.createdAt, updatedAt: stamp };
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
    if (deps.deposits > 0) {
      return fail(409, `El proveedor tiene ${deps.deposits} fianza(s) vinculada(s) y no se puede eliminar para conservar su historial. Márcalo como inactivo o desvincula las fianzas`);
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
    const [all, suppliers, ingredients, locs] = await Promise.all([
      this.repo.listPurchases(), this.repo.listSuppliers(), this.repo.listIngredients(),
      filter.locationId && this.locations ? this.locations.listLocations() : Promise.resolve([] as LocationRecord[]),
    ]);
    const sNames = new Map(suppliers.map((s) => [s.id, s.name]));
    const iNames = new Map(ingredients.map((i) => [i.id, i.name]));
    const q = filter.q?.trim().toLowerCase();
    const views = all
      .filter((p) => !filter.locationId || (locs.length
        ? matchesLocationFilter(p.locationId, filter.locationId, locs)
        : p.locationId === filter.locationId))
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
        const before = await this.stockAt(ing.id, p.locationId ?? null);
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
        await this.repo.setLocationStock(ing.id, p.locationId ?? null, after.toString(), stamp);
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
          const after = (await this.stockAt(ing.id, p.locationId ?? null))
            .sub(toBase(Decimal.parse(line.quantity), line.unit));
          if (after.isNegative()) offenders.push(`${ing.name}: quedaría en ${fromBase(after, ing.purchaseUnit).toString()} ${ing.purchaseUnit} en el local de la compra`);
        }
        if (offenders.length > 0 && !v.value.allowNegative) {
          return fail(409, 'Anular esta compra dejaría existencias en negativo (ya se consumió parte de la mercancía). Si es correcto, autorízalo y explica el motivo', { items: offenders });
        }
        for (const line of p.lines) {
          const ing = (await this.repo.getIngredient(line.ingredientId)) as Ingredient;
          const key = `void:${p.id}:${ing.id}`;
          if (await this.repo.findMovementByKey(key)) continue;
          const qBase = toBase(Decimal.parse(line.quantity), line.unit);
          const before = await this.stockAt(ing.id, p.locationId ?? null);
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
          await this.repo.setLocationStock(ing.id, p.locationId ?? null, after.toString(), stamp);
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
      .flatMap((r) => r.locations
        .filter((l) => l.tracked && l.status !== 'ok')
        .map((l) => ({
          ingredientId: r.ingredientId, name: r.name, status: l.status,
          stock: l.stock, minStock: l.minStock, unit: r.unit,
          locationId: l.locationId, locationName: l.locationName,
        })))
      .sort((a, b) => (a.status === b.status
        ? a.name.localeCompare(b.name, 'es') || (a.locationName ?? '').localeCompare(b.locationName ?? '', 'es')
        : a.status === 'out' ? -1 : 1));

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
  const alerts = rows.flatMap((r) => r.locations.filter((l) => l.tracked));
  return {
    itemCount: rows.length,
    totalValue: Decimal.sum(rows.map((r) => Decimal.parse(r.value))).toString(),
    lowCount: alerts.filter((l) => l.status === 'low').length,
    outCount: alerts.filter((l) => l.status === 'out').length,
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
