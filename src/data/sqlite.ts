import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { DatabaseSync } from 'node:sqlite';
import type {
  FinanceEntry, Ingredient, InventoryMovement, MovementType, PriceHistoryEntry, Purchase, PurchaseLineInput, PurchaseStatus,
  Recipe, RecipeLine, Supplier,
} from '../shared/types.ts';
import type { UnitCode } from '../shared/engine/units.ts';
import type { Repository } from './repository.ts';
import type { AccountsStore } from './accountsStore.ts';
import type { AuditEntry, SessionRecord, UserRecord, Role } from '../shared/accounts.ts';

/**
 * Implementación SQLite (módulo integrado de Node, sin dependencias).
 * Los importes se guardan como TEXTO decimal exacto, nunca como REAL.
 * Todas las consultas usan parámetros enlazados (sin concatenar SQL).
 */

/** Versión del esquema (PRAGMA user_version). 0 = bases de las fases 1 y 2 (sin inventario ni compras). */
export const SCHEMA_VERSION = 3;

/** Esquema base (versión 0). Las mejoras posteriores se aplican SIEMPRE mediante migraciones. */
const BASE_SCHEMA = `
CREATE TABLE IF NOT EXISTS ingredients (
  id                TEXT PRIMARY KEY,
  name              TEXT NOT NULL,
  category          TEXT NOT NULL,
  supplier          TEXT,
  purchase_price    TEXT NOT NULL,
  purchase_quantity TEXT NOT NULL,
  purchase_unit     TEXT NOT NULL,
  consumption_unit  TEXT NOT NULL,
  waste_pct         TEXT NOT NULL,
  price_updated_at  TEXT NOT NULL,
  is_demo           INTEGER NOT NULL DEFAULT 0,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS recipes (
  id                    TEXT PRIMARY KEY,
  name                  TEXT NOT NULL,
  description           TEXT NOT NULL DEFAULT '',
  category              TEXT NOT NULL,
  servings              INTEGER NOT NULL CHECK (servings >= 1),
  vat_rate_pct          TEXT NOT NULL,
  selling_price_gross   TEXT,
  target_food_cost_pct  TEXT NOT NULL,
  is_demo               INTEGER NOT NULL DEFAULT 0,
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS recipe_lines (
  recipe_id     TEXT NOT NULL REFERENCES recipes(id) ON DELETE CASCADE,
  position      INTEGER NOT NULL,
  ingredient_id TEXT NOT NULL REFERENCES ingredients(id) ON DELETE RESTRICT,
  quantity      TEXT NOT NULL,
  unit          TEXT NOT NULL,
  PRIMARY KEY (recipe_id, position),
  UNIQUE (recipe_id, ingredient_id)
);
CREATE INDEX IF NOT EXISTS idx_recipe_lines_ingredient ON recipe_lines(ingredient_id);
CREATE TABLE IF NOT EXISTS ingredient_price_history (
  id                TEXT PRIMARY KEY,
  ingredient_id     TEXT NOT NULL REFERENCES ingredients(id) ON DELETE CASCADE,
  purchase_price    TEXT NOT NULL,
  purchase_quantity TEXT NOT NULL,
  purchase_unit     TEXT NOT NULL,
  waste_pct         TEXT NOT NULL,
  consumption_unit  TEXT NOT NULL,
  recorded_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_price_history_ingredient ON ingredient_price_history(ingredient_id, recorded_at);
`;


/** Migración v1 (fase 3): proveedores, existencias, movimientos, compras y origen del histórico de precios. */
const MIGRATION_V2_TABLES = `
CREATE TABLE IF NOT EXISTS finance_entries (
  id             TEXT PRIMARY KEY,
  kind           TEXT NOT NULL CHECK (kind IN ('income','expense')),
  date           TEXT NOT NULL,
  category       TEXT NOT NULL,
  description    TEXT NOT NULL DEFAULT '',
  net            TEXT NOT NULL,
  vat_pct        TEXT NOT NULL,
  payment_method TEXT CHECK (payment_method IS NULL OR payment_method IN ('cash','card','transfer','other')),
  notes          TEXT NOT NULL DEFAULT '',
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_finance_date ON finance_entries(date, kind);
`;

/** Migración v3 (fase 7): usuarios, sesiones, ajustes del negocio y registro de actividad. */
const MIGRATION_V3_TABLES = `
CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL,
  name          TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('owner','manager','viewer')),
  password_hash TEXT NOT NULL,
  active        INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  last_login_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users(email COLLATE NOCASE);
CREATE TABLE IF NOT EXISTS sessions (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at   TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE TABLE IF NOT EXISTS settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS audit_log (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  at        TEXT NOT NULL,
  user_id   TEXT,
  user_name TEXT NOT NULL,
  action    TEXT NOT NULL,
  entity    TEXT,
  entity_id TEXT,
  detail    TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_audit_at ON audit_log(id DESC);
CREATE TRIGGER IF NOT EXISTS audit_log_no_update BEFORE UPDATE ON audit_log
  BEGIN SELECT RAISE(ABORT, 'El registro de actividad no se puede modificar'); END;
CREATE TRIGGER IF NOT EXISTS audit_log_no_delete BEFORE DELETE ON audit_log
  BEGIN SELECT RAISE(ABORT, 'El registro de actividad no se puede eliminar'); END;
`;

