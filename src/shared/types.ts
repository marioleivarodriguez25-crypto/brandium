import type { UnitCode } from './engine/units.ts';

/**
 * Tipos de dominio. Todos los importes y cantidades viajan como TEXTO decimal
 * ("12.50") para no perder precisión por el camino (JSON, BD, navegador).
 */

export interface IngredientInput {
  name: string;
  category: string;
  supplier: string | null;
  /** Precio pagado por la cantidad comprada, SIN IVA. */
  purchasePrice: string;
  purchaseQuantity: string;
  purchaseUnit: UnitCode;
  consumptionUnit: UnitCode;
  /** 0 ≤ merma < 100 */
  wastePct: string;
  /** Proveedor habitual. Si falta pero `supplier` trae un nombre, el servicio lo busca o lo crea. */
  supplierId?: string | null;
}

export interface Ingredient extends IngredientInput {
  id: string;
  supplierId: string | null;
  /** ISO 8601. Se actualiza cuando cambia el precio, la cantidad o la unidad de compra. */
  priceUpdatedAt: string;
  /**
   * Existencias TOTALES en UNIDAD BASE (g, ml, ud): suma exacta de las
   * existencias por local (ingredient_location_stock). Solo cambian
   * mediante movimientos de inventario en un local concreto.
   */
  stockBase: string;
  /**
   * Suma de los mínimos por local en unidad base (compatibilidad: el
   * mínimo que manda para alertar es el de cada local). 0 = sin mínimos.
   */
  minStockBase: string;
  isDemo: boolean;
  createdAt: string;
  updatedAt: string;
}

/** Origen de un registro del histórico de precios. */
export type PriceSource = 'manual' | 'purchase' | 'void';

/** Foto de las condiciones de compra de un ingrediente en un momento dado. Solo se añade, nunca se edita. */
export interface PriceHistoryEntry {
  id: string;
  ingredientId: string;
  purchasePrice: string;
  purchaseQuantity: string;
  purchaseUnit: UnitCode;
  wastePct: string;
  consumptionUnit: UnitCode;
  /** ISO 8601 */
  recordedAt: string;
  source: PriceSource;
  /** Compra que originó el registro (source = purchase | void). */
  purchaseId: string | null;
}

// ───── Proveedores ─────

export interface SupplierInput {
  name: string;
  /** CIF/NIF opcional, tal como lo introduce el usuario (normalizado a mayúsculas, sin espacios). */
  taxId: string | null;
  contactName: string | null;
  phone: string | null;
  email: string | null;
  address: string | null;
  notes: string;
  active: boolean;
}

export interface Supplier extends SupplierInput {
  id: string;
  /**
   * Ficha del directorio (Descubrir) de la que se copió este proveedor, si
   * vino de ahí. Null en proveedores creados a mano. Una empresa no puede
   * añadir dos veces la misma ficha (índice único parcial por empresa).
   */
  directoryEntryId?: string | null;
  createdAt: string;
  updatedAt: string;
}

// ───── Inventario ─────

export type MovementType = 'purchase_in' | 'manual_out' | 'waste' | 'adjustment' | 'correction' | 'void_reversal';

export interface InventoryMovement {
  id: string;
  /** Local del movimiento (multilocal); null solo en registros sin asignar. */
  locationId?: string | null;
  ingredientId: string;
  type: MovementType;
  /** Variación CON SIGNO en unidad base (+ entrada, − salida). */
  quantityBase: string;
  /** Cantidad tal como se introdujo (siempre positiva) y su unidad. */
  quantity: string;
  unit: UnitCode;
  stockBeforeBase: string;
  stockAfterBase: string;
  reason: string | null;
  /** Compra que originó el movimiento (purchase_in | void_reversal). */
  purchaseId: string | null;
  /** Clave de idempotencia enviada por el cliente. */
  idempotencyKey: string | null;
  /** True si dejó las existencias en negativo con autorización explícita. */
  negativeAuthorized: boolean;
  negativeReason: string | null;
  /** Usuario. Siempre null hasta que exista autenticación. */
  actor: string | null;
  createdAt: string;
}

export type StockStatusCode = 'ok' | 'low' | 'out';

