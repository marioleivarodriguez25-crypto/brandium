import type {
  FinanceEntry, Ingredient, IngredientLocationStock, InventoryMovement, PriceHistoryEntry, Purchase, Recipe, Supplier,
} from '../src/shared/types.ts';
import type { AuditEntry, AuthTokenPurpose, AuthTokenRecord, NotificationRecord, RecoveryCodeRecord, SessionRecord, TwoFactorRecord, UserRecord } from '../src/shared/accounts.ts';
import type { Repository } from '../src/data/repository.ts';
import { DEFAULT_TENANT_ID, DEFAULT_TENANT_NAME, type Invitation, type Membership, type MembershipView, type Tenant, type TenantRole } from '../src/shared/tenancy.ts';
import { currentTenantId } from '../src/tenancy/context.ts';
import type { AccountsStore } from '../src/data/accountsStore.ts';
import type {
  BillingCustomerRecord, BillingEventRecord, BillingStore, PaymentRecord, SubscriptionRecord, TrialRecord,
} from '../src/billing/store.ts';
import type {
  CookieConsentRecord, LegalAcceptanceRecord, PrivacyRequestEventRecord, PrivacyRequestRecord,
  PrivacyStore, SecurityIncidentRecord,
} from '../src/privacy/store.ts';
import type { BetaStore, FeedbackRecord } from '../src/beta/store.ts';
import type { SaleHistoryEntry, SaleListFilter, SaleProductMapping, SaleRecord, SalesStore } from '../src/sales/store.ts';
import type {
  ImportColumnMappingRecord, ImportJobItemRecord, ImportJobRecord, InvoiceDraftRecord,
  ProductCatalogRecord, SmartImportStore,
} from '../src/imports/store.ts';
import type { SmartImportKind } from '../src/imports/definitions.ts';
import type { ReportRunRecord, ReportScheduleRecord, ScheduledReportsStore } from '../src/reports/store.ts';
import type { DepositRecord, DepositsStore } from '../src/deposits/store.ts';
import type { LocationRecord, LocationsStore } from '../src/locations/store.ts';
import type {
  SupplierDirectoryAdminStore, SupplierDirectoryEntryRecord,
  SupplierDirectoryStore, SupplierDirectorySuggestionRecord,
} from '../src/supplier-directory/store.ts';
import type { SupplierSuggestionStatus } from '../src/shared/supplierDirectory.ts';
import { Decimal } from '../src/shared/engine/decimal.ts';

/**
 * Repositorio en memoria para la demo en el navegador (sin SQLite). Hace cumplir las mismas
 * restricciones que el esquema real (únicos, claves ajenas RESTRICT/CASCADE) y la transacción
 * deshace todo si algo falla. Los datos viven solo en la pestaña: al recargar se reinician.
 */
const clone = <T>(v: T): T => structuredClone(v);
const nocase = (a: string, b: string): number => a.toLowerCase().localeCompare(b.toLowerCase(), 'es');

/** Datos de UNA empresa: cada tenant tiene su propio estado, sin mezcla posible. */
interface State {
  ingredients: Ingredient[];
  recipes: Recipe[];
  history: PriceHistoryEntry[];
  suppliers: Supplier[];
  movements: InventoryMovement[];
  purchases: Purchase[];
  finance: FinanceEntry[];
  settings: Record<string, string>;
  audit: AuditEntry[];
  auditSeq: number;
  notifications: NotificationRecord[];
  legalAcceptances: LegalAcceptanceRecord[];
  privacyRequests: PrivacyRequestRecord[];
  privacyRequestEvents: PrivacyRequestEventRecord[];
  cookieConsents: CookieConsentRecord[];
  securityIncidents: SecurityIncidentRecord[];
  betaFeedback: FeedbackRecord[];
  salesRecords: SaleRecord[];
  salesMappings: SaleProductMapping[];
  salesHistory: SaleHistoryEntry[];
  importJobs: ImportJobRecord[];
  importJobItems: ImportJobItemRecord[];
  productCatalog: ProductCatalogRecord[];
  importColumnMappings: ImportColumnMappingRecord[];
  invoiceDrafts: InvoiceDraftRecord[];
  reportSchedules: ReportScheduleRecord[];
  reportRuns: ReportRunRecord[];
  deposits: DepositRecord[];
  directorySuggestions: SupplierDirectorySuggestionRecord[];
  locations: LocationRecord[];
  locationStock: IngredientLocationStock[];
}

/** Identidad global: usuarios, sesiones, empresas, membresías e invitaciones. */
interface Global {
  users: UserRecord[];
  sessions: SessionRecord[];
  authTokens: AuthTokenRecord[];
  authEvents: Array<{ key: string; at: string }>;
  twoFactor: TwoFactorRecord[];
  recoveryCodes: RecoveryCodeRecord[];
  tenants: Tenant[];
  memberships: Membership[];
  invitations: Invitation[];
  directoryEntries: SupplierDirectoryEntryRecord[];
  billingCustomers: BillingCustomerRecord[];
  subscriptions: SubscriptionRecord[];
  paymentRecords: PaymentRecord[];
  billingEvents: BillingEventRecord[];
  billingTrials: TrialRecord[];
}

const empty = (): State => ({
  ingredients: [], recipes: [], history: [], suppliers: [], movements: [], purchases: [], finance: [],
  settings: {}, audit: [], auditSeq: 0, notifications: [],
  legalAcceptances: [], privacyRequests: [], privacyRequestEvents: [], cookieConsents: [], securityIncidents: [], betaFeedback: [], salesRecords: [], salesMappings: [], salesHistory: [], importJobs: [], importJobItems: [], productCatalog: [], importColumnMappings: [], invoiceDrafts: [], reportSchedules: [], reportRuns: [], deposits: [], directorySuggestions: [], locations: [], locationStock: [],
});


/**
 * Fichas FICTICIAS del directorio para la demo (isExample: true, contactos
 * .example y teléfonos 600 000 0xx). Solo existen en memoria, en la
 * pestaña: en producción el directorio nace vacío y PostgreSQL/SQLite
 * rechazan is_example. Una queda pending a propósito: no debe listarse.
 */
