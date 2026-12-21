import type { FinanceEntry, Ingredient, IngredientLocationStock, InventoryMovement, PriceHistoryEntry, Purchase, Recipe, Supplier } from '../shared/types.ts';

/**
 * Contrato de persistencia. La aplicación solo depende de esta interfaz:
 *  - SqliteRepository (src/data/sqlite.ts): desarrollo local sin dependencias.
 *  - PostgresRepository (src/data/postgres): producción; mismo contrato, esquema versionado en migraciones.
 * Métodos async a propósito, para que cambiar a un servidor de BD no afecte a los llamadores.
 */
export interface Repository {
  listIngredients(): Promise<Ingredient[]>;
  getIngredient(id: string): Promise<Ingredient | null>;
  createIngredient(ingredient: Ingredient): Promise<void>;
  updateIngredient(ingredient: Ingredient): Promise<boolean>;
  deleteIngredient(id: string): Promise<boolean>;

  /** Histórico de un ingrediente, de más antiguo a más reciente. */
  listPriceHistory(ingredientId: string): Promise<PriceHistoryEntry[]>;
  /** Histórico de todos los ingredientes, ordenado por ingrediente y fecha. */
  listAllPriceHistory(): Promise<PriceHistoryEntry[]>;
  addPriceHistory(entry: PriceHistoryEntry): Promise<void>;

  listRecipes(): Promise<Recipe[]>;
  getRecipe(id: string): Promise<Recipe | null>;
  /** Recetas que usan el ingrediente (para impedir borrados que dejarían recetas incompletas). */
  recipesUsingIngredient(ingredientId: string): Promise<Recipe[]>;
  createRecipe(recipe: Recipe): Promise<void>;
  updateRecipe(recipe: Recipe): Promise<boolean>;
  deleteRecipe(id: string): Promise<boolean>;

  /**
   * Ejecuta `fn` de forma atómica: o se aplica todo o nada. Re-entrante (una transacción dentro de otra
   * se une a la exterior) y las transacciones de nivel superior se ejecutan de una en una.
   * `fn` solo debe esperar llamadas al repositorio (no temporizadores ni red).
   */
  transaction<T>(fn: () => Promise<T>): Promise<T>;

  // ───── Existencias por local ─────
  /**
   * Existencias separadas por (ingrediente, local) de la empresa activa.
   * Solo existen filas para locales tocados (movimiento o mínimo); un local
   * sin fila tiene 0 y sin mínimo. Ingredient.stockBase es el total exacto.
   */
  listLocationStock(filter?: { ingredientId?: string; locationId?: string }): Promise<IngredientLocationStock[]>;
  /** Fila de un local (locationId null = principal); null si aún no existe. */
  getLocationStock(ingredientId: string, locationId: string | null): Promise<IngredientLocationStock | null>;
  /**
   * Fija las existencias de un local (unidad base; null = principal),
   * creando la fila si falta y resincronizando el total del ingrediente.
   * False si el ingrediente o el local no existen en la empresa activa.
   */
  setLocationStock(ingredientId: string, locationId: string | null, stockBase: string, updatedAt: string): Promise<boolean>;
  /** Fija el mínimo de un local (null = principal). Mismo contrato que setLocationStock. */
  setLocationMinStock(ingredientId: string, locationId: string | null, minStockBase: string, updatedAt: string): Promise<boolean>;
  /** Compatibilidad: fija las existencias del local principal. */
  setIngredientStock(id: string, stockBase: string, updatedAt: string): Promise<boolean>;
  /** Dependencias que impiden borrar un ingrediente sin perder historia. */
  ingredientDependencies(id: string): Promise<{ purchaseLines: number; movements: number }>;

  // ───── Proveedores ─────
  listSuppliers(): Promise<Supplier[]>;
  getSupplier(id: string): Promise<Supplier | null>;
  findSupplierByName(name: string): Promise<Supplier | null>;
  createSupplier(supplier: Supplier): Promise<void>;
  updateSupplier(supplier: Supplier): Promise<boolean>;
  deleteSupplier(id: string): Promise<boolean>;
  supplierDependencies(id: string): Promise<{ ingredients: number; purchases: number; deposits: number }>;

  // ───── Movimientos de inventario (libro inmutable: solo se añaden) ─────
  addMovement(movement: InventoryMovement): Promise<void>;
  /** Más recientes primero. */
  listMovements(filter?: { ingredientId?: string; purchaseId?: string; locationId?: string; limit?: number }): Promise<InventoryMovement[]>;
  findMovementByKey(key: string): Promise<InventoryMovement | null>;

  // ───── Compras ─────
  listPurchases(): Promise<Purchase[]>;
  getPurchase(id: string): Promise<Purchase | null>;
  findPurchaseByKey(key: string): Promise<Purchase | null>;
  /** Compra no anulada del mismo proveedor con el mismo número de documento. */
  findPurchaseByDocument(supplierId: string, documentNumber: string, excludeId?: string): Promise<Purchase | null>;
  createPurchase(purchase: Purchase): Promise<void>;
  /** Reemplaza cabecera y líneas. */
  updatePurchase(purchase: Purchase): Promise<boolean>;
  deletePurchase(id: string): Promise<boolean>;

  // ───── Finanzas (ingresos y gastos manuales) ─────
  /** Más recientes primero. */
  listFinanceEntries(): Promise<FinanceEntry[]>;
  getFinanceEntry(id: string): Promise<FinanceEntry | null>;
  createFinanceEntry(entry: FinanceEntry): Promise<void>;
  updateFinanceEntry(entry: FinanceEntry): Promise<boolean>;
  deleteFinanceEntry(id: string): Promise<boolean>;

  hasDemoData(): Promise<boolean>;
  /** Borra recetas e ingredientes marcados como demo. Devuelve cuántas filas eliminó. */
  deleteDemoData(): Promise<{ recipes: number; ingredients: number }>;
  close(): void | Promise<void>;
}