const MIGRATION_V1_TABLES = `
CREATE TABLE IF NOT EXISTS suppliers (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  tax_id       TEXT,
  contact_name TEXT,
  phone        TEXT,
  email        TEXT,
  address      TEXT,
  notes        TEXT NOT NULL DEFAULT '',
  active       INTEGER NOT NULL DEFAULT 1,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_suppliers_name ON suppliers(name COLLATE NOCASE);

CREATE TABLE IF NOT EXISTS purchases (
  id              TEXT PRIMARY KEY,
  supplier_id     TEXT NOT NULL REFERENCES suppliers(id) ON DELETE RESTRICT,
  date            TEXT NOT NULL,
  document_number TEXT,
  notes           TEXT NOT NULL DEFAULT '',
  status          TEXT NOT NULL CHECK (status IN ('pending','received','voided')),
  received_at     TEXT,
  voided_at       TEXT,
  void_reason     TEXT,
  idempotency_key TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_purchases_supplier ON purchases(supplier_id, date);
CREATE UNIQUE INDEX IF NOT EXISTS idx_purchases_key ON purchases(idempotency_key) WHERE idempotency_key IS NOT NULL;
-- La misma factura/albarán de un proveedor no puede estar dos veces activa (una anulada sí puede rehacerse).
CREATE UNIQUE INDEX IF NOT EXISTS idx_purchases_document ON purchases(supplier_id, document_number COLLATE NOCASE)
  WHERE document_number IS NOT NULL AND status <> 'voided';

CREATE TABLE IF NOT EXISTS purchase_lines (
  purchase_id   TEXT NOT NULL REFERENCES purchases(id) ON DELETE CASCADE,
  position      INTEGER NOT NULL,
  ingredient_id TEXT NOT NULL REFERENCES ingredients(id) ON DELETE RESTRICT,
  quantity      TEXT NOT NULL,
  unit          TEXT NOT NULL,
  unit_price    TEXT NOT NULL,
  discount_pct  TEXT NOT NULL,
  vat_pct       TEXT NOT NULL,
  PRIMARY KEY (purchase_id, position),
  UNIQUE (purchase_id, ingredient_id)
);
CREATE INDEX IF NOT EXISTS idx_purchase_lines_ingredient ON purchase_lines(ingredient_id);

CREATE TABLE IF NOT EXISTS inventory_movements (
  id                  TEXT PRIMARY KEY,
  ingredient_id       TEXT NOT NULL REFERENCES ingredients(id) ON DELETE RESTRICT,
  type                TEXT NOT NULL CHECK (type IN ('purchase_in','manual_out','waste','adjustment','correction','void_reversal')),
  quantity_base       TEXT NOT NULL,
  quantity            TEXT NOT NULL,
  unit                TEXT NOT NULL,
  stock_before_base   TEXT NOT NULL,
  stock_after_base    TEXT NOT NULL,
  reason              TEXT,
  purchase_id         TEXT REFERENCES purchases(id) ON DELETE RESTRICT,
  idempotency_key     TEXT,
  negative_authorized INTEGER NOT NULL DEFAULT 0,
  negative_reason     TEXT,
  actor               TEXT,
  created_at          TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_movements_ingredient ON inventory_movements(ingredient_id, created_at);
CREATE INDEX IF NOT EXISTS idx_movements_purchase ON inventory_movements(purchase_id);
-- Una misma operación no puede registrarse dos veces (clave del cliente o clave derivada de la compra).
CREATE UNIQUE INDEX IF NOT EXISTS idx_movements_key ON inventory_movements(idempotency_key) WHERE idempotency_key IS NOT NULL;
-- El libro de movimientos es inmutable: las correcciones se hacen con nuevos movimientos, nunca editando.
CREATE TRIGGER IF NOT EXISTS trg_movements_no_update BEFORE UPDATE ON inventory_movements
BEGIN SELECT RAISE(ABORT, 'Los movimientos de inventario no se pueden modificar'); END;
CREATE TRIGGER IF NOT EXISTS trg_movements_no_delete BEFORE DELETE ON inventory_movements
BEGIN SELECT RAISE(ABORT, 'Los movimientos de inventario no se pueden eliminar'); END;
`;

type Row = Record<string, string | number | null>;

function toIngredient(r: Row): Ingredient {
  return {
    id: r.id as string,
    name: r.name as string,
    category: r.category as string,
    supplier: (r.supplier as string | null) ?? null,
    supplierId: (r.supplier_id as string | null) ?? null,
    purchasePrice: r.purchase_price as string,
    purchaseQuantity: r.purchase_quantity as string,
    purchaseUnit: r.purchase_unit as UnitCode,
    consumptionUnit: r.consumption_unit as UnitCode,
    wastePct: r.waste_pct as string,
    priceUpdatedAt: r.price_updated_at as string,
    stockBase: r.stock_base as string,
    minStockBase: r.min_stock_base as string,
    isDemo: r.is_demo === 1,
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
  };
}

function toRecipe(r: Row, lines: RecipeLine[]): Recipe {
  return {
    id: r.id as string,
    name: r.name as string,
    description: r.description as string,
    category: r.category as string,
    servings: r.servings as number,
    vatRatePct: r.vat_rate_pct as string,
    sellingPriceGross: (r.selling_price_gross as string | null) ?? null,
    targetFoodCostPct: r.target_food_cost_pct as string,
    lines,
    isDemo: r.is_demo === 1,
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
  };
}