function demoDirectoryEntries(): SupplierDirectoryEntryRecord[] {
  const stamp = new Date().toISOString();
  const day = (offset: number): string => {
    const d = new Date();
    d.setDate(d.getDate() + offset);
    return d.toISOString().slice(0, 10);
  };
  const base = {
    description: '', contactName: null, phone: null, email: null, website: null,
    taxId: null, minOrderAmount: null, minOrderNote: null, deliveryDays: [],
    deliveryWindow: null, status: 'verified' as const,
    consentAt: stamp, consentNote: 'Ejemplo ficticio de la demo; no es un proveedor real ni dio permiso alguno.',
    verifiedAt: stamp, verifiedBy: null, featuredFrom: null, featuredUntil: null,
    isExample: true, createdAt: stamp, updatedAt: stamp,
  };
  return [
    { ...base, id: '00000000-0000-4000-8000-000000000101', slug: 'carnicas-guadalquivir-ejemplo',
      name: 'Cárnicas Guadalquivir (ejemplo)',
      description: 'Ejemplo ficticio: carne fresca y congelada para hostelería.',
      contactName: 'Equipo de ejemplo', phone: '600 000 101',
      email: 'pedidos@carnicas-guadalquivir.example',
      minOrderAmount: '120', deliveryDays: ['mon', 'wed', 'fri'],
      deliveryWindow: '06:00–10:00', categories: ['carne', 'congelados'],
      provinces: ['14', '23'], featuredFrom: day(-7), featuredUntil: day(30) },
    { ...base, id: '00000000-0000-4000-8000-000000000102', slug: 'huerta-del-valle-ejemplo',
      name: 'Huerta del Valle (ejemplo)',
      description: 'Ejemplo ficticio: fruta y verdura de temporada.',
      phone: '600 000 102', email: 'pedidos@huerta-del-valle.example',
      minOrderNote: 'Sin mínimo', deliveryDays: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat'],
      deliveryWindow: '05:30–09:00', categories: ['fruta_verdura'], provinces: ['14', '41'] },
    { ...base, id: '00000000-0000-4000-8000-000000000103', slug: 'bebidas-del-centro-ejemplo',
      name: 'Bebidas del Centro (ejemplo)',
      description: 'Ejemplo ficticio: bebidas, refrescos y cerveza de barril.',
      phone: '600 000 103', email: 'pedidos@bebidas-del-centro.example',
      minOrderAmount: '90', deliveryDays: ['tue', 'thu'],
      deliveryWindow: '08:00–13:00', categories: ['bebidas'], provinces: ['28', '19'] },
    { ...base, id: '00000000-0000-4000-8000-000000000104', slug: 'carnes-de-la-sierra-ejemplo',
      name: 'Carnes de la Sierra (ejemplo)',
      description: 'Ejemplo ficticio: carne de vacuno y cerdo ibérico.',
      phone: '600 000 104', email: 'pedidos@carnes-de-la-sierra.example',
      minOrderNote: '1 caja', deliveryDays: ['mon', 'thu'],
      deliveryWindow: '07:00–11:00', categories: ['carne'], provinces: ['28', '40'] },
    { ...base, id: '00000000-0000-4000-8000-000000000105', slug: 'lonja-atlantica-ejemplo',
      name: 'Lonja Atlántica (ejemplo)',
      description: 'Ejemplo ficticio: pescado y marisco fresco de lonja.',
      phone: '600 000 105', email: 'pedidos@lonja-atlantica.example',
      minOrderAmount: '150', deliveryDays: ['tue', 'fri'],
      deliveryWindow: '04:00–08:00', categories: ['pescado'], provinces: ['11', '21'] },
    { ...base, id: '00000000-0000-4000-8000-000000000106', slug: 'limpieza-profesional-sur-ejemplo',
      name: 'Limpieza Profesional Sur (ejemplo)',
      description: 'Ejemplo ficticio: productos y material de limpieza profesional.',
      phone: '600 000 106', email: 'pedidos@limpieza-sur.example',
      minOrderNote: 'Sin mínimo', deliveryDays: ['wed'],
      deliveryWindow: '09:00–14:00', categories: ['limpieza'], provinces: ['41', '14'] },
    { ...base, id: '00000000-0000-4000-8000-000000000107', slug: 'congelados-del-norte-ejemplo',
      name: 'Congelados del Norte (ejemplo)',
      description: 'Ejemplo ficticio: congelados y precocinados.',
      phone: '600 000 107', email: 'pedidos@congelados-norte.example',
      minOrderAmount: '200', deliveryDays: ['mon', 'fri'],
      deliveryWindow: '06:00–12:00', categories: ['congelados'], provinces: ['48', '20'] },
    { ...base, id: '00000000-0000-4000-8000-000000000108', slug: 'pendiente-ejemplo',
      name: 'Proveedor Pendiente (ejemplo)',
      description: 'Ejemplo ficticio en pending: no debe aparecer en Descubrir.',
      status: 'pending' as const, consentAt: null, consentNote: null, verifiedAt: null,
      categories: ['carne'], provinces: ['14', '28'] },
  ] as SupplierDirectoryEntryRecord[];
}

const emptyGlobal = (): Global => ({
  users: [], sessions: [], authTokens: [], authEvents: [], twoFactor: [], recoveryCodes: [],
  tenants: [{
    id: DEFAULT_TENANT_ID, name: DEFAULT_TENANT_NAME, legalName: null, status: 'active', config: {},
    createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(),
  }],
  memberships: [], invitations: [],
  directoryEntries: demoDirectoryEntries(),
  billingCustomers: [], subscriptions: [], paymentRecords: [], billingEvents: [], billingTrials: [],
});

export class MemoryRepository implements Repository, AccountsStore, BillingStore, PrivacyStore, BetaStore, SalesStore, SmartImportStore, ScheduledReportsStore, DepositsStore, LocationsStore, SupplierDirectoryStore, SupplierDirectoryAdminStore {
  private tenants = new Map<string, State>();
  private g: Global = emptyGlobal();
  private depth = 0;

  /** Estado de la empresa activa del contexto. */
  private get s(): State {
    const id = currentTenantId();
    let state = this.tenants.get(id);
    if (!state) { state = empty(); this.tenants.set(id, state); }
    return state;
  }

  /** Local principal de la empresa activa; lo crea si aún no existe (demo). */
  private primaryLocation(): LocationRecord {
    let loc = this.s.locations.find((l) => l.isPrimary);
    if (!loc) {
      const tenant = this.g.tenants.find((t) => t.id === currentTenantId());
      const stamp = new Date().toISOString();
      loc = {
        id: globalThis.crypto.randomUUID(), tenantId: currentTenantId(),
        name: tenant?.name || 'Local principal', address: null, provinceCode: null,
        isPrimary: true, active: true, createdAt: stamp, updatedAt: stamp,
      };
      this.s.locations.push(loc);
    }
    return loc;
  }
  private locOrPrimary(id: string | null | undefined): string {
    if (id) {
      if (!this.s.locations.some((l) => l.id === id)) throw new Error('FOREIGN KEY constraint failed: location');
      return id;
    }
    return this.primaryLocation().id;
  }

  // ───── Locales (multilocal) ─────
  async createLocation(r: LocationRecord) {
    if (r.isPrimary && this.s.locations.some((l) => l.isPrimary)) throw new Error('UNIQUE constraint failed: locations primary');
    this.s.locations.push({ ...clone(r), provinceCode: r.provinceCode ?? null, tenantId: currentTenantId() });
  }
  async listLocations() {
    this.primaryLocation();
    return clone([...this.s.locations].sort((a, b) =>
      Number(b.isPrimary) - Number(a.isPrimary) || Number(b.active) - Number(a.active) || nocase(a.name, b.name)));
  }
  async getLocation(id: string) {
    const x = this.s.locations.find((l) => l.id === id);
    return x ? clone(x) : null;
  }
  async updateLocation(r: LocationRecord): Promise<boolean> {
    const i = this.s.locations.findIndex((x) => x.id === r.id);
    if (i < 0) return false;
    if (r.isPrimary && this.s.locations.some((l) => l.id !== r.id && l.isPrimary)) {
      throw new Error('UNIQUE constraint failed: locations primary');
    }
    this.s.locations[i] = { ...clone(r), provinceCode: r.provinceCode ?? null, tenantId: currentTenantId() };
    return true;
  }