/** Existencias de un ingrediente en UN local (unidad base, texto decimal exacto). */
export interface IngredientLocationStock {
  ingredientId: string;
  locationId: string;
  stockBase: string;
  /** Mínimo de ESTE local. 0 = sin mínimo en este local. */
  minStockBase: string;
  updatedAt: string;
}

/** Desglose de existencias de un ingrediente en un local, para la UI/API. */
export interface InventoryLocationView {
  locationId: string;
  locationName: string;
  isPrimary: boolean;
  active: boolean;
  stock: string;
  minStock: string;
  status: StockStatusCode;
  /** True si este local tiene mínimo, existencias o movimientos: solo entonces alerta. */
  tracked: boolean;
  value: string;
  movementCount: number;
  lastMovementAt: string | null;
}

export interface InventoryRowView {
  ingredientId: string;
  name: string;
  category: string;
  supplierId: string | null;
  supplier: string | null;
  /** Unidad de inventario = unidad de compra del ingrediente. */
  unit: UnitCode;
  stock: string;
  minStock: string;
  status: StockStatusCode;
  /** Coste de compra por unidad de inventario (sin IVA, sin merma). */
  costPerUnit: string;
  /** Valor estimado = existencias × último precio de compra. */
  value: string;
  movementCount: number;
  lastMovementAt: string | null;
  /** Local de la vista (null = todos los locales, stock/minStock son totales). */
  locationId: string | null;
  locationName: string | null;
  /** Desglose por local (siempre presente; en vista de un local, solo ese). */
  locations: InventoryLocationView[];
}

export interface InventorySummary {
  itemCount: number;
  totalValue: string;
  /** Alertas ingrediente×local en el ámbito de la vista (un ingrediente puede alertar en varios locales). */
  lowCount: number;
  outCount: number;
  /** False si ningún ingrediente tiene movimientos: el valor 0 significa "sin datos", no "valor cero". */
  hasStockData: boolean;
}

export interface InventoryView {
  rows: InventoryRowView[];
  summary: InventorySummary;
  /** Local seleccionado (null = todos). */
  locationId: string | null;
  locationName: string | null;
  locations: { id: string; name: string; isPrimary: boolean; active: boolean }[];
}

export interface MovementView extends InventoryMovement {
  locationName: string | null;
  /** Cantidad con signo en la unidad de inventario del ingrediente. */
  quantityInUnit: string;
  stockAfterInUnit: string;
  unitLabel: UnitCode;
  documentNumber: string | null;
}

export interface MovementResult {
  movement: MovementView;
  row: InventoryRowView;
  /** True si la clave de idempotencia ya existía: no se registró nada nuevo. */
  duplicate: boolean;
}

// ───── Compras ─────

export type PurchaseStatus = 'pending' | 'received' | 'voided';

export interface PurchaseLineInput {
  ingredientId: string;
  quantity: string;
  unit: UnitCode;
  /** Precio por unidad de la línea, SIN IVA y antes de descuento. */
  unitPrice: string;
  /** 0–100 */
  discountPct: string;
  /** Uno de VAT_RATES */
  vatPct: string;
}

export interface PurchaseInput {
  /** Local de la compra (multilocal); si falta, el principal. */
  locationId?: string | null;
  supplierId: string;
  /** YYYY-MM-DD */
  date: string;
  documentNumber: string | null;
  notes: string;
  lines: PurchaseLineInput[];
}

