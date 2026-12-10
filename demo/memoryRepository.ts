import type {
  FinanceEntry, Ingredient, InventoryMovement, PriceHistoryEntry, Purchase, Recipe, Supplier,
} from '../src/shared/types.ts';
import type { AuditEntry, SessionRecord, UserRecord } from '../src/shared/accounts.ts';
import type { Repository } from '../src/data/repository.ts';
import type { AccountsStore } from '../src/data/accountsStore.ts';

/**
 * Repositorio en memoria para la demo en el navegador (sin SQLite). Hace cumplir las mismas
 * restricciones que el esquema real (únicos, claves ajenas RESTRICT/CASCADE) y la transacción
 * deshace todo si algo falla. Los datos viven solo en la pestaña: al recargar se reinician.
 */
const clone = <T>(v: T): T => structuredClone(v);
const nocase = (a: string, b: string): number => a.toLowerCase().localeCompare(b.toLowerCase(), 'es');

interface State {
  ingredients: Ingredient[];
  recipes: Recipe[];
  history: PriceHistoryEntry[];
  suppliers: Supplier[];
  movements: InventoryMovement[];
  purchases: Purchase[];
  finance: FinanceEntry[];
  users: UserRecord[];
  sessions: SessionRecord[];
  settings: Record<string, string>;
  audit: AuditEntry[];
  auditSeq: number;
}

const empty = (): State => ({
  ingredients: [], recipes: [], history: [], suppliers: [], movements: [], purchases: [], finance: [],
  users: [], sessions: [], settings: {}, audit: [], auditSeq: 0,
});

export class MemoryRepository implements Repository, AccountsStore {
  private s: State = empty();
  private depth = 0;