  // ───── Transacciones ─────
  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    if (this.depth > 0) return fn();
    const snapshot = clone({ tenants: [...this.tenants.entries()], g: this.g });
    this.depth++;
    try {
      return await fn();
    } catch (err) {
      this.tenants = new Map(snapshot.tenants);
      this.g = snapshot.g;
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
    // Stock por local: las existencias/mínimo de partida viven en el principal.
    this.s.locationStock.push({
      ingredientId: i.id, locationId: this.primaryLocation().id,
      stockBase: i.stockBase, minStockBase: i.minStockBase, updatedAt: i.updatedAt,
    });
  }
  async updateIngredient(i: Ingredient) {
    const idx = this.s.ingredients.findIndex((x) => x.id === i.id);
    if (idx < 0) return false;
    const prev = this.s.ingredients[idx]!; // stock y mínimo solo cambian por local (movimientos/mínimo)
    this.s.ingredients[idx] = { ...clone(i), stockBase: prev.stockBase, minStockBase: prev.minStockBase };
    return true;
  }
  async deleteIngredient(id: string) {
    if (this.s.recipes.some((r) => r.lines.some((l) => l.ingredientId === id))
      || this.s.purchases.some((p) => p.lines.some((l) => l.ingredientId === id))
      || this.s.movements.some((m) => m.ingredientId === id)) throw new Error('FOREIGN KEY constraint failed');
    const n = this.s.ingredients.length;
    this.s.ingredients = this.s.ingredients.filter((x) => x.id !== id);
    this.s.locationStock = this.s.locationStock.filter((x) => x.ingredientId !== id);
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
  async deleteRecipe(id: string) {
    const n = this.s.recipes.length;
    this.s.recipes = this.s.recipes.filter((x) => x.id !== id);
    if (this.s.recipes.length === n) return false;
    // Como las FK reales: la venta conserva su snapshot y queda sin vincular;
    // la correspondencia TPV→receta desaparece con la receta.
    for (const sale of this.s.salesRecords) if (sale.recipeId === id) sale.recipeId = null;
    this.s.salesMappings = this.s.salesMappings.filter((m) => m.recipeId !== id);
    for (const product of this.s.productCatalog) if (product.recipeId === id) product.recipeId = null;
    return true;
  }

  // ───── Existencias por local ─────
  private syncIngredientTotals(ingredientId: string, updatedAt: string): void {
    const i = this.s.ingredients.find((x) => x.id === ingredientId);
    if (!i) return;
    const rows = this.s.locationStock.filter((x) => x.ingredientId === ingredientId);
    i.stockBase = Decimal.sum(rows.map((r) => Decimal.parse(r.stockBase))).toString();
    i.minStockBase = Decimal.sum(rows.map((r) => Decimal.parse(r.minStockBase))).toString();
    i.updatedAt = updatedAt;
  }
  async listLocationStock(f: { ingredientId?: string; locationId?: string } = {}) {
    return clone(this.s.locationStock.filter((x) =>
      (!f.ingredientId || x.ingredientId === f.ingredientId)
      && (!f.locationId || x.locationId === f.locationId)));
  }
  async getLocationStock(ingredientId: string, locationId: string | null) {
    const loc = locationId ?? this.primaryLocation().id;
    const x = this.s.locationStock.find((r) => r.ingredientId === ingredientId && r.locationId === loc);
    return x ? clone(x) : null;
  }
  private upsertLocationStock(
    ingredientId: string, locationId: string | null,
    patch: { stockBase?: string; minStockBase?: string }, updatedAt: string,
  ): boolean {
    if (!this.s.ingredients.some((x) => x.id === ingredientId)) return false;
    const loc = locationId ?? this.primaryLocation().id;
    if (!this.s.locations.some((l) => l.id === loc)) return false;
    let row = this.s.locationStock.find((r) => r.ingredientId === ingredientId && r.locationId === loc);
    if (!row) {
      row = { ingredientId, locationId: loc, stockBase: '0', minStockBase: '0', updatedAt };
      this.s.locationStock.push(row);
    }
    if (patch.stockBase !== undefined) row.stockBase = patch.stockBase;
    if (patch.minStockBase !== undefined) row.minStockBase = patch.minStockBase;
    row.updatedAt = updatedAt;
    this.syncIngredientTotals(ingredientId, updatedAt);
    return true;
  }
  async setLocationStock(ingredientId: string, locationId: string | null, stockBase: string, updatedAt: string) {
    return this.upsertLocationStock(ingredientId, locationId, { stockBase }, updatedAt);
  }
  async setLocationMinStock(ingredientId: string, locationId: string | null, minStockBase: string, updatedAt: string) {
    return this.upsertLocationStock(ingredientId, locationId, { minStockBase }, updatedAt);
  }
  async setIngredientStock(id: string, stockBase: string, updatedAt: string) {
    return this.setLocationStock(id, null, stockBase, updatedAt);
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
    if (s.directoryEntryId && this.s.suppliers.some((x) => x.directoryEntryId === s.directoryEntryId)) {
      throw new Error('UNIQUE constraint failed: suppliers.directory_entry_id');
    }
    this.s.suppliers.push({ ...clone(s), directoryEntryId: s.directoryEntryId ?? null });
  }
  async updateSupplier(s: Supplier) {
    const idx = this.s.suppliers.findIndex((x) => x.id === s.id);
    if (idx < 0) return false;
    if (this.s.suppliers.some((x) => x.id !== s.id && x.name.toLowerCase() === s.name.toLowerCase())) throw new Error('UNIQUE constraint failed: suppliers.name');
    if (s.directoryEntryId && this.s.suppliers.some((x) => x.id !== s.id && x.directoryEntryId === s.directoryEntryId)) {
      throw new Error('UNIQUE constraint failed: suppliers.directory_entry_id');
    }
    this.s.suppliers[idx] = { ...clone(s), directoryEntryId: s.directoryEntryId ?? null };
    return true;
  }
  async deleteSupplier(id: string) {
    if (this.s.purchases.some((p) => p.supplierId === id) || this.s.ingredients.some((i) => i.supplierId === id)
      || this.s.deposits.some((d) => d.supplierId === id)) throw new Error('FOREIGN KEY constraint failed'); // RESTRICT, igual que SQLite
    const n = this.s.suppliers.length;
    this.s.suppliers = this.s.suppliers.filter((x) => x.id !== id);
    return this.s.suppliers.length < n;
  }
  async supplierDependencies(id: string) {
    return {
      ingredients: this.s.ingredients.filter((i) => i.supplierId === id).length,
      purchases: this.s.purchases.filter((p) => p.supplierId === id).length,
      deposits: this.s.deposits.filter((d) => d.supplierId === id).length,
    };
  }

  // ───── Movimientos (libro inmutable) ─────
  async addMovement(m: InventoryMovement) {
    this.requireIngredient(m.ingredientId);
    if (m.idempotencyKey && this.s.movements.some((x) => x.idempotencyKey === m.idempotencyKey)) throw new Error('UNIQUE constraint failed: inventory_movements.idempotency_key');
    this.s.movements.push({ ...clone(m), locationId: this.locOrPrimary(m.locationId) });
  }
  async listMovements(f: { ingredientId?: string; purchaseId?: string; locationId?: string; limit?: number } = {}) {
    let list = this.s.movements.map((m, i) => ({ m, i })).filter(({ m }) => (!f.ingredientId || m.ingredientId === f.ingredientId) && (!f.purchaseId || m.purchaseId === f.purchaseId) && (!f.locationId || m.locationId === f.locationId));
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
    this.s.purchases.push({ ...clone(p), locationId: this.locOrPrimary(p.locationId) });
  }
  async updatePurchase(p: Purchase) {
    const idx = this.s.purchases.findIndex((x) => x.id === p.id);
    if (idx < 0) return false;
    this.checkPurchase(p);
    this.s.purchases[idx] = { ...clone(p), locationId: p.locationId ?? this.s.purchases[idx]!.locationId ?? this.primaryLocation().id, idempotencyKey: this.s.purchases[idx]!.idempotencyKey };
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
  async createFinanceEntry(e: FinanceEntry) { this.s.finance.push({ ...clone(e), locationId: this.locOrPrimary(e.locationId) }); }
  async updateFinanceEntry(e: FinanceEntry) {
    const idx = this.s.finance.findIndex((x) => x.id === e.id);
    if (idx < 0) return false;
    this.s.finance[idx] = { ...clone(e), locationId: e.locationId ?? this.s.finance[idx]!.locationId ?? this.primaryLocation().id };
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
      this.s.locationStock = this.s.locationStock.filter((x) => !gone.has(x.ingredientId));
      return { recipes: before - this.s.recipes.length, ingredients: removed };
    });
  }