export class SqliteRepository implements Repository, AccountsStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA foreign_keys = ON;');
    if (path !== ':memory:') this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec(BASE_SCHEMA);
    this.migrate(path);
    this.backfillPriceHistory();
  }

  // ───── Migraciones ─────

  private hasColumn(table: string, column: string): boolean {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Row[];
    return cols.some((c) => c.name === column);
  }

  private addColumn(table: string, column: string, definition: string): void {
    if (!this.hasColumn(table, column)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }

  /**
   * Aplica las migraciones pendientes sin perder datos. Antes de tocar una base de datos que ya contiene
   * información, guarda una copia consistente (VACUUM INTO) junto al fichero original.
   */
  private migrate(path: string): void {
    const version = Number((this.db.prepare('PRAGMA user_version').get() as Row).user_version);
    if (version >= SCHEMA_VERSION) return;
    if (version < 1) {
      this.backupBeforeMigration(path, 1);
      this.db.exec('BEGIN');
      try {
        this.db.exec(MIGRATION_V1_TABLES);
        this.addColumn('ingredients', 'supplier_id', 'TEXT REFERENCES suppliers(id) ON DELETE RESTRICT');
        this.addColumn('ingredients', 'stock_base', "TEXT NOT NULL DEFAULT '0'");
        this.addColumn('ingredients', 'min_stock_base', "TEXT NOT NULL DEFAULT '0'");
        this.addColumn('ingredient_price_history', 'source', "TEXT NOT NULL DEFAULT 'manual'");
        this.addColumn('ingredient_price_history', 'purchase_id', 'TEXT REFERENCES purchases(id) ON DELETE RESTRICT');
        this.db.exec('CREATE INDEX IF NOT EXISTS idx_ingredients_supplier ON ingredients(supplier_id)');
        this.backfillSuppliers();
        this.db.exec('PRAGMA user_version = 1');
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }
    if (version < 2) {
      if (version >= 1) this.backupBeforeMigration(path, 2);
      this.db.exec('BEGIN');
      try {
        this.db.exec(MIGRATION_V2_TABLES);
        this.db.exec('PRAGMA user_version = 2');
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }
    if (version < 3) {
      if (version >= 1) this.backupBeforeMigration(path, 3);
      this.db.exec('BEGIN');
      try {
        this.db.exec(MIGRATION_V3_TABLES);
        this.db.exec('PRAGMA user_version = 3');
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }
  }

  private backupBeforeMigration(path: string, toVersion: number): void {
    if (path === ':memory:') return;
    const has = this.db.prepare('SELECT (SELECT COUNT(*) FROM ingredients) + (SELECT COUNT(*) FROM recipes) AS n').get() as Row;
    if (Number(has.n) === 0) return;
    const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
    const target = `${path}.pre-v${toVersion}-${stamp}.bak`.replace(/'/g, "''");
    this.db.exec(`VACUUM INTO '${target}'`);
  }

  /**
   * El campo de texto libre "proveedor" de las fases anteriores se convierte en proveedores reales
   * (uno por nombre distinto, sin distinguir mayúsculas) y cada ingrediente se enlaza al suyo.
   * Solo se usa el nombre que el usuario ya escribió: no se inventa ningún otro dato.
   */
  private backfillSuppliers(): void {
    const rows = this.db
      .prepare(`SELECT id, supplier FROM ingredients WHERE supplier IS NOT NULL AND trim(supplier) <> '' AND supplier_id IS NULL ORDER BY created_at, rowid`)
      .all() as Row[];
    const byName = new Map<string, { id: string; name: string }>();
    const now = new Date().toISOString();
    const insert = this.db.prepare(
      `INSERT INTO suppliers (id, name, notes, active, created_at, updated_at) VALUES (?,?,?,?,?,?)`,
    );
    const link = this.db.prepare('UPDATE ingredients SET supplier_id = ?, supplier = ? WHERE id = ?');
    for (const r of rows) {
      const typed = (r.supplier as string).trim();
      const key = typed.toLowerCase();
      let supplier = byName.get(key);
      if (!supplier) {
        const existing = this.db.prepare('SELECT id, name FROM suppliers WHERE name = ? COLLATE NOCASE').get(typed) as Row | undefined;
        supplier = existing
          ? { id: existing.id as string, name: existing.name as string }
          : { id: randomUUID(), name: typed }; // el nombre de la primera aparición es el canónico
        if (!existing) insert.run(supplier.id, supplier.name, '', 1, now, now);
        byName.set(key, supplier);
      }
      link.run(supplier.id, supplier.name, r.id as string);
    }
  }

  /**
   * Migración idempotente: los ingredientes creados antes de existir el histórico reciben un primer
   * registro con su precio actual y la fecha en que se actualizó por última vez. No se inventa pasado.
   */
  private backfillPriceHistory(): void {
    const rows = this.db
      .prepare(
        `SELECT * FROM ingredients WHERE id NOT IN (SELECT ingredient_id FROM ingredient_price_history)`,
      )
      .all() as Row[];
    for (const r of rows) {
      const i = toIngredient(r);
      this.insertHistory({
        id: randomUUID(),
        ingredientId: i.id,
        purchasePrice: i.purchasePrice,
        purchaseQuantity: i.purchaseQuantity,
        purchaseUnit: i.purchaseUnit,
        wastePct: i.wastePct,
        consumptionUnit: i.consumptionUnit,
        recordedAt: i.priceUpdatedAt,
        source: 'manual',
        purchaseId: null,
      });
    }
  }

  private insertHistory(e: PriceHistoryEntry): void {
    this.db
      .prepare(
        `INSERT INTO ingredient_price_history (id, ingredient_id, purchase_price, purchase_quantity, purchase_unit,
           waste_pct, consumption_unit, recorded_at, source, purchase_id) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        e.id, e.ingredientId, e.purchasePrice, e.purchaseQuantity, e.purchaseUnit, e.wastePct, e.consumptionUnit,
        e.recordedAt, e.source, e.purchaseId,
      );
  }

  private static toEntry(r: Row): PriceHistoryEntry {
    return {
      id: r.id as string,
      ingredientId: r.ingredient_id as string,
      purchasePrice: r.purchase_price as string,
      purchaseQuantity: r.purchase_quantity as string,
      purchaseUnit: r.purchase_unit as UnitCode,
      wastePct: r.waste_pct as string,
      consumptionUnit: r.consumption_unit as UnitCode,
      recordedAt: r.recorded_at as string,
      source: r.source as PriceHistoryEntry['source'],
      purchaseId: (r.purchase_id as string | null) ?? null,
    };
  }

  async listPriceHistory(ingredientId: string): Promise<PriceHistoryEntry[]> {
    const rows = this.db
      .prepare('SELECT * FROM ingredient_price_history WHERE ingredient_id = ? ORDER BY recorded_at, rowid')
      .all(ingredientId) as Row[];
    return rows.map(SqliteRepository.toEntry);
  }

  async listAllPriceHistory(): Promise<PriceHistoryEntry[]> {
    const rows = this.db
      .prepare('SELECT * FROM ingredient_price_history ORDER BY ingredient_id, recorded_at, rowid')
      .all() as Row[];
    return rows.map(SqliteRepository.toEntry);
  }

  async addPriceHistory(entry: PriceHistoryEntry): Promise<void> {
    this.insertHistory(entry);
  }

  // ───── Cuentas, sesiones, ajustes y registro (Fase 7) ─────

  private userFrom(r: Row): UserRecord {
    return {
      id: r.id as string, email: r.email as string, name: r.name as string, role: r.role as Role,
      passwordHash: r.password_hash as string, active: r.active === 1,
      createdAt: r.created_at as string, updatedAt: r.updated_at as string, lastLoginAt: (r.last_login_at as string | null) ?? null,
    };
  }

  async countUsers(): Promise<number> {
    return Number((this.db.prepare('SELECT COUNT(*) AS n FROM users').get() as Row).n);
  }
  async listUsers(): Promise<UserRecord[]> {
    return (this.db.prepare('SELECT * FROM users ORDER BY active DESC, name COLLATE NOCASE').all() as Row[]).map((r) => this.userFrom(r));
  }
  async getUser(id: string): Promise<UserRecord | null> {
    const r = this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as Row | undefined;
    return r ? this.userFrom(r) : null;
  }
  async findUserByEmail(email: string): Promise<UserRecord | null> {
    const r = this.db.prepare('SELECT * FROM users WHERE email = ? COLLATE NOCASE').get(email) as Row | undefined;
    return r ? this.userFrom(r) : null;
  }
  async createUser(u: UserRecord): Promise<void> {
    this.db
      .prepare('INSERT INTO users (id, email, name, role, password_hash, active, created_at, updated_at, last_login_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(u.id, u.email, u.name, u.role, u.passwordHash, u.active ? 1 : 0, u.createdAt, u.updatedAt, u.lastLoginAt);
  }
  async updateUser(u: UserRecord): Promise<boolean> {
    const res = this.db
      .prepare('UPDATE users SET email=?, name=?, role=?, password_hash=?, active=?, updated_at=?, last_login_at=? WHERE id=?')
      .run(u.email, u.name, u.role, u.passwordHash, u.active ? 1 : 0, u.updatedAt, u.lastLoginAt, u.id);
    return Number(res.changes) > 0;
  }
  async countActiveOwners(): Promise<number> {
    return Number((this.db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'owner' AND active = 1").get() as Row).n);
  }

  async createSession(s: SessionRecord): Promise<void> {
    this.db.prepare('INSERT INTO sessions (id, user_id, created_at, expires_at, last_seen_at) VALUES (?,?,?,?,?)').run(s.id, s.userId, s.createdAt, s.expiresAt, s.lastSeenAt);
  }
  async getSession(id: string): Promise<SessionRecord | null> {
    const r = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as Row | undefined;
    return r ? { id: r.id as string, userId: r.user_id as string, createdAt: r.created_at as string, expiresAt: r.expires_at as string, lastSeenAt: r.last_seen_at as string } : null;
  }
  async touchSession(id: string, lastSeenAt: string, expiresAt: string): Promise<void> {
    this.db.prepare('UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE id = ?').run(lastSeenAt, expiresAt, id);
  }
  async deleteSession(id: string): Promise<void> {
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
  }
  async deleteUserSessions(userId: string, exceptId?: string): Promise<void> {
    if (exceptId) this.db.prepare('DELETE FROM sessions WHERE user_id = ? AND id <> ?').run(userId, exceptId);
    else this.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
  }
  async deleteExpiredSessions(nowIso: string): Promise<void> {
    this.db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(nowIso);
  }

  async getSettings(): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const r of this.db.prepare('SELECT key, value FROM settings').all() as Row[]) out[r.key as string] = r.value as string;
    return out;
  }
  async setSettings(values: Record<string, string>, updatedAt: string): Promise<void> {
    const stmt = this.db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at');
    this.db.exec('SAVEPOINT settings_write');
    try {
      for (const [k, v] of Object.entries(values)) stmt.run(k, v, updatedAt);
      this.db.exec('RELEASE settings_write');
    } catch (err) {
      this.db.exec('ROLLBACK TO settings_write');
      this.db.exec('RELEASE settings_write');
      throw err;
    }
  }

  async addAudit(e: Omit<AuditEntry, 'id'>): Promise<void> {
    this.db.prepare('INSERT INTO audit_log (at, user_id, user_name, action, entity, entity_id, detail) VALUES (?,?,?,?,?,?,?)').run(e.at, e.userId, e.userName, e.action, e.entity, e.entityId, e.detail);
  }
  async listAudit(f: { limit: number; beforeId?: number; userId?: string; q?: string }): Promise<AuditEntry[]> {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (f.beforeId !== undefined) { where.push('id < ?'); args.push(f.beforeId); }
    if (f.userId) { where.push('user_id = ?'); args.push(f.userId); }
    if (f.q) {
      const like = `%${f.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      where.push("(action LIKE ? ESCAPE '\\' OR detail LIKE ? ESCAPE '\\' OR user_name LIKE ? ESCAPE '\\')");
      args.push(like, like, like);
    }
    const sql = `SELECT * FROM audit_log ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`;
    return (this.db.prepare(sql).all(...args, f.limit) as Row[]).map((r) => ({
      id: Number(r.id), at: r.at as string, userId: (r.user_id as string | null) ?? null, userName: r.user_name as string,
      action: r.action as string, entity: (r.entity as string | null) ?? null, entityId: (r.entity_id as string | null) ?? null, detail: r.detail as string,
    }));
  }

  async backupTo(targetPath: string): Promise<void> {
    this.db.exec(`VACUUM INTO '${targetPath.replace(/'/g, "''")}'`);
  }
  schemaVersion(): number {
    return Number((this.db.prepare('PRAGMA user_version').get() as Row).user_version);
  }

  close(): void {
    this.db.close();
  }

  private readonly txContext = new AsyncLocalStorage<true>();
  private txQueue: Promise<unknown> = Promise.resolve();

  /**
   * Transacción re-entrante. Las de nivel superior se encadenan (una a la vez); las anidadas, detectadas con
   * AsyncLocalStorage, se unen a la transacción en curso. Todo el trabajo de SQLite es síncrono, por lo que
   * nada ajeno puede intercalarse entre el BEGIN y el COMMIT mientras `fn` solo espere al repositorio.
   */
  transaction<T>(fn: () => Promise<T>): Promise<T> {
    if (this.txContext.getStore()) return fn();
    const run = async (): Promise<T> => {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const result = await this.txContext.run(true, fn);
        this.db.exec('COMMIT');
        return result;
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    };
    const next = this.txQueue.then(run, run);
    this.txQueue = next.catch(() => undefined);
    return next;
  }

  // ───── Ingredientes ─────

  async listIngredients(): Promise<Ingredient[]> {
    const rows = this.db.prepare('SELECT * FROM ingredients ORDER BY name COLLATE NOCASE').all() as Row[];
    return rows.map(toIngredient);
  }

  async getIngredient(id: string): Promise<Ingredient | null> {
    const row = this.db.prepare('SELECT * FROM ingredients WHERE id = ?').get(id) as Row | undefined;
    return row ? toIngredient(row) : null;
  }

  async createIngredient(i: Ingredient): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO ingredients (id, name, category, supplier, supplier_id, purchase_price, purchase_quantity,
           purchase_unit, consumption_unit, waste_pct, price_updated_at, stock_base, min_stock_base, is_demo,
           created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        i.id, i.name, i.category, i.supplier, i.supplierId, i.purchasePrice, i.purchaseQuantity, i.purchaseUnit,
        i.consumptionUnit, i.wastePct, i.priceUpdatedAt, i.stockBase, i.minStockBase, i.isDemo ? 1 : 0,
        i.createdAt, i.updatedAt,
      );
  }

  async updateIngredient(i: Ingredient): Promise<boolean> {
    const res = this.db
      .prepare(
        `UPDATE ingredients SET name=?, category=?, supplier=?, supplier_id=?, purchase_price=?, purchase_quantity=?,
           purchase_unit=?, consumption_unit=?, waste_pct=?, price_updated_at=?, min_stock_base=?, is_demo=?, updated_at=?
         WHERE id=?`,
      )
      .run(
        i.name, i.category, i.supplier, i.supplierId, i.purchasePrice, i.purchaseQuantity, i.purchaseUnit,
        i.consumptionUnit, i.wastePct, i.priceUpdatedAt, i.minStockBase, i.isDemo ? 1 : 0, i.updatedAt, i.id,
      );
    return Number(res.changes) > 0;
  }

  async deleteIngredient(id: string): Promise<boolean> {
    const res = this.db.prepare('DELETE FROM ingredients WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  // ───── Recetas ─────

  private linesFor(recipeId: string): RecipeLine[] {
    const rows = this.db
      .prepare('SELECT ingredient_id, quantity, unit FROM recipe_lines WHERE recipe_id = ? ORDER BY position')
      .all(recipeId) as Row[];
    return rows.map((r) => ({ ingredientId: r.ingredient_id as string, quantity: r.quantity as string, unit: r.unit as UnitCode }));
  }

  async listRecipes(): Promise<Recipe[]> {
    const rows = this.db.prepare('SELECT * FROM recipes ORDER BY name COLLATE NOCASE').all() as Row[];
    return rows.map((r) => toRecipe(r, this.linesFor(r.id as string)));
  }

  async getRecipe(id: string): Promise<Recipe | null> {
    const row = this.db.prepare('SELECT * FROM recipes WHERE id = ?').get(id) as Row | undefined;
    return row ? toRecipe(row, this.linesFor(id)) : null;
  }

  async recipesUsingIngredient(ingredientId: string): Promise<Recipe[]> {
    const rows = this.db
      .prepare(
        `SELECT r.* FROM recipes r WHERE r.id IN (SELECT recipe_id FROM recipe_lines WHERE ingredient_id = ?)
         ORDER BY r.name COLLATE NOCASE`,
      )
      .all(ingredientId) as Row[];
    return rows.map((r) => toRecipe(r, this.linesFor(r.id as string)));
  }

  private writeLines(recipe: Recipe): void {
    this.db.prepare('DELETE FROM recipe_lines WHERE recipe_id = ?').run(recipe.id);
    const insert = this.db.prepare(
      'INSERT INTO recipe_lines (recipe_id, position, ingredient_id, quantity, unit) VALUES (?,?,?,?,?)',
    );
    recipe.lines.forEach((l, pos) => insert.run(recipe.id, pos, l.ingredientId, l.quantity, l.unit));
  }

  async createRecipe(r: Recipe): Promise<void> {
    await this.transaction(async () => {
      this.db
        .prepare(
          `INSERT INTO recipes (id, name, description, category, servings, vat_rate_pct, selling_price_gross,
             target_food_cost_pct, is_demo, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          r.id, r.name, r.description, r.category, r.servings, r.vatRatePct, r.sellingPriceGross,
          r.targetFoodCostPct, r.isDemo ? 1 : 0, r.createdAt, r.updatedAt,
        );
      this.writeLines(r);
    });
  }

  async updateRecipe(r: Recipe): Promise<boolean> {
    return this.transaction(async () => {
      const res = this.db
        .prepare(
          `UPDATE recipes SET name=?, description=?, category=?, servings=?, vat_rate_pct=?, selling_price_gross=?,
             target_food_cost_pct=?, is_demo=?, updated_at=? WHERE id=?`,
        )
        .run(
          r.name, r.description, r.category, r.servings, r.vatRatePct, r.sellingPriceGross,
          r.targetFoodCostPct, r.isDemo ? 1 : 0, r.updatedAt, r.id,
        );
      if (Number(res.changes) === 0) return false;
      this.writeLines(r);
      return true;
    });
  }

  async deleteRecipe(id: string): Promise<boolean> {
    const res = this.db.prepare('DELETE FROM recipes WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  // ───── Datos de demostración ─────

  // ───── Finanzas ─────

  private static toFinanceEntry(r: Row): FinanceEntry {
    return {
      id: r.id as string,
      kind: r.kind as FinanceEntry['kind'],
      date: r.date as string,
      category: r.category as string,
      description: r.description as string,
      net: r.net as string,
      vatPct: r.vat_pct as string,
      paymentMethod: (r.payment_method as FinanceEntry['paymentMethod']) ?? null,
      notes: r.notes as string,
      createdAt: r.created_at as string,
      updatedAt: r.updated_at as string,
    };
  }

  async listFinanceEntries(): Promise<FinanceEntry[]> {
    const rows = this.db.prepare('SELECT * FROM finance_entries ORDER BY date DESC, created_at DESC, rowid DESC').all() as Row[];
    return rows.map(SqliteRepository.toFinanceEntry);
  }

  async getFinanceEntry(id: string): Promise<FinanceEntry | null> {
    const row = this.db.prepare('SELECT * FROM finance_entries WHERE id = ?').get(id) as Row | undefined;
    return row ? SqliteRepository.toFinanceEntry(row) : null;
  }

  async createFinanceEntry(e: FinanceEntry): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO finance_entries (id, kind, date, category, description, net, vat_pct, payment_method, notes, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(e.id, e.kind, e.date, e.category, e.description, e.net, e.vatPct, e.paymentMethod, e.notes, e.createdAt, e.updatedAt);
  }

  async updateFinanceEntry(e: FinanceEntry): Promise<boolean> {
    const res = this.db
      .prepare(`UPDATE finance_entries SET kind=?, date=?, category=?, description=?, net=?, vat_pct=?, payment_method=?, notes=?, updated_at=? WHERE id=?`)
      .run(e.kind, e.date, e.category, e.description, e.net, e.vatPct, e.paymentMethod, e.notes, e.updatedAt, e.id);
    return Number(res.changes) > 0;
  }

  async deleteFinanceEntry(id: string): Promise<boolean> {
    const res = this.db.prepare('DELETE FROM finance_entries WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  async hasDemoData(): Promise<boolean> {
    const a = this.db.prepare('SELECT 1 AS x FROM recipes WHERE is_demo = 1 LIMIT 1').get();
    const b = this.db.prepare('SELECT 1 AS x FROM ingredients WHERE is_demo = 1 LIMIT 1').get();
    return Boolean(a || b);
  }

  async deleteDemoData(): Promise<{ recipes: number; ingredients: number }> {
    return this.transaction(async () => {
      const recipes = Number(this.db.prepare('DELETE FROM recipes WHERE is_demo = 1').run().changes);
      // Un ingrediente demo usado en una receta, compra o movimiento del usuario se conserva (historia).
      const ingredients = Number(
        this.db
          .prepare(
            `DELETE FROM ingredients WHERE is_demo = 1
               AND id NOT IN (SELECT ingredient_id FROM recipe_lines)
               AND id NOT IN (SELECT ingredient_id FROM purchase_lines)
               AND id NOT IN (SELECT ingredient_id FROM inventory_movements)`,
          )
          .run().changes,
      );
      return { recipes, ingredients };
    });
  }

  // ───── Existencias ─────

  async setIngredientStock(id: string, stockBase: string, updatedAt: string): Promise<boolean> {
    const res = this.db.prepare('UPDATE ingredients SET stock_base = ?, updated_at = ? WHERE id = ?').run(stockBase, updatedAt, id);
    return Number(res.changes) > 0;
  }

  async ingredientDependencies(id: string): Promise<{ purchaseLines: number; movements: number }> {
    const a = this.db.prepare('SELECT COUNT(*) AS n FROM purchase_lines WHERE ingredient_id = ?').get(id) as Row;
    const b = this.db.prepare('SELECT COUNT(*) AS n FROM inventory_movements WHERE ingredient_id = ?').get(id) as Row;
    return { purchaseLines: Number(a.n), movements: Number(b.n) };
  }

  // ───── Proveedores ─────

  private static toSupplier(r: Row): Supplier {
    return {
      id: r.id as string,
      name: r.name as string,
      taxId: (r.tax_id as string | null) ?? null,
      contactName: (r.contact_name as string | null) ?? null,
      phone: (r.phone as string | null) ?? null,
      email: (r.email as string | null) ?? null,
      address: (r.address as string | null) ?? null,
      notes: r.notes as string,
      active: r.active === 1,
      createdAt: r.created_at as string,
      updatedAt: r.updated_at as string,
    };
  }

  async listSuppliers(): Promise<Supplier[]> {
    const rows = this.db.prepare('SELECT * FROM suppliers ORDER BY name COLLATE NOCASE').all() as Row[];
    return rows.map(SqliteRepository.toSupplier);
  }

  async getSupplier(id: string): Promise<Supplier | null> {
    const row = this.db.prepare('SELECT * FROM suppliers WHERE id = ?').get(id) as Row | undefined;
    return row ? SqliteRepository.toSupplier(row) : null;
  }

  async findSupplierByName(name: string): Promise<Supplier | null> {
    const row = this.db.prepare('SELECT * FROM suppliers WHERE name = ? COLLATE NOCASE').get(name) as Row | undefined;
    return row ? SqliteRepository.toSupplier(row) : null;
  }

  async createSupplier(s: Supplier): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO suppliers (id, name, tax_id, contact_name, phone, email, address, notes, active, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(s.id, s.name, s.taxId, s.contactName, s.phone, s.email, s.address, s.notes, s.active ? 1 : 0, s.createdAt, s.updatedAt);
  }

  async updateSupplier(s: Supplier): Promise<boolean> {
    const res = this.db
      .prepare(
        `UPDATE suppliers SET name=?, tax_id=?, contact_name=?, phone=?, email=?, address=?, notes=?, active=?, updated_at=?
         WHERE id=?`,
      )
      .run(s.name, s.taxId, s.contactName, s.phone, s.email, s.address, s.notes, s.active ? 1 : 0, s.updatedAt, s.id);
    return Number(res.changes) > 0;
  }

  async deleteSupplier(id: string): Promise<boolean> {
    const res = this.db.prepare('DELETE FROM suppliers WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  async supplierDependencies(id: string): Promise<{ ingredients: number; purchases: number }> {
    const a = this.db.prepare('SELECT COUNT(*) AS n FROM ingredients WHERE supplier_id = ?').get(id) as Row;
    const b = this.db.prepare('SELECT COUNT(*) AS n FROM purchases WHERE supplier_id = ?').get(id) as Row;
    return { ingredients: Number(a.n), purchases: Number(b.n) };
  }

  // ───── Movimientos ─────

  private static toMovement(r: Row): InventoryMovement {
    return {
      id: r.id as string,
      ingredientId: r.ingredient_id as string,
      type: r.type as MovementType,
      quantityBase: r.quantity_base as string,
      quantity: r.quantity as string,
      unit: r.unit as UnitCode,
      stockBeforeBase: r.stock_before_base as string,
      stockAfterBase: r.stock_after_base as string,
      reason: (r.reason as string | null) ?? null,
      purchaseId: (r.purchase_id as string | null) ?? null,
      idempotencyKey: (r.idempotency_key as string | null) ?? null,
      negativeAuthorized: r.negative_authorized === 1,
      negativeReason: (r.negative_reason as string | null) ?? null,
      actor: (r.actor as string | null) ?? null,
      createdAt: r.created_at as string,
    };
  }

  async addMovement(m: InventoryMovement): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO inventory_movements (id, ingredient_id, type, quantity_base, quantity, unit, stock_before_base,
           stock_after_base, reason, purchase_id, idempotency_key, negative_authorized, negative_reason, actor, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        m.id, m.ingredientId, m.type, m.quantityBase, m.quantity, m.unit, m.stockBeforeBase, m.stockAfterBase,
        m.reason, m.purchaseId, m.idempotencyKey, m.negativeAuthorized ? 1 : 0, m.negativeReason, m.actor, m.createdAt,
      );
  }

  async listMovements(filter: { ingredientId?: string; purchaseId?: string; limit?: number } = {}): Promise<InventoryMovement[]> {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (filter.ingredientId) { where.push('ingredient_id = ?'); args.push(filter.ingredientId); }
    if (filter.purchaseId) { where.push('purchase_id = ?'); args.push(filter.purchaseId); }
    let sql = 'SELECT * FROM inventory_movements';
    if (where.length) sql += ` WHERE ${where.join(' AND ')}`;
    sql += ' ORDER BY created_at DESC, rowid DESC';
    if (filter.limit) { sql += ' LIMIT ?'; args.push(filter.limit); }
    return (this.db.prepare(sql).all(...args) as Row[]).map(SqliteRepository.toMovement);
  }

  async findMovementByKey(key: string): Promise<InventoryMovement | null> {
    const row = this.db.prepare('SELECT * FROM inventory_movements WHERE idempotency_key = ?').get(key) as Row | undefined;
    return row ? SqliteRepository.toMovement(row) : null;
  }

  // ───── Compras ─────

  private purchaseLinesFor(purchaseId: string): PurchaseLineInput[] {
    const rows = this.db
      .prepare('SELECT * FROM purchase_lines WHERE purchase_id = ? ORDER BY position')
      .all(purchaseId) as Row[];
    return rows.map((r) => ({
      ingredientId: r.ingredient_id as string,
      quantity: r.quantity as string,
      unit: r.unit as UnitCode,
      unitPrice: r.unit_price as string,
      discountPct: r.discount_pct as string,
      vatPct: r.vat_pct as string,
    }));
  }

  private toPurchase(r: Row): Purchase {
    return {
      id: r.id as string,
      supplierId: r.supplier_id as string,
      date: r.date as string,
      documentNumber: (r.document_number as string | null) ?? null,
      notes: r.notes as string,
      lines: this.purchaseLinesFor(r.id as string),
      status: r.status as PurchaseStatus,
      receivedAt: (r.received_at as string | null) ?? null,
      voidedAt: (r.voided_at as string | null) ?? null,
      voidReason: (r.void_reason as string | null) ?? null,
      idempotencyKey: (r.idempotency_key as string | null) ?? null,
      createdAt: r.created_at as string,
      updatedAt: r.updated_at as string,
    };
  }

  async listPurchases(): Promise<Purchase[]> {
    const rows = this.db.prepare('SELECT * FROM purchases ORDER BY date DESC, created_at DESC, rowid DESC').all() as Row[];
    return rows.map((r) => this.toPurchase(r));
  }

  async getPurchase(id: string): Promise<Purchase | null> {
    const row = this.db.prepare('SELECT * FROM purchases WHERE id = ?').get(id) as Row | undefined;
    return row ? this.toPurchase(row) : null;
  }

  async findPurchaseByKey(key: string): Promise<Purchase | null> {
    const row = this.db.prepare('SELECT * FROM purchases WHERE idempotency_key = ?').get(key) as Row | undefined;
    return row ? this.toPurchase(row) : null;
  }

  async findPurchaseByDocument(supplierId: string, documentNumber: string, excludeId?: string): Promise<Purchase | null> {
    const row = this.db
      .prepare(
        `SELECT * FROM purchases WHERE supplier_id = ? AND document_number = ? COLLATE NOCASE
           AND status <> 'voided' AND id <> ?`,
      )
      .get(supplierId, documentNumber, excludeId ?? '') as Row | undefined;
    return row ? this.toPurchase(row) : null;
  }

  private writePurchaseLines(p: Purchase): void {
    this.db.prepare('DELETE FROM purchase_lines WHERE purchase_id = ?').run(p.id);
    const insert = this.db.prepare(
      `INSERT INTO purchase_lines (purchase_id, position, ingredient_id, quantity, unit, unit_price, discount_pct, vat_pct)
       VALUES (?,?,?,?,?,?,?,?)`,
    );
    p.lines.forEach((l, pos) => insert.run(p.id, pos, l.ingredientId, l.quantity, l.unit, l.unitPrice, l.discountPct, l.vatPct));
  }

  async createPurchase(p: Purchase): Promise<void> {
    await this.transaction(async () => {
      this.db
        .prepare(
          `INSERT INTO purchases (id, supplier_id, date, document_number, notes, status, received_at, voided_at,
             void_reason, idempotency_key, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          p.id, p.supplierId, p.date, p.documentNumber, p.notes, p.status, p.receivedAt, p.voidedAt, p.voidReason,
          p.idempotencyKey, p.createdAt, p.updatedAt,
        );
      this.writePurchaseLines(p);
    });
  }

  async updatePurchase(p: Purchase): Promise<boolean> {
    return this.transaction(async () => {
      const res = this.db
        .prepare(
          `UPDATE purchases SET supplier_id=?, date=?, document_number=?, notes=?, status=?, received_at=?, voided_at=?,
             void_reason=?, updated_at=? WHERE id=?`,
        )
        .run(p.supplierId, p.date, p.documentNumber, p.notes, p.status, p.receivedAt, p.voidedAt, p.voidReason, p.updatedAt, p.id);
      if (Number(res.changes) === 0) return false;
      this.writePurchaseLines(p);
      return true;
    });
  }

  async deletePurchase(id: string): Promise<boolean> {
    const res = this.db.prepare('DELETE FROM purchases WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }
}