  // ───── Transacciones ─────
  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    if (this.depth > 0) return fn();
    const snapshot = clone(this.s);
    this.depth++;
    try {
      return await fn();
    } catch (err) {
      this.s = snapshot;
      throw err;
    } finally {
      this.depth--;
    }
  }

  // ───── Ingredientes ─────
  async listIngredients() { return clone([...this.s.ingredients].sort((a, b) => nocase(a.name, b.name))); }
  async getIngredient(id: string) { const i = this.s.ingredients.find((x) => x.id === id); return i ? clone(i) : null; }
  private requireIngredient(id: string): void { if (!this.s.ingredients.some((x) => x.id === id)) throw new Error('FOREIGN KEY constraint failed'); }
  async createIngredient(i: Ingredient) {
    if (i.supplierId && !this.s.suppliers.some((x) => x.id === i.supplierId)) throw new Error('FOREIGN KEY constraint failed');
    this.s.ingredients.push(clone(i));
  }
  async updateIngredient(i: Ingredient) {
    const idx = this.s.ingredients.findIndex((x) => x.id === i.id);
    if (idx < 0) return false;
    const stock = this.s.ingredients[idx]!.stockBase; // el stock solo lo cambia el libro de movimientos
    this.s.ingredients[idx] = { ...clone(i), stockBase: stock };
    return true;
  }
  async deleteIngredient(id: string) {
    if (this.s.recipes.some((r) => r.lines.some((l) => l.ingredientId === id))
      || this.s.purchases.some((p) => p.lines.some((l) => l.ingredientId === id))
      || this.s.movements.some((m) => m.ingredientId === id)) throw new Error('FOREIGN KEY constraint failed');
    const n = this.s.ingredients.length;
    this.s.ingredients = this.s.ingredients.filter((x) => x.id !== id);
    this.s.history = this.s.history.filter((h) => h.ingredientId !== id);
    return this.s.ingredients.length < n;
  }

  // ───── Histórico ─────
  async listPriceHistory(ingredientId: string) { return clone(this.s.history.filter((h) => h.ingredientId === ingredientId).sort((a, b) => a.recordedAt.localeCompare(b.recordedAt))); }
  async listAllPriceHistory() {
    return clone([...this.s.history].sort((a, b) => a.ingredientId.localeCompare(b.ingredientId) || a.recordedAt.localeCompare(b.recordedAt)));
  }
  async addPriceHistory(e: PriceHistoryEntry) { this.requireIngredient(e.ingredientId); this.s.history.push(clone(e)); }

  // ───── Recetas ─────
  async listRecipes() { return clone([...this.s.recipes].sort((a, b) => nocase(a.name, b.name))); }
  async getRecipe(id: string) { const r = this.s.recipes.find((x) => x.id === id); return r ? clone(r) : null; }
  async recipesUsingIngredient(id: string) { return clone(this.s.recipes.filter((r) => r.lines.some((l) => l.ingredientId === id)).sort((a, b) => nocase(a.name, b.name))); }
  async createRecipe(r: Recipe) { for (const l of r.lines) this.requireIngredient(l.ingredientId); this.s.recipes.push(clone(r)); }
  async updateRecipe(r: Recipe) {
    const idx = this.s.recipes.findIndex((x) => x.id === r.id);
    if (idx < 0) return false;
    for (const l of r.lines) this.requireIngredient(l.ingredientId);
    this.s.recipes[idx] = clone(r);
    return true;
  }
  async deleteRecipe(id: string) { const n = this.s.recipes.length; this.s.recipes = this.s.recipes.filter((x) => x.id !== id); return this.s.recipes.length < n; }

  // ───── Existencias ─────
  async setIngredientStock(id: string, stockBase: string, updatedAt: string) {
    const i = this.s.ingredients.find((x) => x.id === id);
    if (!i) return false;
    i.stockBase = stockBase;
    i.updatedAt = updatedAt;
    return true;
  }
  async ingredientDependencies(id: string) {
    return {
      purchaseLines: this.s.purchases.reduce((n, p) => n + p.lines.filter((l) => l.ingredientId === id).length, 0),
      movements: this.s.movements.filter((m) => m.ingredientId === id).length,
    };
  }

  // ───── Proveedores ─────
  async listSuppliers() { return clone([...this.s.suppliers].sort((a, b) => nocase(a.name, b.name))); }
  async getSupplier(id: string) { const s = this.s.suppliers.find((x) => x.id === id); return s ? clone(s) : null; }
  async findSupplierByName(name: string) { const s = this.s.suppliers.find((x) => x.name.toLowerCase() === name.toLowerCase()); return s ? clone(s) : null; }
  async createSupplier(s: Supplier) {
    if (this.s.suppliers.some((x) => x.name.toLowerCase() === s.name.toLowerCase())) throw new Error('UNIQUE constraint failed: suppliers.name');
    this.s.suppliers.push(clone(s));
  }
  async updateSupplier(s: Supplier) {
    const idx = this.s.suppliers.findIndex((x) => x.id === s.id);
    if (idx < 0) return false;
    if (this.s.suppliers.some((x) => x.id !== s.id && x.name.toLowerCase() === s.name.toLowerCase())) throw new Error('UNIQUE constraint failed: suppliers.name');
    this.s.suppliers[idx] = clone(s);
    return true;
  }
  async deleteSupplier(id: string) {
    if (this.s.purchases.some((p) => p.supplierId === id) || this.s.ingredients.some((i) => i.supplierId === id)) throw new Error('FOREIGN KEY constraint failed'); // RESTRICT, igual que SQLite
    const n = this.s.suppliers.length;
    this.s.suppliers = this.s.suppliers.filter((x) => x.id !== id);
    return this.s.suppliers.length < n;
  }
  async supplierDependencies(id: string) {
    return { ingredients: this.s.ingredients.filter((i) => i.supplierId === id).length, purchases: this.s.purchases.filter((p) => p.supplierId === id).length };
  }

  // ───── Movimientos (libro inmutable) ─────
  async addMovement(m: InventoryMovement) {
    this.requireIngredient(m.ingredientId);
    if (m.idempotencyKey && this.s.movements.some((x) => x.idempotencyKey === m.idempotencyKey)) throw new Error('UNIQUE constraint failed: inventory_movements.idempotency_key');
    this.s.movements.push(clone(m));
  }
  async listMovements(f: { ingredientId?: string; purchaseId?: string; limit?: number } = {}) {
    let list = this.s.movements.map((m, i) => ({ m, i })).filter(({ m }) => (!f.ingredientId || m.ingredientId === f.ingredientId) && (!f.purchaseId || m.purchaseId === f.purchaseId));
    list.sort((a, b) => b.m.createdAt.localeCompare(a.m.createdAt) || b.i - a.i);
    if (f.limit) list = list.slice(0, f.limit);
    return clone(list.map((x) => x.m));
  }
  async findMovementByKey(key: string) { const m = this.s.movements.find((x) => x.idempotencyKey === key); return m ? clone(m) : null; }

  // ───── Compras ─────
  private checkPurchase(p: Purchase): void {
    if (this.s.suppliers.every((s) => s.id !== p.supplierId)) throw new Error('FOREIGN KEY constraint failed');
    if (new Set(p.lines.map((l) => l.ingredientId)).size !== p.lines.length) throw new Error('UNIQUE constraint failed: purchase_lines');
    if (p.lines.some((l) => this.s.ingredients.every((i) => i.id !== l.ingredientId))) throw new Error('FOREIGN KEY constraint failed');
    if (p.documentNumber && p.status !== 'voided'
      && this.s.purchases.some((x) => x.id !== p.id && x.status !== 'voided' && x.supplierId === p.supplierId && (x.documentNumber ?? '').toLowerCase() === p.documentNumber!.toLowerCase())) {
      throw new Error('UNIQUE constraint failed: purchases.document_number');
    }
  }
  async listPurchases() {
    const list = this.s.purchases.map((p, i) => ({ p, i }));
    list.sort((a, b) => b.p.date.localeCompare(a.p.date) || b.p.createdAt.localeCompare(a.p.createdAt) || b.i - a.i);
    return clone(list.map((x) => x.p));
  }
  async getPurchase(id: string) { const p = this.s.purchases.find((x) => x.id === id); return p ? clone(p) : null; }
  async findPurchaseByKey(key: string) { const p = this.s.purchases.find((x) => x.idempotencyKey === key); return p ? clone(p) : null; }
  async findPurchaseByDocument(supplierId: string, doc: string, excludeId?: string) {
    const p = this.s.purchases.find((x) => x.supplierId === supplierId && (x.documentNumber ?? '').toLowerCase() === doc.toLowerCase() && x.status !== 'voided' && x.id !== (excludeId ?? ''));
    return p ? clone(p) : null;
  }
  async createPurchase(p: Purchase) {
    if (p.idempotencyKey && this.s.purchases.some((x) => x.idempotencyKey === p.idempotencyKey)) throw new Error('UNIQUE constraint failed: purchases.idempotency_key');
    this.checkPurchase(p);
    this.s.purchases.push(clone(p));
  }
  async updatePurchase(p: Purchase) {
    const idx = this.s.purchases.findIndex((x) => x.id === p.id);
    if (idx < 0) return false;
    this.checkPurchase(p);
    this.s.purchases[idx] = { ...clone(p), idempotencyKey: this.s.purchases[idx]!.idempotencyKey };
    return true;
  }
  async deletePurchase(id: string) {
    if (this.s.movements.some((m) => m.purchaseId === id) || this.s.history.some((h) => h.purchaseId === id)) throw new Error('FOREIGN KEY constraint failed');
    const n = this.s.purchases.length;
    this.s.purchases = this.s.purchases.filter((x) => x.id !== id);
    return this.s.purchases.length < n;
  }

  // ───── Finanzas ─────
  async listFinanceEntries() {
    const list = this.s.finance.map((e, i) => ({ e, i }));
    list.sort((a, b) => b.e.date.localeCompare(a.e.date) || b.e.createdAt.localeCompare(a.e.createdAt) || b.i - a.i);
    return clone(list.map((x) => x.e));
  }
  async getFinanceEntry(id: string) { const e = this.s.finance.find((x) => x.id === id); return e ? clone(e) : null; }
  async createFinanceEntry(e: FinanceEntry) { this.s.finance.push(clone(e)); }
  async updateFinanceEntry(e: FinanceEntry) {
    const idx = this.s.finance.findIndex((x) => x.id === e.id);
    if (idx < 0) return false;
    this.s.finance[idx] = clone(e);
    return true;
  }
  async deleteFinanceEntry(id: string) { const n = this.s.finance.length; this.s.finance = this.s.finance.filter((x) => x.id !== id); return this.s.finance.length < n; }

  // ───── Datos de demostración ─────
  async hasDemoData() { return this.s.recipes.some((r) => r.isDemo) || this.s.ingredients.some((i) => i.isDemo); }
  async deleteDemoData() {
    return this.transaction(async () => {
      const before = this.s.recipes.length;
      this.s.recipes = this.s.recipes.filter((r) => !r.isDemo);
      const used = new Set<string>();
      for (const r of this.s.recipes) for (const l of r.lines) used.add(l.ingredientId);
      for (const p of this.s.purchases) for (const l of p.lines) used.add(l.ingredientId);
      for (const m of this.s.movements) used.add(m.ingredientId);
      const keep = this.s.ingredients.filter((i) => !i.isDemo || used.has(i.id));
      const removed = this.s.ingredients.length - keep.length;
      const gone = new Set(this.s.ingredients.filter((i) => !keep.includes(i)).map((i) => i.id));
      this.s.ingredients = keep;
      this.s.history = this.s.history.filter((h) => !gone.has(h.ingredientId));
      return { recipes: before - this.s.recipes.length, ingredients: removed };
    });
  }

  // ───── Cuentas ─────
  async countUsers() { return this.s.users.length; }
  async listUsers() { return clone([...this.s.users].sort((a, b) => Number(b.active) - Number(a.active) || nocase(a.name, b.name))); }
  async getUser(id: string) { const u = this.s.users.find((x) => x.id === id); return u ? clone(u) : null; }
  async findUserByEmail(email: string) { const u = this.s.users.find((x) => x.email.toLowerCase() === email.toLowerCase()); return u ? clone(u) : null; }
  async createUser(u: UserRecord) {
    if (this.s.users.some((x) => x.email.toLowerCase() === u.email.toLowerCase())) throw new Error('UNIQUE constraint failed: users.email');
    this.s.users.push(clone(u));
  }
  async updateUser(u: UserRecord) { const i = this.s.users.findIndex((x) => x.id === u.id); if (i < 0) return false; this.s.users[i] = clone(u); return true; }
  async countActiveOwners() { return this.s.users.filter((u) => u.role === 'owner' && u.active).length; }
  async createSession(x: SessionRecord) {
    if (!this.s.users.some((u) => u.id === x.userId)) throw new Error('FOREIGN KEY constraint failed');
    this.s.sessions.push(clone(x));
  }
  async getSession(id: string) { const x = this.s.sessions.find((s) => s.id === id); return x ? clone(x) : null; }
  async touchSession(id: string, lastSeenAt: string, expiresAt: string) { const x = this.s.sessions.find((s) => s.id === id); if (x) { x.lastSeenAt = lastSeenAt; x.expiresAt = expiresAt; } }
  async deleteSession(id: string) { this.s.sessions = this.s.sessions.filter((x) => x.id !== id); }
  async deleteUserSessions(userId: string, exceptId?: string) { this.s.sessions = this.s.sessions.filter((x) => x.userId !== userId || x.id === exceptId); }
  async deleteExpiredSessions(nowIso: string) { this.s.sessions = this.s.sessions.filter((x) => x.expiresAt >= nowIso); }
  async getSettings() { return { ...this.s.settings }; }
  async setSettings(values: Record<string, string>) { Object.assign(this.s.settings, values); }
  async addAudit(e: Omit<AuditEntry, 'id'>) { this.s.audit.push({ ...e, id: ++this.s.auditSeq }); }
  async listAudit(f: { limit: number; beforeId?: number; userId?: string; q?: string }) {
    const q = f.q?.toLowerCase();
    return clone(
      this.s.audit
        .filter((e) => (f.beforeId === undefined || e.id < f.beforeId) && (!f.userId || e.userId === f.userId)
          && (!q || `${e.action} ${e.detail} ${e.userName}`.toLowerCase().includes(q)))
        .sort((a, b) => b.id - a.id)
        .slice(0, f.limit),
    );
  }
  async backupTo(): Promise<void> { throw new Error('No disponible en la demo'); }
  schemaVersion(): number { return 3; }
  close(): void { /* nada que cerrar */ }
}