  // ───── Cuentas ─────
  async countUsers() { return this.g.users.length; }
  async listUsers() {
    const memberIds = new Set(this.g.memberships.filter((m) => m.tenantId === currentTenantId()).map((m) => m.userId));
    return clone(this.g.users.filter((u) => memberIds.has(u.id)).sort((a, b) => Number(b.active) - Number(a.active) || nocase(a.name, b.name)));
  }
  async getUser(id: string) { const u = this.g.users.find((x) => x.id === id); return u ? clone(u) : null; }
  async findUserByEmail(email: string) { const u = this.g.users.find((x) => x.email.toLowerCase() === email.toLowerCase()); return u ? clone(u) : null; }
  async createUser(u: UserRecord, opts?: { skipMembership?: boolean }) {
    if (this.g.users.some((x) => x.email.toLowerCase() === u.email.toLowerCase())) throw new Error('UNIQUE constraint failed: users.email');
    this.g.users.push(clone(u));
    if (opts?.skipMembership) return;
    // El alta se hace dentro de una empresa: el usuario queda como miembro de la empresa activa.
    await this.upsertMembership({
      tenantId: currentTenantId(), userId: u.id,
      role: u.role === 'owner' ? 'owner' : u.role === 'manager' ? 'manager' : 'employee',
      createdAt: u.createdAt, updatedAt: u.updatedAt,
    });
  }
  async updateUser(u: UserRecord) { const i = this.g.users.findIndex((x) => x.id === u.id); if (i < 0) return false; this.g.users[i] = clone(u); return true; }
  async countActiveOwners() { return this.countTenantOwners(currentTenantId()); }
  async createSession(x: SessionRecord) {
    if (!this.g.users.some((u) => u.id === x.userId)) throw new Error('FOREIGN KEY constraint failed');
    this.g.sessions.push(clone(x));
  }
  async getSession(id: string) { const x = this.g.sessions.find((s) => s.id === id); return x ? clone(x) : null; }
  async setSessionTenant(sessionId: string, tenantId: string | null) { const x = this.g.sessions.find((s) => s.id === sessionId); if (x) x.activeTenantId = tenantId; }
  async touchSession(id: string, lastSeenAt: string, expiresAt: string) { const x = this.g.sessions.find((s) => s.id === id); if (x) { x.lastSeenAt = lastSeenAt; x.expiresAt = expiresAt; } }
  async deleteSession(id: string) { this.g.sessions = this.g.sessions.filter((x) => x.id !== id); }
  async deleteUserSessions(userId: string, exceptId?: string) { this.g.sessions = this.g.sessions.filter((x) => x.userId !== userId || x.id === exceptId); }
  async deleteExpiredSessions(nowIso: string) { this.g.sessions = this.g.sessions.filter((x) => x.expiresAt >= nowIso); }
  async listUserSessions(userId: string) {
    return clone(this.g.sessions.filter((x) => x.userId === userId).sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
  }
  async createAuthToken(t: AuthTokenRecord) {
    if (!this.g.users.some((u) => u.id === t.userId)) throw new Error('FOREIGN KEY constraint failed');
    if (this.g.authTokens.some((x) => x.tokenHash === t.tokenHash)) throw new Error('UNIQUE constraint failed: auth_tokens.token_hash');
    this.g.authTokens.push(clone(t));
  }
  async getAuthTokenByHash(tokenHash: string) { const t = this.g.authTokens.find((x) => x.tokenHash === tokenHash); return t ? clone(t) : null; }
  async consumeAuthToken(id: string, usedAt: string) {
    const t = this.g.authTokens.find((x) => x.id === id && !x.usedAt);
    if (!t) return false;
    t.usedAt = usedAt;
    return true;
  }
  async invalidateAuthTokens(userId: string, purpose: AuthTokenPurpose, usedAt: string, exceptId?: string) {
    for (const t of this.g.authTokens) {
      if (t.userId === userId && t.purpose === purpose && !t.usedAt && t.id !== exceptId) t.usedAt = usedAt;
    }
  }
  async recordAuthEvent(keyHash: string, atIso: string) { this.g.authEvents.push({ key: keyHash, at: atIso }); }
  async countAuthEvents(keyHash: string, sinceIso: string) {
    return this.g.authEvents.filter((e) => e.key === keyHash && e.at > sinceIso).length;
  }
  async pruneAuthEvents(beforeIso: string) { this.g.authEvents = this.g.authEvents.filter((e) => e.at > beforeIso); }
  async clearAuthEvents(keyHash: string) { this.g.authEvents = this.g.authEvents.filter((e) => e.key !== keyHash); }
  // 2FA TOTP (demo): el secreto llega cifrado con clave efímera de la pestaña
  // y los códigos de recuperación hasheados, igual que en el servidor real.
  async getTwoFactor(userId: string) { const r = this.g.twoFactor.find((x) => x.userId === userId); return r ? clone(r) : null; }
  async savePendingTwoFactor(record: TwoFactorRecord) {
    if (!this.g.users.some((u) => u.id === record.userId)) throw new Error('FOREIGN KEY constraint failed');
    const i = this.g.twoFactor.findIndex((x) => x.userId === record.userId);
    if (i >= 0) this.g.twoFactor[i] = clone(record); else this.g.twoFactor.push(clone(record));
  }
  async activateTwoFactor(record: TwoFactorRecord, recoveryCodes: RecoveryCodeRecord[]) {
    await this.savePendingTwoFactor(record);
    this.g.recoveryCodes = [...this.g.recoveryCodes.filter((c) => c.userId !== record.userId), ...clone(recoveryCodes)];
  }
  async disableTwoFactor(userId: string) {
    this.g.twoFactor = this.g.twoFactor.filter((x) => x.userId !== userId);
    this.g.recoveryCodes = this.g.recoveryCodes.filter((c) => c.userId !== userId);
  }
  async replaceRecoveryCodes(userId: string, recoveryCodes: RecoveryCodeRecord[]) {
    this.g.recoveryCodes = [...this.g.recoveryCodes.filter((c) => c.userId !== userId), ...clone(recoveryCodes)];
  }
  async consumeRecoveryCode(userId: string, codeHash: string, usedAt: string) {
    const c = this.g.recoveryCodes.find((x) => x.userId === userId && x.codeHash === codeHash && !x.usedAt);
    if (!c) return false;
    c.usedAt = usedAt;
    return true;
  }
  async countUnusedRecoveryCodes(userId: string) {
    return this.g.recoveryCodes.filter((c) => c.userId === userId && !c.usedAt).length;
  }
  async markTotpCounterUsed(userId: string, counter: number, updatedAt: string) {
    const r = this.g.twoFactor.find((x) => x.userId === userId && x.status === 'enabled');
    if (!r || (r.lastUsedCounter !== null && r.lastUsedCounter >= counter)) return false;
    r.lastUsedCounter = counter;
    r.updatedAt = updatedAt;
    return true;
  }
  async createNotification(n: NotificationRecord) {
    if (this.s.notifications.some((x) => x.dedupeKey === n.dedupeKey)) return false;
    this.s.notifications.push({ ...clone(n), tenantId: currentTenantId() });
    return true;
  }
  async listNotifications(limit: number) {
    return clone([...this.s.notifications].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, limit));
  }
  async countUnreadNotifications() { return this.s.notifications.filter((x) => !x.readAt).length; }
  async markNotificationRead(id: string, readAt: string) {
    const n = this.s.notifications.find((x) => x.id === id);
    if (!n) return false;
    n.readAt ??= readAt;
    return true;
  }
  async markAllNotificationsRead(readAt: string) {
    let count = 0;
    for (const n of this.s.notifications) if (!n.readAt) { n.readAt = readAt; count++; }
    return count;
  }
  async listActiveTenantIds() {
    // En la demo el worker no corre (no hay servidor); equivalente en memoria.
    return this.g.tenants.filter((t) => t.status === 'active').map((t) => t.id);
  }
  async getSettings() { return { ...this.s.settings }; }
  async setSettings(values: Record<string, string>) { Object.assign(this.s.settings, values); }
  async addAudit(e: Omit<AuditEntry, 'id'>) { this.s.audit.push({ ...e, tenantId: currentTenantId(), id: ++this.s.auditSeq }); }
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