export interface Purchase extends PurchaseInput {
  id: string;
  status: PurchaseStatus;
  receivedAt: string | null;
  voidedAt: string | null;
  voidReason: string | null;
  idempotencyKey: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AmountsView {
  gross: string;
  discount: string;
  net: string;
  vat: string;
  total: string;
}

export interface PurchaseLineView extends PurchaseLineInput, AmountsView {
  ingredientName: string;
}

export interface PurchaseView extends Omit<Purchase, 'lines' | 'idempotencyKey'> {
  supplierName: string;
  lines: PurchaseLineView[];
  totals: AmountsView;
}

export interface RecipeSnapshotView {
  costPerServing: string;
  foodCostPct: string | null;
  grossMarginPerServing: string | null;
  grossMarginPct: string | null;
  recommendedGrossPrice: string;
}

export interface RecipeImpactView {
  id: string;
  name: string;
  servings: number;
  /** Ingredientes de esta compra que encarecen o abaratan la receta. */
  causedBy: string[];
  before: RecipeSnapshotView;
  after: RecipeSnapshotView;
  /** Variación del coste por ración (después − antes). Positivo = más caro. */
  costDeltaPerServing: string;
  /** El precio de venta guardado NO se modifica; esto es solo informativo. */
  sellingPriceGross: string | null;
}

export interface CostChangeView {
  ingredientId: string;
  name: string;
  consumptionUnit: UnitCode;
  previousCostPerUnit: string;
  newCostPerUnit: string;
  changePct: string | null;
  previousPurchasePrice: string;
  newPurchasePrice: string;
}

export interface ReceiveResult {
  purchase: PurchaseView;
  /** True si la compra ya estaba recibida: no se aplicó nada más. */
  alreadyReceived: boolean;
  movementCount: number;
  costChanges: CostChangeView[];
  recipeImpacts: RecipeImpactView[];
  /** Ingredientes cuyo coste NO se actualizó y por qué (compra más antigua que otra ya recibida, precio 0…). */
  costNotUpdated: { ingredientId: string; name: string; reason: string }[];
}

export interface VoidResult {
  purchase: PurchaseView;
  movementCount: number;
  /** Costes de ingrediente restaurados al valor previo a la compra (nuevo registro en el histórico). */
  costsRestored: { ingredientId: string; name: string }[];
  /** Costes que no se restauraron porque hubo cambios posteriores. */
  costsKept: { ingredientId: string; name: string; reason: string }[];
}

export interface PurchaseListView {
  purchases: PurchaseView[];
  totals: {
    count: number;
    /** Solo compras recibidas, sin IVA y con IVA. */
    receivedNet: string;
    receivedTotal: string;
    pendingTotal: string;
    pendingCount: number;
  };
}

export interface SupplierView extends Supplier {
  ingredientCount: number;
  purchaseCount: number;
}

export interface SupplierDetailView {
  supplier: Supplier;
  ingredients: { id: string; name: string }[];
  purchases: { id: string; date: string; documentNumber: string | null; status: PurchaseStatus; net: string; total: string }[];
  /** Líneas de compras RECIBIDAS, de más reciente a más antigua. */
  priceHistory: {
    purchaseId: string;
    date: string;
    documentNumber: string | null;
    ingredientId: string;
    ingredientName: string;
    quantity: string;
    unit: UnitCode;
    unitPrice: string;
    discountPct: string;
    comparableUnit: UnitCode;
    /** Precio efectivo (sin IVA, tras descuento) por unidad comparable (kg, l o ud). */
    pricePerComparable: string;
  }[];
  totals: { receivedNet: string; receivedTotal: string; receivedCount: number };
}

export interface CompareRowView {
  supplierId: string;
  supplierName: string;
  supplierActive: boolean;
  /** Precio total de la última compra, sin IVA y antes de descuento. */
  price: string;
  quantity: string;
  unit: UnitCode;
  discountPct: string;
  costPerComparable: string;
  cheapest: boolean;
  differencePct: string | null;
  lastPurchaseDate: string;
  documentNumber: string | null;
}

export interface CompareView {
  ingredient: { id: string; name: string };
  comparableUnit: UnitCode;
  rows: CompareRowView[];
  /** Motivo por el que no hay comparación (menos de dos proveedores, datos no válidos…). */
  error: string | null;
}

export interface RecipeLine {
  ingredientId: string;
  quantity: string;
  unit: UnitCode;
}

export interface RecipeInput {
  name: string;
  description: string;
  category: string;
  /** Entero ≥ 1 */
  servings: number;
  /** Uno de VAT_RATES */
  vatRatePct: string;
  /** PVP con IVA, o null si todavía no tiene precio. */
  sellingPriceGross: string | null;
  /** Food Cost objetivo en % (1–100). */
  targetFoodCostPct: string;
  lines: RecipeLine[];
}

export interface Recipe extends RecipeInput {
  id: string;
  isDemo: boolean;
  createdAt: string;
  updatedAt: string;
}

// ───── Vistas calculadas que devuelve la API ─────

export interface IngredientView extends Ingredient {
  /** Cantidad útil real en unidad de consumo (tras merma). */
  usableQuantity: string;
  /** Coste por unidad de consumo (sin IVA). */
  costPerUnit: string;
  /** Variación (%) del último cambio de precio respecto al anterior. Null si no hay dos registros. */
  lastChangePct: string | null;
}

export interface PriceHistoryPoint {
  id: string;
  recordedAt: string;
  purchasePrice: string;
  purchaseQuantity: string;
  purchaseUnit: UnitCode;
  /** Coste por unidad de consumo ACTUAL del ingrediente, con las condiciones de ese momento. */
  costPerUnit: string;
  /** Variación del coste respecto al punto anterior (%). Null en el primer registro. */
  changePct: string | null;
  source: PriceSource;
  purchaseId: string | null;
}

export interface PriceAlert {
  ingredientId: string;
  name: string;
  changePct: string;
  recordedAt: string;
  previousCostPerUnit: string;
  costPerUnit: string;
  consumptionUnit: UnitCode;
  /** Recetas afectadas y cuánto sube su coste por ración por este cambio. */
  recipes: { id: string; name: string; costIncreasePerServing: string }[];
}

export interface PriceMetricsView {
  grossPrice: string;
  netPrice: string;
  vatAmount: string;
  foodCostPct: string | null;
  grossMarginPerServing: string;
  grossMarginPct: string | null;
}

export interface RecipeLineView extends RecipeLine {
  ingredientName: string;
  cost: string;
}

export interface RecipeView extends Omit<Recipe, 'lines'> {
  lines: RecipeLineView[];
  totalCost: string;
  costPerServing: string;
  recommendedNetPrice: string;
  recommendedGrossPrice: string;
  current: PriceMetricsView | null;
  aboveTarget: boolean | null;
}

export interface InventoryDashboard {
  summary: InventorySummary;
  /** Ingredientes sin existencias o con stock bajo, los agotados primero. */
  attention: { ingredientId: string; name: string; status: StockStatusCode; stock: string; minStock: string; unit: UnitCode; locationId: string | null; locationName: string | null }[];
}

export interface PurchasingDashboard {
  /** Mes natural actual (YYYY-MM) en la zona horaria del negocio. */
  month: string;
  /** Solo compras RECIBIDAS con fecha del mes actual. Sin IVA y con IVA. */
  monthNet: string;
  monthTotal: string;
  monthCount: number;
  bySupplier: { supplierId: string; name: string; net: string; total: string; count: number }[];
  pendingCount: number;
  latest: { id: string; date: string; supplierName: string; documentNumber: string | null; status: PurchaseStatus; total: string }[];
}

export type DashboardView = KitchenDashboardView & { inventory: InventoryDashboard; purchasing: PurchasingDashboard };

export interface KitchenDashboardView {
  recipeCount: number;
  ingredientCount: number;
  withPriceCount: number;
  withoutPriceCount: number;
  avgCostPerServing: string | null;
  avgFoodCostPct: string | null;
  avgGrossMarginPerServing: string | null;
  avgGrossMarginPct: string | null;
  aboveTarget: { id: string; name: string; foodCostPct: string; targetFoodCostPct: string }[];
  dishes: {
    id: string;
    name: string;
    costPerServing: string;
    foodCostPct: string | null;
    targetFoodCostPct: string;
  }[];
  hasDemoData: boolean;
  /** Subidas de coste recientes de ingredientes (ver PRICE_ALERT_* en el servicio). */
  priceAlerts: PriceAlert[];
}

export type FieldErrors = Record<string, string>;

// ───── Finanzas ─────

export interface FinanceEntryInput {
  /** Local del apunte (multilocal); si falta, el principal. */
  locationId?: string | null;
  kind: 'income' | 'expense';
  /** YYYY-MM-DD */
  date: string;
  category: string;
  description: string;
  /** Importe SIN IVA (base imponible), mayor que 0. */
  net: string;
  /** Uno de VAT_RATES. */
  vatPct: string;
  paymentMethod: 'cash' | 'card' | 'transfer' | 'other' | null;
  notes: string;
}

export interface FinanceEntry extends FinanceEntryInput {
  id: string;
  createdAt: string;
  updatedAt: string;
}

export interface FinanceEntryView extends FinanceEntry {
  vat: string;
  total: string;
}