  // ───── Empresas, membresías e invitaciones (S2) ─────
  async countTenants() { return this.g.tenants.length; }
  async createTenant(tenant: Tenant) {
    if (this.g.tenants.some((x) => x.id === tenant.id)) throw new Error('UNIQUE constraint failed: tenants.id');
    this.g.tenants.push(clone(tenant));
    // Multilocal: toda empresa nace con su local principal.
    const state = this.tenants.get(tenant.id) ?? empty();
    if (!state.locations.some((l) => l.isPrimary)) {
      state.locations.push({
        id: globalThis.crypto.randomUUID(), tenantId: tenant.id,
        name: tenant.name || 'Local principal', address: null, provinceCode: null,
        isPrimary: true, active: true, createdAt: tenant.createdAt, updatedAt: tenant.updatedAt,
      });
    }
    this.tenants.set(tenant.id, state);
  }
  async getTenant(id: string) { const x = this.g.tenants.find((t) => t.id === id); return x ? clone(x) : null; }
  async updateTenant(tenant: Tenant) { const i = this.g.tenants.findIndex((x) => x.id === tenant.id); if (i < 0) return false; this.g.tenants[i] = clone(tenant); return true; }
  private membershipViews(list: Membership[]): MembershipView[] {
    return list.flatMap((m) => {
      const tenant = this.g.tenants.find((t) => t.id === m.tenantId);
      const user = this.g.users.find((u) => u.id === m.userId);
      if (!tenant || !user) return [];
      return [{ tenant: clone(tenant), userId: user.id, email: user.email, name: user.name, role: m.role, active: user.active, createdAt: m.createdAt }];
    }).sort((a, b) => nocase(a.tenant.name, b.tenant.name) || Number(b.active) - Number(a.active) || nocase(a.name, b.name));
  }
  async listMembershipsForUser(userId: string) { return this.membershipViews(this.g.memberships.filter((m) => m.userId === userId)); }
  async listMembers(tenantId: string) { return this.membershipViews(this.g.memberships.filter((m) => m.tenantId === tenantId)); }
  async getMembership(tenantId: string, userId: string) {
    const m = this.g.memberships.find((x) => x.tenantId === tenantId && x.userId === userId);
    return m ? clone(m) : null;
  }
  async upsertMembership(m: Membership) {
    const i = this.g.memberships.findIndex((x) => x.tenantId === m.tenantId && x.userId === m.userId);
    if (i >= 0) this.g.memberships[i] = { ...this.g.memberships[i]!, role: m.role, updatedAt: m.updatedAt };
    else this.g.memberships.push(clone(m));
  }
  async deleteMembership(tenantId: string, userId: string) {
    const n = this.g.memberships.length;
    this.g.memberships = this.g.memberships.filter((x) => !(x.tenantId === tenantId && x.userId === userId));
    return this.g.memberships.length < n;
  }
  async countTenantOwners(tenantId: string) {
    return this.g.memberships.filter((m) => m.tenantId === tenantId && m.role === 'owner'
      && this.g.users.some((u) => u.id === m.userId && u.active)).length;
  }
  async createInvitation(inv: Invitation) {
    if (this.g.invitations.some((x) => x.tokenHash === inv.tokenHash)) throw new Error('UNIQUE constraint failed: invitations.token_hash');
    this.g.invitations.push(clone(inv));
  }
  async getInvitationByTokenHash(tokenHash: string) { const x = this.g.invitations.find((i) => i.tokenHash === tokenHash); return x ? clone(x) : null; }
  async listInvitations(tenantId: string) {
    return clone(this.g.invitations.filter((i) => i.tenantId === tenantId).sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
  }
  async updateInvitation(inv: Invitation) {
    const i = this.g.invitations.findIndex((x) => x.id === inv.id && x.tenantId === inv.tenantId);
    if (i < 0) return false;
    this.g.invitations[i] = clone(inv);
    return true;
  }
  // ───── Facturación (S4): en la demo no hay Stripe; el estado vive en memoria ─────
  async getBillingCustomer() {
    const x = this.g.billingCustomers.find((c) => c.tenantId === currentTenantId());
    return x ? clone(x) : null;
  }
  async upsertBillingCustomer(c: BillingCustomerRecord) {
    const tid = currentTenantId();
    const i = this.g.billingCustomers.findIndex((x) => x.tenantId === tid);
    const record = { ...clone(c), tenantId: tid };
    if (i >= 0) this.g.billingCustomers[i] = record; else this.g.billingCustomers.push(record);
  }
  async findTenantByStripeCustomer(stripeCustomerId: string) {
    return this.g.billingCustomers.find((c) => c.stripeCustomerId === stripeCustomerId)?.tenantId ?? null;
  }
  async getCurrentSubscription() {
    const tid = currentTenantId();
    const list = this.g.subscriptions.filter((s) => s.tenantId === tid)
      .sort((a, b) => Number(['canceled', 'incomplete_expired'].includes(a.status))
        - Number(['canceled', 'incomplete_expired'].includes(b.status))
        || b.createdAt.localeCompare(a.createdAt));
    return list[0] ? clone(list[0]) : null;
  }
  async getSubscriptionByStripeId(stripeSubscriptionId: string) {
    const x = this.g.subscriptions.find(
      (s) => s.stripeSubscriptionId === stripeSubscriptionId && s.tenantId === currentTenantId());
    return x ? clone(x) : null;
  }
  async upsertSubscription(s: SubscriptionRecord) {
    const tid = currentTenantId();
    const i = this.g.subscriptions.findIndex((x) => x.stripeSubscriptionId === s.stripeSubscriptionId);
    if (i >= 0) {
      if (this.g.subscriptions[i]!.tenantId !== tid) return; // nunca pisar otra empresa
      this.g.subscriptions[i] = { ...clone(s), tenantId: tid };
    } else this.g.subscriptions.push({ ...clone(s), tenantId: tid });
  }
  async listPaymentRecords(limit = 24) {
    const tid = currentTenantId();
    return clone(this.g.paymentRecords.filter((p) => p.tenantId === tid)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, limit));
  }
  async upsertPaymentRecord(p: PaymentRecord) {
    const tid = currentTenantId();
    const i = this.g.paymentRecords.findIndex((x) => x.stripeInvoiceId === p.stripeInvoiceId);
    if (i >= 0) {
      if (this.g.paymentRecords[i]!.tenantId !== tid) return;
      this.g.paymentRecords[i] = { ...clone(p), tenantId: tid };
    } else this.g.paymentRecords.push({ ...clone(p), tenantId: tid });
  }
  async recordBillingEvent(e: BillingEventRecord) {
    if (this.g.billingEvents.some((x) => x.stripeEventId === e.stripeEventId)) return false;
    this.g.billingEvents.push(clone(e));
    return true;
  }
  async updateBillingEventOutcome(stripeEventId: string, outcome: BillingEventRecord['outcome'], detail: string, tenantId: string | null) {
    const x = this.g.billingEvents.find((e) => e.stripeEventId === stripeEventId);
    if (x) { x.outcome = outcome; x.detail = detail; if (tenantId) x.tenantId = tenantId; }
  }
  async listBillingEvents(limit = 50) {
    return clone([...this.g.billingEvents]
      .sort((a, b) => b.processedAt.localeCompare(a.processedAt)).slice(0, limit));
  }
  async getTrial() {
    const x = this.g.billingTrials.find((t) => t.tenantId === currentTenantId());
    return x ? clone(x) : null;
  }
  async upsertTrial(t: TrialRecord) {
    const tid = currentTenantId();
    const i = this.g.billingTrials.findIndex((x) => x.tenantId === tid);
    const record = { ...clone(t), tenantId: tid };
    if (i >= 0) this.g.billingTrials[i] = record; else this.g.billingTrials.push(record);
  }
  async trialExistsForEmailHash(emailHash: string, exceptTenantId: string) {
    return this.g.billingTrials.some((t) => t.emailHash === emailHash && t.tenantId !== exceptTenantId);
  }

  // ───── Privacidad (S6) ─────
  async recordLegalAcceptance(r: LegalAcceptanceRecord): Promise<boolean> {
    const exists = this.s.legalAcceptances.some((x) => x.userId === r.userId
      && x.documentId === r.documentId && x.documentVersion === r.documentVersion && x.kind === r.kind);
    if (exists) return false;
    this.s.legalAcceptances.push({ ...clone(r), tenantId: currentTenantId() });
    return true;
  }
  async listLegalAcceptances() {
    return clone([...this.s.legalAcceptances].sort((a, b) => b.acceptedAt.localeCompare(a.acceptedAt)));
  }
  async createPrivacyRequest(r: PrivacyRequestRecord) {
    this.s.privacyRequests.push({ ...clone(r), tenantId: currentTenantId() });
  }
  async getPrivacyRequest(id: string) {
    const x = this.s.privacyRequests.find((r) => r.id === id);
    return x ? clone(x) : null;
  }
  async listPrivacyRequests() {
    return clone([...this.s.privacyRequests].sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
  }
  async updatePrivacyRequest(r: PrivacyRequestRecord): Promise<boolean> {
    const i = this.s.privacyRequests.findIndex((x) => x.id === r.id);
    if (i < 0) return false;
    this.s.privacyRequests[i] = { ...clone(r), tenantId: currentTenantId() };
    return true;
  }
  async addPrivacyRequestEvent(e: PrivacyRequestEventRecord) {
    this.s.privacyRequestEvents.push({ ...clone(e), tenantId: currentTenantId() });
  }
  async listPrivacyRequestEvents(requestId: string) {
    return clone(this.s.privacyRequestEvents.filter((e) => e.requestId === requestId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt)));
  }
  async recordCookieConsent(r: CookieConsentRecord) {
    this.s.cookieConsents.push({ ...clone(r), tenantId: currentTenantId() });
  }
  async latestCookieConsent(userId: string) {
    const rows = this.s.cookieConsents.filter((c) => c.userId === userId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return rows[0] ? clone(rows[0]) : null;
  }
  async createSecurityIncident(r: SecurityIncidentRecord) {
    this.s.securityIncidents.push({ ...clone(r), tenantId: currentTenantId() });
  }
  async getSecurityIncident(id: string) {
    const x = this.s.securityIncidents.find((r) => r.id === id);
    return x ? clone(x) : null;
  }
  async listSecurityIncidents() {
    return clone([...this.s.securityIncidents].sort((a, b) => b.detectedAt.localeCompare(a.detectedAt)));
  }
  async updateSecurityIncident(r: SecurityIncidentRecord): Promise<boolean> {
    const i = this.s.securityIncidents.findIndex((x) => x.id === r.id);
    if (i < 0) return false;
    this.s.securityIncidents[i] = { ...clone(r), tenantId: currentTenantId() };
    return true;
  }
  async listCookieConsents(userId: string) {
    return clone(this.s.cookieConsents.filter((c) => c.userId === userId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
  }


  // ───── Beta privada (S8): estado por empresa, sin mezcla entre tenants ─────
  async createFeedback(r: FeedbackRecord) {
    this.s.betaFeedback.push({ ...clone(r), tenantId: currentTenantId() });
  }
  async listFeedback() {
    return clone([...this.s.betaFeedback].sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
  }
  async getFeedback(id: string) {
    const x = this.s.betaFeedback.find((r) => r.id === id);
    return x ? clone(x) : null;
  }
  async updateFeedback(r: FeedbackRecord): Promise<boolean> {
    const i = this.s.betaFeedback.findIndex((x) => x.id === r.id);
    if (i < 0) return false;
    this.s.betaFeedback[i] = { ...clone(r), tenantId: currentTenantId() };
    return true;
  }

  // ───── Informes programados: estado por empresa, sin mezcla entre tenants ─────
  async createSchedule(r: ReportScheduleRecord) {
    if (r.locationId && !this.s.locations.some((l) => l.id === r.locationId)) {
      throw new Error('FOREIGN KEY constraint failed: report_schedules location');
    }
    this.s.reportSchedules.push({ ...clone(r), tenantId: currentTenantId() });
  }
  async listSchedules() {
    return clone([...this.s.reportSchedules].sort((a, b) => a.createdAt.localeCompare(b.createdAt)));
  }
  async getSchedule(id: string) {
    const x = this.s.reportSchedules.find((r) => r.id === id);
    return x ? clone(x) : null;
  }
  async updateSchedule(r: ReportScheduleRecord): Promise<boolean> {
    if (r.locationId && !this.s.locations.some((l) => l.id === r.locationId)) {
      throw new Error('FOREIGN KEY constraint failed: report_schedules location');
    }
    const i = this.s.reportSchedules.findIndex((x) => x.id === r.id);
    if (i < 0) return false;
    this.s.reportSchedules[i] = { ...clone(r), tenantId: currentTenantId() };
    return true;
  }
  async deleteSchedule(id: string): Promise<boolean> {
    const n = this.s.reportSchedules.length;
    this.s.reportSchedules = this.s.reportSchedules.filter((r) => r.id !== id);
    for (const run of this.s.reportRuns) if (run.scheduleId === id) run.scheduleId = null;
    return this.s.reportSchedules.length < n;
  }
  async createRun(r: ReportRunRecord) {
    if (r.locationId && !this.s.locations.some((l) => l.id === r.locationId)) {
      throw new Error('FOREIGN KEY constraint failed: report_runs location');
    }
    if (r.scheduleId && this.s.reportRuns.some(
      (x) => x.scheduleId === r.scheduleId && x.scheduledFor === r.scheduledFor)) {
      throw new Error('UNIQUE constraint failed: report_runs_schedule_due');
    }
    this.s.reportRuns.push({ ...clone(r), tenantId: currentTenantId() });
  }
  async listRuns(limit = 50) {
    const n = Math.max(1, Math.min(200, Math.floor(limit) || 50));
    return clone([...this.s.reportRuns]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, n));
  }
  async getRun(id: string) {
    const x = this.s.reportRuns.find((r) => r.id === id);
    return x ? clone(x) : null;
  }
  async listDueTenantIds(nowIso: string) {
    const active = new Set(this.g.tenants.filter((t) => t.status === 'active').map((t) => t.id));
    return [...this.tenants.entries()]
      .filter(([id, state]) => active.has(id) && state.reportSchedules.some(
        (r) => r.active && r.nextRunAt !== null && r.nextRunAt <= nowIso))
      .map(([id]) => id);
  }

  // ───── Fianzas: estado por empresa, sin mezcla entre tenants ─────
  async createDeposit(r: DepositRecord) {
    // FK emulada: el proveedor vinculado debe ser de esta empresa.
    if (r.supplierId && !this.s.suppliers.some((x) => x.id === r.supplierId)) throw new Error('FOREIGN KEY constraint failed');
    this.s.deposits.push({ ...clone(r), supplierId: r.supplierId ?? null, tenantId: currentTenantId(), locationId: this.locOrPrimary(r.locationId) });
  }
  async listDeposits() {
    return clone([...this.s.deposits].sort((a, b) => a.createdAt.localeCompare(b.createdAt)));
  }
  async getDeposit(id: string) {
    const x = this.s.deposits.find((r) => r.id === id);
    return x ? clone(x) : null;
  }
  async updateDeposit(r: DepositRecord): Promise<boolean> {
    const i = this.s.deposits.findIndex((x) => x.id === r.id);
    if (i < 0) return false;
    if (r.supplierId && !this.s.suppliers.some((x) => x.id === r.supplierId)) throw new Error('FOREIGN KEY constraint failed');
    this.s.deposits[i] = { ...clone(r), supplierId: r.supplierId ?? null, tenantId: currentTenantId(), locationId: r.locationId ?? this.s.deposits[i]!.locationId ?? this.primaryLocation().id };
    return true;
  }
  async deleteDeposit(id: string): Promise<boolean> {
    const n = this.s.deposits.length;
    this.s.deposits = this.s.deposits.filter((r) => r.id !== id);
    return this.s.deposits.length < n;
  }

  // ───── Directorio de proveedores: fichas globales de ejemplo (demo) y
  // propuestas por empresa, sin mezcla entre tenants ─────
  async listVerifiedDirectoryEntries() {
    return clone(this.g.directoryEntries
      .filter((e) => e.status === 'verified')
      .sort((a, b) => nocase(a.name, b.name)));
  }
  async getVerifiedDirectoryEntry(id: string) {
    const x = this.g.directoryEntries.find((e) => e.id === id && e.status === 'verified');
    return x ? clone(x) : null;
  }
  async createDirectorySuggestion(r: SupplierDirectorySuggestionRecord) {
    this.s.directorySuggestions.push({ ...clone(r), tenantId: currentTenantId() });
  }
  async listDirectorySuggestions() {
    return clone([...this.s.directorySuggestions]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
  }
  async listDirectoryEntriesAdmin() {
    return clone([...this.g.directoryEntries].sort((a, b) => nocase(a.name, b.name)));
  }
  async getDirectoryEntryAdmin(id: string) {
    const x = this.g.directoryEntries.find((e) => e.id === id);
    return x ? clone(x) : null;
  }
  async createDirectoryEntryAdmin(r: SupplierDirectoryEntryRecord) {
    if (this.g.directoryEntries.some((e) => e.slug === r.slug)) {
      throw new Error('UNIQUE constraint failed: supplier_directory_entries.slug');
    }
    if (r.status === 'verified' && (!r.consentAt || !r.consentNote)) {
      throw new Error('CHECK constraint failed: verified exige consentimiento');
    }
    this.g.directoryEntries.push(clone(r));
  }
  async updateDirectoryEntryAdmin(r: SupplierDirectoryEntryRecord): Promise<boolean> {
    const i = this.g.directoryEntries.findIndex((e) => e.id === r.id);
    if (i < 0) return false;
    if (r.status === 'verified' && (!r.consentAt || !r.consentNote)) {
      throw new Error('CHECK constraint failed: verified exige consentimiento');
    }
    this.g.directoryEntries[i] = clone(r);
    return true;
  }
  async listDirectorySuggestionsAdmin() {
    const all = [...this.tenants.values()].flatMap((st) => st.directorySuggestions);
    return clone(all.sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
  }
  async updateDirectorySuggestionStatusAdmin(
    id: string, status: SupplierSuggestionStatus, updatedAt: string,
  ): Promise<boolean> {
    for (const st of this.tenants.values()) {
      const x = st.directorySuggestions.find((r) => r.id === id);
      if (x) { x.status = status; x.updatedAt = updatedAt; return true; }
    }
    return false;
  }

  // ───── Brandium Sales: estado por empresa, sin mezcla entre tenants ─────
  async createSale(r: SaleRecord) {
    if (r.recipeId && !this.s.recipes.some((x) => x.id === r.recipeId)) throw new Error('FOREIGN KEY constraint failed');
    if (r.externalId && !r.deletedAt && this.s.salesRecords.some(
      (x) => x.externalId === r.externalId && !x.deletedAt)) throw new Error('UNIQUE constraint failed: sales_records_external');
    this.s.salesRecords.push({ ...clone(r), tenantId: currentTenantId(), locationId: this.locOrPrimary(r.locationId) });
  }
  async getSale(id: string, includeDeleted = false) {
    const x = this.s.salesRecords.find((r) => r.id === id && (includeDeleted || !r.deletedAt));
    return x ? clone(x) : null;
  }
  async listSales(filter: SaleListFilter = {}) {
    return clone(this.s.salesRecords
      .filter((r) => (filter.includeDeleted || !r.deletedAt)
        && (!filter.from || r.date >= filter.from)
        && (!filter.to || r.date <= filter.to)
        && (!filter.recipeId || r.recipeId === filter.recipeId)
        && (!filter.pendingOnly || r.recipeId === null)
        && (!filter.kind || r.kind === filter.kind)
        && (!filter.source || r.source === filter.source)
        && (!filter.locationId || r.locationId === filter.locationId))
      .sort((a, b) => b.date.localeCompare(a.date) || b.createdAt.localeCompare(a.createdAt)));
  }
  async updateSale(r: SaleRecord): Promise<boolean> {
    const i = this.s.salesRecords.findIndex((x) => x.id === r.id);
    if (i < 0) return false;
    if (r.recipeId && !this.s.recipes.some((x) => x.id === r.recipeId)) throw new Error('FOREIGN KEY constraint failed');
    if (r.externalId && !r.deletedAt && this.s.salesRecords.some(
      (x) => x.id !== r.id && x.externalId === r.externalId && !x.deletedAt)) {
      throw new Error('UNIQUE constraint failed: sales_records_external');
    }
    this.s.salesRecords[i] = { ...clone(r), tenantId: currentTenantId(), locationId: r.locationId ?? this.s.salesRecords[i]!.locationId ?? this.primaryLocation().id };
    return true;
  }
  async listMappings() {
    return clone([...this.s.salesMappings].sort((a, b) => nocase(a.externalName, b.externalName)));
  }
  async upsertMapping(m: SaleProductMapping) {
    if (!this.s.recipes.some((x) => x.id === m.recipeId)) throw new Error('FOREIGN KEY constraint failed');
    const i = this.s.salesMappings.findIndex((x) => x.normalizedName === m.normalizedName);
    const record = { ...clone(m), tenantId: currentTenantId() };
    if (i >= 0) this.s.salesMappings[i] = { ...record, id: this.s.salesMappings[i]!.id, createdAt: this.s.salesMappings[i]!.createdAt };
    else this.s.salesMappings.push(record);
  }
  async deleteMapping(normalizedName: string): Promise<boolean> {
    const n = this.s.salesMappings.length;
    this.s.salesMappings = this.s.salesMappings.filter((m) => m.normalizedName !== normalizedName);
    return this.s.salesMappings.length < n;
  }
  async createHistory(e: SaleHistoryEntry) {
    this.s.salesHistory.push({ ...clone(e), tenantId: currentTenantId() });
  }
  async listHistory(saleId?: string) {
    return clone(this.s.salesHistory
      .filter((e) => !saleId || e.saleId === saleId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))); // estable: orden de inserción
  }

  // ───── Importación Inteligente: estado por empresa, sin mezcla entre tenants ─────
  async createImportJob(j: ImportJobRecord) {
    this.s.importJobs.push({ ...clone(j), tenantId: currentTenantId() });
  }
  async updateImportJob(j: ImportJobRecord): Promise<boolean> {
    const i = this.s.importJobs.findIndex((x) => x.id === j.id);
    if (i < 0) return false;
    this.s.importJobs[i] = { ...clone(j), tenantId: currentTenantId() };
    return true;
  }
  async getImportJob(id: string) {
    const x = this.s.importJobs.find((r) => r.id === id);
    return x ? clone(x) : null;
  }
  async listImportJobs(limit = 50) {
    const n = Math.max(1, Math.min(200, Math.floor(limit) || 50));
    return clone([...this.s.importJobs]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, n));
  }
  async createImportJobItem(i: ImportJobItemRecord) {
    if (!this.s.importJobs.some((j) => j.id === i.jobId)) throw new Error('FOREIGN KEY constraint failed');
    this.s.importJobItems.push({ ...clone(i), tenantId: currentTenantId() });
  }
  async listImportJobItems(jobId: string) {
    return clone(this.s.importJobItems.filter((i) => i.jobId === jobId));
  }
  async listProducts() {
    return clone([...this.s.productCatalog].sort((a, b) => nocase(a.name, b.name)));
  }
  async getProduct(id: string) {
    const x = this.s.productCatalog.find((r) => r.id === id);
    return x ? clone(x) : null;
  }
  async createProduct(p: ProductCatalogRecord) {
    if (p.recipeId && !this.s.recipes.some((x) => x.id === p.recipeId)) throw new Error('FOREIGN KEY constraint failed');
    if (this.s.productCatalog.some((x) => x.normalizedName === p.normalizedName)) {
      throw new Error('UNIQUE constraint failed: product_catalog.normalized_name');
    }
    this.s.productCatalog.push({ ...clone(p), tenantId: currentTenantId() });
  }
  async updateProduct(p: ProductCatalogRecord): Promise<boolean> {
    const i = this.s.productCatalog.findIndex((x) => x.id === p.id);
    if (i < 0) return false;
    if (p.recipeId && !this.s.recipes.some((x) => x.id === p.recipeId)) throw new Error('FOREIGN KEY constraint failed');
    if (this.s.productCatalog.some((x) => x.id !== p.id && x.normalizedName === p.normalizedName)) {
      throw new Error('UNIQUE constraint failed: product_catalog.normalized_name');
    }
    this.s.productCatalog[i] = { ...clone(p), tenantId: currentTenantId() };
    return true;
  }
  async deleteProduct(id: string): Promise<boolean> {
    const n = this.s.productCatalog.length;
    this.s.productCatalog = this.s.productCatalog.filter((x) => x.id !== id);
    return this.s.productCatalog.length < n;
  }
  async listColumnMappings(kind: SmartImportKind) {
    return clone(this.s.importColumnMappings.filter((m) => m.kind === kind)
      .sort((a, b) => nocase(a.header, b.header)));
  }
  async upsertColumnMapping(m: ImportColumnMappingRecord) {
    const i = this.s.importColumnMappings.findIndex(
      (x) => x.kind === m.kind && x.normalizedHeader === m.normalizedHeader);
    const record = { ...clone(m), tenantId: currentTenantId() };
    if (i >= 0) {
      this.s.importColumnMappings[i] = {
        ...record, id: this.s.importColumnMappings[i]!.id,
        createdAt: this.s.importColumnMappings[i]!.createdAt,
      };
    } else this.s.importColumnMappings.push(record);
  }
  async createInvoiceDraft(d: InvoiceDraftRecord) {
    this.s.invoiceDrafts.push({ ...clone(d), tenantId: currentTenantId() });
  }
  async updateInvoiceDraft(d: InvoiceDraftRecord): Promise<boolean> {
    const i = this.s.invoiceDrafts.findIndex((x) => x.id === d.id);
    if (i < 0) return false;
    this.s.invoiceDrafts[i] = { ...clone(d), tenantId: currentTenantId() };
    return true;
  }
  async getInvoiceDraft(id: string) {
    const x = this.s.invoiceDrafts.find((r) => r.id === id);
    return x ? clone(x) : null;
  }
  async listInvoiceDrafts(limit = 50) {
    const n = Math.max(1, Math.min(200, Math.floor(limit) || 50));
    return clone([...this.s.invoiceDrafts]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, n));
  }

  async backupTo(): Promise<void> { throw new Error('No disponible en la demo'); }
  schemaVersion(): number { return 19; }
  close(): void { /* nada que cerrar */ }
}
