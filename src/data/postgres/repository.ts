import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type {
  FinanceEntry, Ingredient, IngredientLocationStock, InventoryMovement, MovementType, PriceHistoryEntry, Purchase, PurchaseLineInput, PurchaseStatus,
  Recipe, RecipeLine, Supplier,
} from '../../shared/types.ts';
import type { UnitCode } from '../../shared/engine/units.ts';
import type { AuditEntry, AuthTokenPurpose, AuthTokenRecord, NotificationRecord, RecoveryCodeRecord, Role, SessionRecord, TwoFactorRecord, UserRecord } from '../../shared/accounts.ts';
import type { Invitation, Membership, MembershipView, Tenant, TenantRole } from '../../shared/tenancy.ts';
import { tenantContext } from '../../tenancy/context.ts';
import type { Repository } from '../repository.ts';
import type { AccountsStore } from '../accountsStore.ts';
import type {
  BillingCustomerRecord, BillingEventRecord, BillingStore, PaymentRecord, SubscriptionRecord, TrialRecord,
} from '../../billing/store.ts';
import type { BillingInterval, PlanId, SubscriptionStatus } from '../../shared/billing.ts';
import type {
  CookieConsentRecord, LegalAcceptanceRecord, PrivacyRequestEventRecord, PrivacyRequestRecord,
  PrivacyStore, SecurityIncidentRecord,
} from '../../privacy/store.ts';
import type { BetaStore, FeedbackRecord } from '../../beta/store.ts';
import type { SaleHistoryEntry, SaleListFilter, SaleProductMapping, SaleRecord, SalesStore } from '../../sales/store.ts';
import type {
  ImportColumnMappingRecord, ImportJobItemRecord, ImportJobRecord, InvoiceDraftRecord,
  ProductCatalogRecord, SmartImportStore,
} from '../../imports/store.ts';
import type { SmartImportKind } from '../../imports/definitions.ts';
import type { ReportRunRecord, ReportScheduleRecord, ScheduledReportsStore } from '../../reports/store.ts';
import type { DepositRecord, DepositsStore } from '../../deposits/store.ts';
import type { LocationRecord, LocationsStore } from '../../locations/store.ts';
import type {
  SupplierDirectoryAdminStore, SupplierDirectoryEntryRecord,
  SupplierDirectoryStore, SupplierDirectorySuggestionRecord,
} from '../../supplier-directory/store.ts';
import type { SupplierSuggestionStatus } from '../../shared/supplierDirectory.ts';
import type { PgClient, PgErrorLike, PgPool } from './types.ts';

/**
 * Implementación PostgreSQL del contrato Repository + AccountsStore.
 *
 *  · Todas las consultas son parametrizadas ($1, $2…): ningún valor se concatena en el SQL.
 *  · Importes, cantidades y porcentajes son NUMERIC sin escala y se leen siempre como texto (::text): el texto que
 *    entra es el que sale, sin pasar por `number`. Fechas y horas también se leen como texto (UTC, ms).
 *  · Las lecturas no dependen de conversores de tipos del controlador (funciona igual con `pg` que con otro transporte).
 *  · Transacción: una conexión dedicada (AsyncLocalStorage) y un candado asesor de transacción POR EMPRESA
 *    que reproduce la garantía de SQLite dentro de cada tenant sin bloquear a las demás empresas.
 *  · S2 multi-tenant: toda operación de empresa corre en una transacción que fija
 *    set_config('app.tenant_id', …, true) (y 'app.user_id'); RLS + FORCE RLS hacen el resto en PostgreSQL.
 *    Los INSERT llevan tenant_id = brandium_current_tenant() y las consultas por id filtran además por
 *    tenant_id explícitamente (defensa en profundidad: ni un fallo de RLS mezclaría empresas).
 */

/** Clave del candado asesor de transacciones (fija y arbitraria de Brandium; distinta a la de migraciones). */
const TX_LOCK_KEY = 7_265_002;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);

const TS = (c: string): string => `to_char(${c} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
const DT = (c: string): string => `to_char(${c}, 'YYYY-MM-DD')`;

const ING_COLS = `id::text AS id, name, category, supplier, supplier_id::text AS supplier_id, purchase_price::text AS purchase_price,
  purchase_quantity::text AS purchase_quantity, purchase_unit, consumption_unit, waste_pct::text AS waste_pct,
  ${TS('price_updated_at')} AS price_updated_at, stock_base::text AS stock_base, min_stock_base::text AS min_stock_base,
  is_demo::int AS is_demo, ${TS('created_at')} AS created_at, ${TS('updated_at')} AS updated_at`;
const REC_COLS = `id::text AS id, name, description, category, servings::int AS servings, vat_rate_pct::text AS vat_rate_pct,
  selling_price_gross::text AS selling_price_gross, target_food_cost_pct::text AS target_food_cost_pct, is_demo::int AS is_demo,
  ${TS('created_at')} AS created_at, ${TS('updated_at')} AS updated_at`;
const HIST_COLS = `id::text AS id, ingredient_id::text AS ingredient_id, purchase_price::text AS purchase_price,
  purchase_quantity::text AS purchase_quantity, purchase_unit, waste_pct::text AS waste_pct, consumption_unit,
  ${TS('recorded_at')} AS recorded_at, source, purchase_id::text AS purchase_id`;
const SUP_COLS = `id::text AS id, name, tax_id, contact_name, phone, email, address, notes, active::int AS active, directory_entry_id::text AS directory_entry_id,
  ${TS('created_at')} AS created_at, ${TS('updated_at')} AS updated_at`;
const MOV_COLS = `id::text AS id, location_id::text AS location_id, ingredient_id::text AS ingredient_id, type, quantity_base::text AS quantity_base,
  quantity::text AS quantity, unit, stock_before_base::text AS stock_before_base, stock_after_base::text AS stock_after_base,
  reason, purchase_id::text AS purchase_id, idempotency_key, negative_authorized::int AS negative_authorized, negative_reason,
  actor, ${TS('created_at')} AS created_at`;
const PUR_COLS = `id::text AS id, location_id::text AS location_id, supplier_id::text AS supplier_id, ${DT('date')} AS date, document_number, notes, status,
  ${TS('received_at')} AS received_at, ${TS('voided_at')} AS voided_at, void_reason, idempotency_key,
  ${TS('created_at')} AS created_at, ${TS('updated_at')} AS updated_at`;
const FIN_COLS = `id::text AS id, location_id::text AS location_id, kind, ${DT('date')} AS date, category, description, net::text AS net, vat_pct::text AS vat_pct,
  payment_method, notes, ${TS('created_at')} AS created_at, ${TS('updated_at')} AS updated_at`;
const USER_COLS = `id::text AS id, email, name, role, password_hash, active::int AS active,
  ${TS('email_verified_at')} AS email_verified_at, ${TS('created_at')} AS created_at,
  ${TS('updated_at')} AS updated_at, ${TS('last_login_at')} AS last_login_at`;

type Row = Record<string, unknown>;
const s = (v: unknown): string => String(v);
const sn = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const b = (v: unknown): boolean => Number(v) === 1;
const n = (v: unknown): number => Number(v);

/** Error de base de datos con mensajes equivalentes a los de SQLite (los consumidores solo comparan el tipo). */
export class DatabaseError extends Error {
  readonly code: string | undefined;
  readonly constraint: string | undefined;
  constructor(message: string, source: PgErrorLike) {
    super(message, { cause: source });
    this.name = 'DatabaseError';
    this.code = source.code;
    this.constraint = source.constraint;
  }
}

export function translateError(err: unknown): unknown {
  const e = err as PgErrorLike;
  if (!e || typeof e !== 'object' || typeof e.code !== 'string') return err;
  switch (e.code) {
    case '23505': return new DatabaseError(`UNIQUE constraint failed: ${e.constraint ?? e.message}`, e);
    case '23503': return new DatabaseError(`FOREIGN KEY constraint failed${e.constraint ? ` (${e.constraint})` : ''}`, e);
    case '23514': return new DatabaseError(`CHECK constraint failed: ${e.constraint ?? e.message}`, e);
    case '23502': return new DatabaseError(`NOT NULL constraint failed: ${e.message}`, e);
    case '22P02': case '22007': case '22008': case '22003': case '22001': return new DatabaseError(`Valor no válido: ${e.message}`, e);
    case 'P0001': return new DatabaseError(e.message, e); // triggers de inmutabilidad: mensaje propio en español
    default: return err;
  }
}

export class PostgresRepository implements Repository, AccountsStore, BillingStore, PrivacyStore, BetaStore, SalesStore, SmartImportStore, ScheduledReportsStore, DepositsStore, LocationsStore, SupplierDirectoryStore, SupplierDirectoryAdminStore {
  private readonly pool: PgPool;
  private readonly ctx = new AsyncLocalStorage<PgClient>();
  private version = 0;

  constructor(pool: PgPool) {
    this.pool = pool;
  }

  /** Versión del esquema que verificó el arranque (las migraciones las gestiona migrate()). */
  setSchemaVersion(v: number): void {
    this.version = v;
  }
  schemaVersion(): number {
    return this.version;
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  /**
   * Ejecuta fn en una transacción con el contexto de empresa fijado (set_config local a la transacción:
   * nunca se filtra a otra petición que reutilice la conexión). Si ya hay transacción, cambia el contexto
   * y lo restaura al salir.
   */
  private async withPgContext<T>(
    ctx: { tenantId: string | null; userId?: string | null; invitationTokenHash?: string | null; stripeCustomerId?: string | null; trialEmailHash?: string | null },
    fn: () => Promise<T>,
  ): Promise<T> {
    const existing = this.ctx.getStore();
    if (existing) {
      const prev = (await existing.query(
        `SELECT current_setting('app.tenant_id', true) AS t, current_setting('app.user_id', true) AS u,
                current_setting('app.invitation_token_hash', true) AS i,
                current_setting('app.stripe_customer_id', true) AS sc,
                current_setting('app.trial_email_hash', true) AS th`,
      )).rows[0] as Row;
      const apply = async (c: { tenantId: string | null; userId?: string | null; invitationTokenHash?: string | null; stripeCustomerId?: string | null; trialEmailHash?: string | null }): Promise<void> => {
        await existing.query(
          `SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true),
                  set_config('app.invitation_token_hash', $3, true),
                  set_config('app.stripe_customer_id', $4, true),
                  set_config('app.trial_email_hash', $5, true)`,
          [c.tenantId ?? '', c.userId ?? '', c.invitationTokenHash ?? '', c.stripeCustomerId ?? '', c.trialEmailHash ?? ''],
        );
      };
      await apply(ctx);
      try {
        return await fn();
      } finally {
        await apply({ tenantId: (prev.t as string) || null, userId: (prev.u as string) || null, invitationTokenHash: (prev.i as string) || null, stripeCustomerId: (prev.sc as string) || null, trialEmailHash: (prev.th as string) || null });
      }
    }
    const client = await this.pool.connect();
    let destroy = false;
    try {
      await client.query('BEGIN');
      await client.query(
        `SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true),
                set_config('app.invitation_token_hash', $3, true),
                set_config('app.stripe_customer_id', $4, true),
                set_config('app.trial_email_hash', $5, true)`,
        [ctx.tenantId ?? '', ctx.userId ?? '', ctx.invitationTokenHash ?? '', ctx.stripeCustomerId ?? '', ctx.trialEmailHash ?? ''],
      );
      const result = await this.ctx.run(client, fn);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch { destroy = true; }
      throw translateError(err);
    } finally {
      client.release(destroy);
    }
  }

  /** Consulta de datos de empresa: exige contexto de tenant (explícito o empresa histórica fuera de modo estricto). */
  private async q(text: string, params: unknown[] = []): Promise<Row[]> {
    try {
      if (this.ctx.getStore()) return (await this.ctx.getStore()!.query(text, params)).rows;
      const ctx = tenantContext();
      return await this.withPgContext({ tenantId: ctx.tenantId, userId: ctx.userId }, async () =>
        (await this.ctx.getStore()!.query(text, params)).rows);
    } catch (err) {
      throw translateError(err);
    }
  }

  /** Consulta global de identidad (users/sessions): la autenticación ocurre antes de elegir empresa. */
  private async qg(text: string, params: unknown[] = []): Promise<Row[]> {
    try {
      const client = this.ctx.getStore();
      const r = await (client ?? this.pool).query(text, params);
      return r.rows;
    } catch (err) {
      throw translateError(err);
    }
  }

  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    if (this.ctx.getStore()) return fn(); // re-entrante: se une a la transacción en curso
    const ctx = tenantContext();
    return this.withPgContext({ tenantId: ctx.tenantId, userId: ctx.userId }, async () => {
      // Candado por empresa: serializa las escrituras de un tenant sin bloquear a los demás.
      await this.ctx.getStore()!.query('SELECT pg_advisory_xact_lock($1::int, hashtext($2))', [TX_LOCK_KEY, ctx.tenantId]);
      return fn();
    });
  }

  // ───── Ingredientes ─────

  private static toIngredient(r: Row): Ingredient {
    return {
      id: s(r.id), name: s(r.name), category: s(r.category), supplier: sn(r.supplier), supplierId: sn(r.supplier_id),
      purchasePrice: s(r.purchase_price), purchaseQuantity: s(r.purchase_quantity), purchaseUnit: s(r.purchase_unit) as UnitCode,
      consumptionUnit: s(r.consumption_unit) as UnitCode, wastePct: s(r.waste_pct), priceUpdatedAt: s(r.price_updated_at),
      stockBase: s(r.stock_base), minStockBase: s(r.min_stock_base), isDemo: b(r.is_demo), createdAt: s(r.created_at), updatedAt: s(r.updated_at),
    };
  }

  async listIngredients(): Promise<Ingredient[]> {
    return (await this.q(`SELECT ${ING_COLS} FROM ingredients WHERE tenant_id = brandium_current_tenant() ORDER BY lower(name), name, id`)).map(PostgresRepository.toIngredient);
  }

  async getIngredient(id: string): Promise<Ingredient | null> {
    if (!isUuid(id)) return null;
    const r = await this.q(`SELECT ${ING_COLS} FROM ingredients WHERE id = $1::uuid AND tenant_id = brandium_current_tenant()`, [id]);
    return r[0] ? PostgresRepository.toIngredient(r[0]) : null;
  }

  async createIngredient(i: Ingredient): Promise<void> {
    await this.transaction(async () => {
      await this.q(
        `INSERT INTO ingredients (tenant_id, id, name, category, supplier, supplier_id, purchase_price, purchase_quantity, purchase_unit,
           consumption_unit, waste_pct, price_updated_at, stock_base, min_stock_base, is_demo, created_at, updated_at)
         VALUES (brandium_current_tenant(),$1::uuid,$2,$3,$4,$5::uuid,$6::numeric,$7::numeric,$8,$9,$10::numeric,$11::timestamptz,$12::numeric,$13::numeric,$14::boolean,$15::timestamptz,$16::timestamptz)`,
        [i.id, i.name, i.category, i.supplier, i.supplierId, i.purchasePrice, i.purchaseQuantity, i.purchaseUnit, i.consumptionUnit,
          i.wastePct, i.priceUpdatedAt, i.stockBase, i.minStockBase, i.isDemo, i.createdAt, i.updatedAt],
      );
      // Stock por local: las existencias/mínimo de partida viven en el principal.
      const primary = await this.ensurePrimaryLocationId(i.createdAt);
      if (primary) {
        await this.q(
          `INSERT INTO ingredient_location_stock (tenant_id, ingredient_id, location_id, stock_base, min_stock_base, created_at, updated_at)
           VALUES (brandium_current_tenant(),$1::uuid,$2::uuid,$3::numeric,$4::numeric,$5::timestamptz,$6::timestamptz)
           ON CONFLICT (tenant_id, ingredient_id, location_id) DO NOTHING`,
          [i.id, primary, i.stockBase, i.minStockBase, i.createdAt, i.updatedAt],
        );
      }
    });
  }

  async updateIngredient(i: Ingredient): Promise<boolean> {
    if (!isUuid(i.id)) return false;
    const r = await this.q(
      `UPDATE ingredients SET name=$1, category=$2, supplier=$3, supplier_id=$4::uuid, purchase_price=$5::numeric,
         purchase_quantity=$6::numeric, purchase_unit=$7, consumption_unit=$8, waste_pct=$9::numeric,
         price_updated_at=$10::timestamptz, is_demo=$11::boolean, updated_at=$12::timestamptz
       WHERE id=$13::uuid AND tenant_id = brandium_current_tenant() RETURNING id`,
      [i.name, i.category, i.supplier, i.supplierId, i.purchasePrice, i.purchaseQuantity, i.purchaseUnit, i.consumptionUnit,
        i.wastePct, i.priceUpdatedAt, i.isDemo, i.updatedAt, i.id],
    );
    return r.length > 0;
  }

  async deleteIngredient(id: string): Promise<boolean> {
    if (!isUuid(id)) return false;
    return (await this.q('DELETE FROM ingredients WHERE id = $1::uuid AND tenant_id = brandium_current_tenant() RETURNING id', [id])).length > 0;
  }

  // ───── Histórico de precios ─────

  private static toEntry(r: Row): PriceHistoryEntry {
    return {
      id: s(r.id), ingredientId: s(r.ingredient_id), purchasePrice: s(r.purchase_price), purchaseQuantity: s(r.purchase_quantity),
      purchaseUnit: s(r.purchase_unit) as UnitCode, wastePct: s(r.waste_pct), consumptionUnit: s(r.consumption_unit) as UnitCode,
      recordedAt: s(r.recorded_at), source: s(r.source) as PriceHistoryEntry['source'], purchaseId: sn(r.purchase_id),
    };
  }

  async listPriceHistory(ingredientId: string): Promise<PriceHistoryEntry[]> {
    if (!isUuid(ingredientId)) return [];
    return (await this.q(`SELECT ${HIST_COLS} FROM ingredient_price_history WHERE ingredient_id = $1::uuid AND tenant_id = brandium_current_tenant() ORDER BY recorded_at, seq`, [ingredientId]))
      .map(PostgresRepository.toEntry);
  }

  async listAllPriceHistory(): Promise<PriceHistoryEntry[]> {
    return (await this.q(`SELECT ${HIST_COLS} FROM ingredient_price_history WHERE tenant_id = brandium_current_tenant() ORDER BY ingredient_id, recorded_at, seq`)).map(PostgresRepository.toEntry);
  }

  async addPriceHistory(e: PriceHistoryEntry): Promise<void> {
    await this.q(
      `INSERT INTO ingredient_price_history (tenant_id, id, ingredient_id, purchase_price, purchase_quantity, purchase_unit, waste_pct,
         consumption_unit, recorded_at, source, purchase_id)
       VALUES (brandium_current_tenant(),$1::uuid,$2::uuid,$3::numeric,$4::numeric,$5,$6::numeric,$7,$8::timestamptz,$9,$10::uuid)`,
      [e.id, e.ingredientId, e.purchasePrice, e.purchaseQuantity, e.purchaseUnit, e.wastePct, e.consumptionUnit, e.recordedAt, e.source, e.purchaseId],
    );
  }

  // ───── Recetas ─────

  private static toRecipe(r: Row, lines: RecipeLine[]): Recipe {
    return {
      id: s(r.id), name: s(r.name), description: s(r.description), category: s(r.category), servings: n(r.servings),
      vatRatePct: s(r.vat_rate_pct), sellingPriceGross: sn(r.selling_price_gross), targetFoodCostPct: s(r.target_food_cost_pct),
      lines, isDemo: b(r.is_demo), createdAt: s(r.created_at), updatedAt: s(r.updated_at),
    };
  }

  private async withLines(rows: Row[]): Promise<Recipe[]> {
    if (rows.length === 0) return [];
    const lines = await this.q(
      `SELECT recipe_id::text AS recipe_id, ingredient_id::text AS ingredient_id, quantity::text AS quantity, unit
         FROM recipe_lines WHERE tenant_id = brandium_current_tenant() AND recipe_id = ANY($1::uuid[]) ORDER BY recipe_id, position`,
      [`{${rows.map((r) => s(r.id)).join(',')}}`],
    );
    const by = new Map<string, RecipeLine[]>();
    for (const l of lines) {
      const list = by.get(s(l.recipe_id)) ?? [];
      list.push({ ingredientId: s(l.ingredient_id), quantity: s(l.quantity), unit: s(l.unit) as UnitCode });
      by.set(s(l.recipe_id), list);
    }
    return rows.map((r) => PostgresRepository.toRecipe(r, by.get(s(r.id)) ?? []));
  }

  async listRecipes(): Promise<Recipe[]> {
    return this.withLines(await this.q(`SELECT ${REC_COLS} FROM recipes WHERE tenant_id = brandium_current_tenant() ORDER BY lower(name), name, id`));
  }

  async getRecipe(id: string): Promise<Recipe | null> {
    if (!isUuid(id)) return null;
    return (await this.withLines(await this.q(`SELECT ${REC_COLS} FROM recipes WHERE id = $1::uuid AND tenant_id = brandium_current_tenant()`, [id])))[0] ?? null;
  }

  async recipesUsingIngredient(ingredientId: string): Promise<Recipe[]> {
    if (!isUuid(ingredientId)) return [];
    return this.withLines(await this.q(
      `SELECT ${REC_COLS} FROM recipes WHERE tenant_id = brandium_current_tenant() AND id IN (SELECT recipe_id FROM recipe_lines WHERE tenant_id = brandium_current_tenant() AND ingredient_id = $1::uuid)
       ORDER BY lower(name), name, id`, [ingredientId]));
  }

  private async writeLines(r: Recipe): Promise<void> {
    await this.q('DELETE FROM recipe_lines WHERE recipe_id = $1::uuid AND tenant_id = brandium_current_tenant()', [r.id]);
    if (r.lines.length === 0) return;
    const payload = JSON.stringify(r.lines.map((l, position) => ({ position, ingredient_id: l.ingredientId, quantity: l.quantity, unit: l.unit })));
    await this.q(
      `INSERT INTO recipe_lines (tenant_id, recipe_id, position, ingredient_id, quantity, unit)
       SELECT brandium_current_tenant(), $1::uuid, x.position, x.ingredient_id, x.quantity, x.unit
         FROM jsonb_to_recordset($2::jsonb) AS x(position int, ingredient_id uuid, quantity numeric, unit text)`,
      [r.id, payload],
    );
  }

  async createRecipe(r: Recipe): Promise<void> {
    await this.transaction(async () => {
      await this.q(
        `INSERT INTO recipes (tenant_id, id, name, description, category, servings, vat_rate_pct, selling_price_gross, target_food_cost_pct,
           is_demo, created_at, updated_at)
         VALUES (brandium_current_tenant(),$1::uuid,$2,$3,$4,$5::int,$6::numeric,$7::numeric,$8::numeric,$9::boolean,$10::timestamptz,$11::timestamptz)`,
        [r.id, r.name, r.description, r.category, r.servings, r.vatRatePct, r.sellingPriceGross, r.targetFoodCostPct, r.isDemo, r.createdAt, r.updatedAt],
      );
      await this.writeLines(r);
    });
  }

  async updateRecipe(r: Recipe): Promise<boolean> {
    if (!isUuid(r.id)) return false;
    return this.transaction(async () => {
      const done = await this.q(
        `UPDATE recipes SET name=$1, description=$2, category=$3, servings=$4::int, vat_rate_pct=$5::numeric,
           selling_price_gross=$6::numeric, target_food_cost_pct=$7::numeric, is_demo=$8::boolean, updated_at=$9::timestamptz
         WHERE id=$10::uuid AND tenant_id = brandium_current_tenant() RETURNING id`,
        [r.name, r.description, r.category, r.servings, r.vatRatePct, r.sellingPriceGross, r.targetFoodCostPct, r.isDemo, r.updatedAt, r.id],
      );
      if (done.length === 0) return false;
      await this.writeLines(r);
      return true;
    });
  }

  async deleteRecipe(id: string): Promise<boolean> {
    if (!isUuid(id)) return false;
    return (await this.q('DELETE FROM recipes WHERE id = $1::uuid AND tenant_id = brandium_current_tenant() RETURNING id', [id])).length > 0;
  }

  // ───── Existencias por local (0013, RLS + FORCE) ─────

  /** Principal de la empresa activa, creándolo si aún no existe. */
  private async ensurePrimaryLocationId(stamp: string): Promise<string | null> {
    const found = await this.q(
      'SELECT id::text AS id FROM locations WHERE tenant_id = brandium_current_tenant() AND is_primary LIMIT 1');
    if (found[0]) return s(found[0].id);
    const tenant = await this.q('SELECT name FROM tenants WHERE id = brandium_current_tenant() LIMIT 1');
    if (!tenant[0]) return null;
    await this.q(
      `INSERT INTO locations (id, tenant_id, name, address, is_primary, active, created_at, updated_at)
       VALUES ($1::uuid, brandium_current_tenant(), $2, NULL, TRUE, TRUE, $3::timestamptz, $3::timestamptz)
       ON CONFLICT (id) DO NOTHING`,
      [randomUUID(), s(tenant[0].name) || 'Local principal', stamp],
    );
    const again = await this.q(
      'SELECT id::text AS id FROM locations WHERE tenant_id = brandium_current_tenant() AND is_primary LIMIT 1');
    return again[0] ? s(again[0].id) : null;
  }

  private static toLocationStock(r: Row): IngredientLocationStock {
    return {
      ingredientId: s(r.ingredient_id), locationId: s(r.location_id),
      stockBase: s(r.stock_base), minStockBase: s(r.min_stock_base), updatedAt: s(r.updated_at),
    };
  }
  private static readonly LOC_STOCK_COLS = `ingredient_id::text AS ingredient_id, location_id::text AS location_id,
    stock_base::text AS stock_base, min_stock_base::text AS min_stock_base,
    ${TS('updated_at')} AS updated_at`;

  async listLocationStock(filter: { ingredientId?: string; locationId?: string } = {}): Promise<IngredientLocationStock[]> {
    const where = ['tenant_id = brandium_current_tenant()'];
    const args: unknown[] = [];
    if (filter.ingredientId) {
      if (!isUuid(filter.ingredientId)) return [];
      args.push(filter.ingredientId); where.push(`ingredient_id = $${args.length}::uuid`);
    }
    if (filter.locationId) {
      if (!isUuid(filter.locationId)) return [];
      args.push(filter.locationId); where.push(`location_id = $${args.length}::uuid`);
    }
    const rows = await this.q(
      `SELECT ${PostgresRepository.LOC_STOCK_COLS} FROM ingredient_location_stock
        WHERE ${where.join(' AND ')} ORDER BY ingredient_id, location_id`, args);
    return rows.map(PostgresRepository.toLocationStock);
  }

  async getLocationStock(ingredientId: string, locationId: string | null): Promise<IngredientLocationStock | null> {
    if (!isUuid(ingredientId)) return null;
    if (locationId !== null && !isUuid(locationId)) return null;
    const rows = await this.q(
      `SELECT ${PostgresRepository.LOC_STOCK_COLS} FROM ingredient_location_stock
        WHERE tenant_id = brandium_current_tenant() AND ingredient_id = $1::uuid
          AND location_id = COALESCE($2::uuid,
            (SELECT id FROM locations WHERE tenant_id = brandium_current_tenant() AND is_primary))`,
      [ingredientId, locationId]);
    return rows[0] ? PostgresRepository.toLocationStock(rows[0]) : null;
  }

  private async upsertLocationStock(
    ingredientId: string, locationId: string | null,
    patch: { stockBase?: string; minStockBase?: string }, updatedAt: string,
  ): Promise<boolean> {
    if (!isUuid(ingredientId)) return false;
    if (locationId !== null && !isUuid(locationId)) return false;
    return this.transaction(async () => {
      const ing = await this.q(
        'SELECT id FROM ingredients WHERE id = $1::uuid AND tenant_id = brandium_current_tenant()', [ingredientId]);
      if (ing.length === 0) return false;
      const loc = locationId ?? await this.ensurePrimaryLocationId(updatedAt);
      if (!loc) return false;
      const locRow = await this.q(
        'SELECT id FROM locations WHERE id = $1::uuid AND tenant_id = brandium_current_tenant()', [loc]);
      if (locRow.length === 0) return false;
      await this.q(
        `INSERT INTO ingredient_location_stock (tenant_id, ingredient_id, location_id, stock_base, min_stock_base, created_at, updated_at)
         VALUES (brandium_current_tenant(),$1::uuid,$2::uuid,COALESCE($3::numeric,0),COALESCE($4::numeric,0),$5::timestamptz,$5::timestamptz)
         ON CONFLICT (tenant_id, ingredient_id, location_id) DO UPDATE SET
           stock_base = COALESCE($3::numeric, ingredient_location_stock.stock_base),
           min_stock_base = COALESCE($4::numeric, ingredient_location_stock.min_stock_base),
           updated_at = $5::timestamptz`,
        [ingredientId, loc, patch.stockBase ?? null, patch.minStockBase ?? null, updatedAt],
      );
      // Totales exactos en ingredients (SUM de NUMERIC, sin float).
      await this.q(
        `UPDATE ingredients SET
           stock_base = (SELECT COALESCE(SUM(stock_base),0) FROM ingredient_location_stock
                          WHERE tenant_id = brandium_current_tenant() AND ingredient_id = $1::uuid),
           min_stock_base = (SELECT COALESCE(SUM(min_stock_base),0) FROM ingredient_location_stock
                          WHERE tenant_id = brandium_current_tenant() AND ingredient_id = $1::uuid),
           updated_at = $2::timestamptz
         WHERE id = $1::uuid AND tenant_id = brandium_current_tenant()`,
        [ingredientId, updatedAt],
      );
      return true;
    });
  }

  async setLocationStock(ingredientId: string, locationId: string | null, stockBase: string, updatedAt: string): Promise<boolean> {
    return this.upsertLocationStock(ingredientId, locationId, { stockBase }, updatedAt);
  }

  async setLocationMinStock(ingredientId: string, locationId: string | null, minStockBase: string, updatedAt: string): Promise<boolean> {
    return this.upsertLocationStock(ingredientId, locationId, { minStockBase }, updatedAt);
  }

  async setIngredientStock(id: string, stockBase: string, updatedAt: string): Promise<boolean> {
    return this.setLocationStock(id, null, stockBase, updatedAt);
  }

  async ingredientDependencies(id: string): Promise<{ purchaseLines: number; movements: number }> {
    if (!isUuid(id)) return { purchaseLines: 0, movements: 0 };
    const r = (await this.q(
      `SELECT (SELECT count(*) FROM purchase_lines WHERE tenant_id = brandium_current_tenant() AND ingredient_id = $1::uuid)::int AS pl,
              (SELECT count(*) FROM inventory_movements WHERE tenant_id = brandium_current_tenant() AND ingredient_id = $1::uuid)::int AS mv`, [id]))[0]!;
    return { purchaseLines: n(r.pl), movements: n(r.mv) };
  }

  // ───── Proveedores ─────

  private static toSupplier(r: Row): Supplier {
    return {
      id: s(r.id), name: s(r.name), taxId: sn(r.tax_id), contactName: sn(r.contact_name), phone: sn(r.phone), email: sn(r.email),
      address: sn(r.address), notes: s(r.notes), active: b(r.active),
      directoryEntryId: sn(r.directory_entry_id), createdAt: s(r.created_at), updatedAt: s(r.updated_at),
    };
  }

  async listSuppliers(): Promise<Supplier[]> {
    return (await this.q(`SELECT ${SUP_COLS} FROM suppliers WHERE tenant_id = brandium_current_tenant() ORDER BY lower(name), name, id`)).map(PostgresRepository.toSupplier);
  }
  async getSupplier(id: string): Promise<Supplier | null> {
    if (!isUuid(id)) return null;
    const r = await this.q(`SELECT ${SUP_COLS} FROM suppliers WHERE id = $1::uuid AND tenant_id = brandium_current_tenant()`, [id]);
    return r[0] ? PostgresRepository.toSupplier(r[0]) : null;
  }
  async findSupplierByName(name: string): Promise<Supplier | null> {
    const r = await this.q(`SELECT ${SUP_COLS} FROM suppliers WHERE lower(name) = lower($1) AND tenant_id = brandium_current_tenant() LIMIT 1`, [name]);
    return r[0] ? PostgresRepository.toSupplier(r[0]) : null;
  }
  async createSupplier(x: Supplier): Promise<void> {
    await this.q(
      `INSERT INTO suppliers (tenant_id, id, name, tax_id, contact_name, phone, email, address, notes, active, directory_entry_id, created_at, updated_at)
       VALUES (brandium_current_tenant(),$1::uuid,$2,$3,$4,$5,$6,$7,$8,$9::boolean,$12::uuid,$10::timestamptz,$11::timestamptz)`,
      [x.id, x.name, x.taxId, x.contactName, x.phone, x.email, x.address, x.notes, x.active, x.createdAt, x.updatedAt,
        isUuid(x.directoryEntryId) ? x.directoryEntryId : null],
    );
  }
  async updateSupplier(x: Supplier): Promise<boolean> {
    if (!isUuid(x.id)) return false;
    const r = await this.q(
      `UPDATE suppliers SET name=$1, tax_id=$2, contact_name=$3, phone=$4, email=$5, address=$6, notes=$7, active=$8::boolean,
         directory_entry_id=$11::uuid, updated_at=$9::timestamptz WHERE id=$10::uuid AND tenant_id = brandium_current_tenant() RETURNING id`,
      [x.name, x.taxId, x.contactName, x.phone, x.email, x.address, x.notes, x.active, x.updatedAt, x.id,
        isUuid(x.directoryEntryId) ? x.directoryEntryId : null],
    );
    return r.length > 0;
  }
  async deleteSupplier(id: string): Promise<boolean> {
    if (!isUuid(id)) return false;
    return (await this.q('DELETE FROM suppliers WHERE id = $1::uuid AND tenant_id = brandium_current_tenant() RETURNING id', [id])).length > 0;
  }
  async supplierDependencies(id: string): Promise<{ ingredients: number; purchases: number; deposits: number }> {
    if (!isUuid(id)) return { ingredients: 0, purchases: 0, deposits: 0 };
    const r = (await this.q(
      `SELECT (SELECT count(*) FROM ingredients WHERE tenant_id = brandium_current_tenant() AND supplier_id = $1::uuid)::int AS i,
              (SELECT count(*) FROM purchases WHERE tenant_id = brandium_current_tenant() AND supplier_id = $1::uuid)::int AS p,
              (SELECT count(*) FROM deposits WHERE tenant_id = brandium_current_tenant() AND supplier_id = $1::uuid)::int AS d`, [id]))[0]!;
    return { ingredients: n(r.i), purchases: n(r.p), deposits: n(r.d) };
  }

  // ───── Movimientos (libro inmutable) ─────

  private static toMovement(r: Row): InventoryMovement {
    return {
      id: s(r.id), locationId: sn(r.location_id), ingredientId: s(r.ingredient_id), type: s(r.type) as MovementType, quantityBase: s(r.quantity_base),
      quantity: s(r.quantity), unit: s(r.unit) as UnitCode, stockBeforeBase: s(r.stock_before_base), stockAfterBase: s(r.stock_after_base),
      reason: sn(r.reason), purchaseId: sn(r.purchase_id), idempotencyKey: sn(r.idempotency_key), negativeAuthorized: b(r.negative_authorized),
      negativeReason: sn(r.negative_reason), actor: sn(r.actor), createdAt: s(r.created_at),
    };
  }

  async addMovement(m: InventoryMovement): Promise<void> {
    await this.q(
      `INSERT INTO inventory_movements (tenant_id, id, location_id, ingredient_id, type, quantity_base, quantity, unit, stock_before_base, stock_after_base,
         reason, purchase_id, idempotency_key, negative_authorized, negative_reason, actor, created_at)
       VALUES (brandium_current_tenant(),$1::uuid,COALESCE($16::uuid, (SELECT id FROM locations WHERE tenant_id = brandium_current_tenant() AND is_primary)),$2::uuid,$3,$4::numeric,$5::numeric,$6,$7::numeric,$8::numeric,$9,$10::uuid,$11,$12::boolean,$13,$14,$15::timestamptz)`,
      [m.id, m.ingredientId, m.type, m.quantityBase, m.quantity, m.unit, m.stockBeforeBase, m.stockAfterBase, m.reason, m.purchaseId,
        m.idempotencyKey, m.negativeAuthorized, m.negativeReason, m.actor, m.createdAt, isUuid(m.locationId) ? m.locationId : null],
    );
  }

  async listMovements(filter: { ingredientId?: string; purchaseId?: string; locationId?: string; limit?: number } = {}): Promise<InventoryMovement[]> {
    const where: string[] = ['tenant_id = brandium_current_tenant()'];
    const args: unknown[] = [];
    const arg = (v: unknown, cast: string): string => { args.push(v); return `$${args.length}::${cast}`; };
    if (filter.ingredientId) { if (!isUuid(filter.ingredientId)) return []; where.push(`ingredient_id = ${arg(filter.ingredientId, 'uuid')}`); }
    if (filter.purchaseId) { if (!isUuid(filter.purchaseId)) return []; where.push(`purchase_id = ${arg(filter.purchaseId, 'uuid')}`); }
    if (filter.locationId) { if (!isUuid(filter.locationId)) return []; where.push(`location_id = ${arg(filter.locationId, 'uuid')}`); }
    let sql = `SELECT ${MOV_COLS} FROM inventory_movements`;
    if (where.length) sql += ` WHERE ${where.join(' AND ')}`;
    sql += ' ORDER BY created_at DESC, seq DESC';
    if (filter.limit) sql += ` LIMIT ${arg(filter.limit, 'int')}`;
    return (await this.q(sql, args)).map(PostgresRepository.toMovement);
  }

  async findMovementByKey(key: string): Promise<InventoryMovement | null> {
    const r = await this.q(`SELECT ${MOV_COLS} FROM inventory_movements WHERE idempotency_key = $1 AND tenant_id = brandium_current_tenant()`, [key]);
    return r[0] ? PostgresRepository.toMovement(r[0]) : null;
  }

  // ───── Compras ─────

  private async purchasesWithLines(rows: Row[]): Promise<Purchase[]> {
    if (rows.length === 0) return [];
    const lines = await this.q(
      `SELECT purchase_id::text AS purchase_id, ingredient_id::text AS ingredient_id, quantity::text AS quantity, unit,
              unit_price::text AS unit_price, discount_pct::text AS discount_pct, vat_pct::text AS vat_pct
         FROM purchase_lines WHERE tenant_id = brandium_current_tenant() AND purchase_id = ANY($1::uuid[]) ORDER BY purchase_id, position`,
      [`{${rows.map((r) => s(r.id)).join(',')}}`],
    );
    const by = new Map<string, PurchaseLineInput[]>();
    for (const l of lines) {
      const list = by.get(s(l.purchase_id)) ?? [];
      list.push({ ingredientId: s(l.ingredient_id), quantity: s(l.quantity), unit: s(l.unit) as UnitCode, unitPrice: s(l.unit_price), discountPct: s(l.discount_pct), vatPct: s(l.vat_pct) });
      by.set(s(l.purchase_id), list);
    }
    return rows.map((r) => ({
      id: s(r.id), locationId: sn(r.location_id), supplierId: s(r.supplier_id), date: s(r.date), documentNumber: sn(r.document_number), notes: s(r.notes),
      lines: by.get(s(r.id)) ?? [], status: s(r.status) as PurchaseStatus, receivedAt: sn(r.received_at), voidedAt: sn(r.voided_at),
      voidReason: sn(r.void_reason), idempotencyKey: sn(r.idempotency_key), createdAt: s(r.created_at), updatedAt: s(r.updated_at),
    }));
  }

  async listPurchases(): Promise<Purchase[]> {
    return this.purchasesWithLines(await this.q(`SELECT ${PUR_COLS} FROM purchases WHERE tenant_id = brandium_current_tenant() ORDER BY date DESC, created_at DESC, seq DESC`));
  }
  async getPurchase(id: string): Promise<Purchase | null> {
    if (!isUuid(id)) return null;
    return (await this.purchasesWithLines(await this.q(`SELECT ${PUR_COLS} FROM purchases WHERE id = $1::uuid AND tenant_id = brandium_current_tenant()`, [id])))[0] ?? null;
  }
  async findPurchaseByKey(key: string): Promise<Purchase | null> {
    return (await this.purchasesWithLines(await this.q(`SELECT ${PUR_COLS} FROM purchases WHERE idempotency_key = $1 AND tenant_id = brandium_current_tenant()`, [key])))[0] ?? null;
  }
  async findPurchaseByDocument(supplierId: string, documentNumber: string, excludeId?: string): Promise<Purchase | null> {
    if (!isUuid(supplierId)) return null;
    const exclude = excludeId && isUuid(excludeId) ? excludeId : null;
    return (await this.purchasesWithLines(await this.q(
      `SELECT ${PUR_COLS} FROM purchases WHERE supplier_id = $1::uuid AND lower(document_number) = lower($2)
         AND status <> 'voided' AND ($3::uuid IS NULL OR id <> $3::uuid) LIMIT 1`,
      [supplierId, documentNumber, exclude],
    )))[0] ?? null;
  }

  private async writePurchaseLines(p: Purchase): Promise<void> {
    await this.q('DELETE FROM purchase_lines WHERE purchase_id = $1::uuid AND tenant_id = brandium_current_tenant()', [p.id]);
    if (p.lines.length === 0) return;
    const payload = JSON.stringify(p.lines.map((l, position) => ({
      position, ingredient_id: l.ingredientId, quantity: l.quantity, unit: l.unit, unit_price: l.unitPrice, discount_pct: l.discountPct, vat_pct: l.vatPct,
    })));
    await this.q(
      `INSERT INTO purchase_lines (tenant_id, purchase_id, position, ingredient_id, quantity, unit, unit_price, discount_pct, vat_pct)
       SELECT brandium_current_tenant(), $1::uuid, x.position, x.ingredient_id, x.quantity, x.unit, x.unit_price, x.discount_pct, x.vat_pct
         FROM jsonb_to_recordset($2::jsonb) AS x(position int, ingredient_id uuid, quantity numeric, unit text, unit_price numeric, discount_pct numeric, vat_pct numeric)`,
      [p.id, payload],
    );
  }

  async createPurchase(p: Purchase): Promise<void> {
    await this.transaction(async () => {
      await this.q(
        `INSERT INTO purchases (tenant_id, id, location_id, supplier_id, date, document_number, notes, status, received_at, voided_at, void_reason,
           idempotency_key, created_at, updated_at)
         VALUES (brandium_current_tenant(),$1::uuid,COALESCE($13::uuid, (SELECT id FROM locations WHERE tenant_id = brandium_current_tenant() AND is_primary)),$2::uuid,$3::date,$4,$5,$6,$7::timestamptz,$8::timestamptz,$9,$10,$11::timestamptz,$12::timestamptz)`,
        [p.id, p.supplierId, p.date, p.documentNumber, p.notes, p.status, p.receivedAt, p.voidedAt, p.voidReason, p.idempotencyKey, p.createdAt, p.updatedAt, isUuid(p.locationId) ? p.locationId : null],
      );
      await this.writePurchaseLines(p);
    });
  }

  async updatePurchase(p: Purchase): Promise<boolean> {
    if (!isUuid(p.id)) return false;
    return this.transaction(async () => {
      const done = await this.q(
        `UPDATE purchases SET location_id=COALESCE($11::uuid, location_id), supplier_id=$1::uuid, date=$2::date, document_number=$3, notes=$4, status=$5,
           received_at=$6::timestamptz, voided_at=$7::timestamptz, void_reason=$8, updated_at=$9::timestamptz
         WHERE id=$10::uuid AND tenant_id = brandium_current_tenant() RETURNING id`,
        [p.supplierId, p.date, p.documentNumber, p.notes, p.status, p.receivedAt, p.voidedAt, p.voidReason, p.updatedAt, p.id, isUuid(p.locationId) ? p.locationId : null],
      );
      if (done.length === 0) return false;
      await this.writePurchaseLines(p);
      return true;
    });
  }

  async deletePurchase(id: string): Promise<boolean> {
    if (!isUuid(id)) return false;
    return (await this.q('DELETE FROM purchases WHERE id = $1::uuid AND tenant_id = brandium_current_tenant() RETURNING id', [id])).length > 0;
  }

  // ───── Finanzas ─────

  private static toFinance(r: Row): FinanceEntry {
    return {
      id: s(r.id), locationId: sn(r.location_id), kind: s(r.kind) as FinanceEntry['kind'], date: s(r.date), category: s(r.category), description: s(r.description),
      net: s(r.net), vatPct: s(r.vat_pct), paymentMethod: sn(r.payment_method) as FinanceEntry['paymentMethod'], notes: s(r.notes),
      createdAt: s(r.created_at), updatedAt: s(r.updated_at),
    };
  }
  async listFinanceEntries(): Promise<FinanceEntry[]> {
    return (await this.q(`SELECT ${FIN_COLS} FROM finance_entries WHERE tenant_id = brandium_current_tenant() ORDER BY date DESC, created_at DESC, seq DESC`)).map(PostgresRepository.toFinance);
  }
  async getFinanceEntry(id: string): Promise<FinanceEntry | null> {
    if (!isUuid(id)) return null;
    const r = await this.q(`SELECT ${FIN_COLS} FROM finance_entries WHERE id = $1::uuid AND tenant_id = brandium_current_tenant()`, [id]);
    return r[0] ? PostgresRepository.toFinance(r[0]) : null;
  }
  async createFinanceEntry(e: FinanceEntry): Promise<void> {
    await this.q(
      `INSERT INTO finance_entries (tenant_id, id, location_id, kind, date, category, description, net, vat_pct, payment_method, notes, created_at, updated_at)
       VALUES (brandium_current_tenant(),$1::uuid,COALESCE($12::uuid, (SELECT id FROM locations WHERE tenant_id = brandium_current_tenant() AND is_primary)),$2,$3::date,$4,$5,$6::numeric,$7::numeric,$8,$9,$10::timestamptz,$11::timestamptz)`,
      [e.id, e.kind, e.date, e.category, e.description, e.net, e.vatPct, e.paymentMethod, e.notes, e.createdAt, e.updatedAt, isUuid(e.locationId) ? e.locationId : null],
    );
  }
  async updateFinanceEntry(e: FinanceEntry): Promise<boolean> {
    if (!isUuid(e.id)) return false;
    const r = await this.q(
      `UPDATE finance_entries SET location_id=COALESCE($11::uuid, location_id), kind=$1, date=$2::date, category=$3, description=$4, net=$5::numeric, vat_pct=$6::numeric,
         payment_method=$7, notes=$8, updated_at=$9::timestamptz WHERE id=$10::uuid AND tenant_id = brandium_current_tenant() RETURNING id`,
      [e.kind, e.date, e.category, e.description, e.net, e.vatPct, e.paymentMethod, e.notes, e.updatedAt, e.id, isUuid(e.locationId) ? e.locationId : null],
    );
    return r.length > 0;
  }
  async deleteFinanceEntry(id: string): Promise<boolean> {
    if (!isUuid(id)) return false;
    return (await this.q('DELETE FROM finance_entries WHERE id = $1::uuid AND tenant_id = brandium_current_tenant() RETURNING id', [id])).length > 0;
  }

  // ───── Datos de demostración ─────

  async hasDemoData(): Promise<boolean> {
    const r = await this.q('SELECT (EXISTS (SELECT 1 FROM recipes WHERE tenant_id = brandium_current_tenant() AND is_demo) OR EXISTS (SELECT 1 FROM ingredients WHERE tenant_id = brandium_current_tenant() AND is_demo))::int AS x');
    return b(r[0]?.x);
  }

  async deleteDemoData(): Promise<{ recipes: number; ingredients: number }> {
    return this.transaction(async () => {
      const recipes = (await this.q('DELETE FROM recipes WHERE tenant_id = brandium_current_tenant() AND is_demo RETURNING id')).length;
      // Un ingrediente demo usado en una receta, compra o movimiento del usuario se conserva (historia).
      const ingredients = (await this.q(
        `DELETE FROM ingredients i WHERE i.tenant_id = brandium_current_tenant() AND i.is_demo
           AND NOT EXISTS (SELECT 1 FROM recipe_lines x WHERE x.ingredient_id = i.id)
           AND NOT EXISTS (SELECT 1 FROM purchase_lines x WHERE x.ingredient_id = i.id)
           AND NOT EXISTS (SELECT 1 FROM inventory_movements x WHERE x.ingredient_id = i.id)
         RETURNING i.id`)).length;
      return { recipes, ingredients };
    });
  }

  // ───── Cuentas, sesiones, ajustes y registro ─────

  private static toUser(r: Row): UserRecord {
    return {
      id: s(r.id), email: s(r.email), name: s(r.name), role: s(r.role) as Role, passwordHash: s(r.password_hash), active: b(r.active), emailVerifiedAt: sn(r.email_verified_at),
      createdAt: s(r.created_at), updatedAt: s(r.updated_at), lastLoginAt: sn(r.last_login_at),
    };
  }
  async countUsers(): Promise<number> {
    return n((await this.qg('SELECT count(*)::int AS n FROM users'))[0]!.n);
  }
  async listUsers(): Promise<UserRecord[]> {
    // Solo los miembros de la empresa activa: nunca se exponen usuarios de otras empresas.
    return (await this.q(
      `SELECT u.id::text AS id, u.email, u.name, u.role, u.password_hash, u.active::int AS active,
              ${TS('u.email_verified_at')} AS email_verified_at,
              ${TS('u.created_at')} AS created_at, ${TS('u.updated_at')} AS updated_at, ${TS('u.last_login_at')} AS last_login_at
         FROM users u
         JOIN memberships m ON m.user_id = u.id AND m.tenant_id = brandium_current_tenant()
        ORDER BY u.active DESC, lower(u.name), u.name, u.id`,
    )).map(PostgresRepository.toUser);
  }
  async getUser(id: string): Promise<UserRecord | null> {
    if (!isUuid(id)) return null;
    const r = await this.qg(`SELECT ${USER_COLS} FROM users WHERE id = $1::uuid`, [id]);
    return r[0] ? PostgresRepository.toUser(r[0]) : null;
  }
  async findUserByEmail(email: string): Promise<UserRecord | null> {
    const r = await this.qg(`SELECT ${USER_COLS} FROM users WHERE lower(email) = lower($1) LIMIT 1`, [email]);
    return r[0] ? PostgresRepository.toUser(r[0]) : null;
  }
  async createUser(u: UserRecord, opts?: { skipMembership?: boolean }): Promise<void> {
    await this.qg(
      `INSERT INTO users (id, email, name, role, password_hash, active, email_verified_at, created_at, updated_at, last_login_at)
       VALUES ($1::uuid,$2,$3,$4,$5,$6::boolean,$7::timestamptz,$8::timestamptz,$9::timestamptz,$10::timestamptz)`,
      [u.id, u.email, u.name, u.role, u.passwordHash, u.active, u.emailVerifiedAt, u.createdAt, u.updatedAt, u.lastLoginAt],
    );
    if (opts?.skipMembership) return; // registro público: la membresía llega con su empresa/invitación
    // El alta se hace dentro de una empresa: el usuario queda como miembro de la empresa activa.
    const ctx = tenantContext();
    await this.upsertMembership({
      tenantId: ctx.tenantId, userId: u.id,
      role: u.role === 'owner' ? 'owner' : u.role === 'manager' ? 'manager' : 'employee',
      createdAt: u.createdAt, updatedAt: u.updatedAt,
    });
  }
  async updateUser(u: UserRecord): Promise<boolean> {
    if (!isUuid(u.id)) return false;
    const r = await this.qg(
      `UPDATE users SET email=$1, name=$2, role=$3, password_hash=$4, active=$5::boolean, email_verified_at=$6::timestamptz,
         updated_at=$7::timestamptz, last_login_at=$8::timestamptz WHERE id=$9::uuid RETURNING id`,
      [u.email, u.name, u.role, u.passwordHash, u.active, u.emailVerifiedAt, u.updatedAt, u.lastLoginAt, u.id],
    );
    return r.length > 0;
  }
  async countActiveOwners(): Promise<number> {
    return n((await this.q(
      `SELECT count(*)::int AS n FROM memberships m JOIN users u ON u.id = m.user_id
        WHERE m.tenant_id = brandium_current_tenant() AND m.role = 'owner' AND u.active`,
    ))[0]!.n);
  }

  async createSession(x: SessionRecord): Promise<void> {
    await this.qg('INSERT INTO sessions (id, user_id, active_tenant_id, created_at, expires_at, last_seen_at) VALUES ($1,$2::uuid,$3::uuid,$4::timestamptz,$5::timestamptz,$6::timestamptz)',
      [x.id, x.userId, x.activeTenantId ?? null, x.createdAt, x.expiresAt, x.lastSeenAt]);
  }
  async setSessionTenant(sessionId: string, tenantId: string | null): Promise<void> {
    await this.qg('UPDATE sessions SET active_tenant_id = $1::uuid WHERE id = $2', [tenantId, sessionId]);
  }
  async getSession(id: string): Promise<SessionRecord | null> {
    const r = await this.qg(
      `SELECT id, user_id::text AS user_id, active_tenant_id::text AS active_tenant_id, ${TS('created_at')} AS created_at, ${TS('expires_at')} AS expires_at, ${TS('last_seen_at')} AS last_seen_at
         FROM sessions WHERE id = $1`, [id]);
    const x = r[0];
    return x ? { id: s(x.id), userId: s(x.user_id), ...(sn(x.active_tenant_id) ? { activeTenantId: sn(x.active_tenant_id) } : {}), createdAt: s(x.created_at), expiresAt: s(x.expires_at), lastSeenAt: s(x.last_seen_at) } : null;
  }
  async touchSession(id: string, lastSeenAt: string, expiresAt: string): Promise<void> {
    await this.qg('UPDATE sessions SET last_seen_at = $1::timestamptz, expires_at = $2::timestamptz WHERE id = $3', [lastSeenAt, expiresAt, id]);
  }
  async deleteSession(id: string): Promise<void> {
    await this.qg('DELETE FROM sessions WHERE id = $1', [id]);
  }
  async deleteUserSessions(userId: string, exceptId?: string): Promise<void> {
    if (!isUuid(userId)) return;
    await this.qg('DELETE FROM sessions WHERE user_id = $1::uuid AND ($2::text IS NULL OR id <> $2::text)', [userId, exceptId ?? null]);
  }
  async deleteExpiredSessions(nowIso: string): Promise<void> {
    await this.qg('DELETE FROM sessions WHERE expires_at < $1::timestamptz', [nowIso]);
  }

  async listUserSessions(userId: string): Promise<SessionRecord[]> {
    if (!isUuid(userId)) return [];
    const rows = await this.qg(
      `SELECT id, user_id::text AS user_id, active_tenant_id::text AS active_tenant_id, ${TS('created_at')} AS created_at, ${TS('expires_at')} AS expires_at, ${TS('last_seen_at')} AS last_seen_at
         FROM sessions WHERE user_id = $1::uuid ORDER BY created_at DESC`, [userId]);
    return rows.map((x) => ({
      id: s(x.id), userId: s(x.user_id), ...(sn(x.active_tenant_id) ? { activeTenantId: sn(x.active_tenant_id) } : {}),
      createdAt: s(x.created_at), expiresAt: s(x.expires_at), lastSeenAt: s(x.last_seen_at),
    }));
  }

  // ───── Tokens de correo y límites persistentes (S3, identidad global sin RLS) ─────
  async createAuthToken(t: AuthTokenRecord): Promise<void> {
    await this.qg(
      `INSERT INTO auth_tokens (id, user_id, purpose, token_hash, expires_at, used_at, created_at)
       VALUES ($1::uuid,$2::uuid,$3,$4,$5::timestamptz,$6::timestamptz,$7::timestamptz)`,
      [t.id, t.userId, t.purpose, t.tokenHash, t.expiresAt, t.usedAt, t.createdAt],
    );
  }
  async getAuthTokenByHash(tokenHash: string): Promise<AuthTokenRecord | null> {
    const r = await this.qg(
      `SELECT id::text AS id, user_id::text AS user_id, purpose, token_hash, ${TS('expires_at')} AS expires_at,
              ${TS('used_at')} AS used_at, ${TS('created_at')} AS created_at
         FROM auth_tokens WHERE token_hash = $1`, [tokenHash]);
    const x = r[0];
    return x ? {
      id: s(x.id), userId: s(x.user_id), purpose: s(x.purpose) as AuthTokenPurpose, tokenHash: s(x.token_hash),
      expiresAt: s(x.expires_at), usedAt: sn(x.used_at), createdAt: s(x.created_at),
    } : null;
  }
  async consumeAuthToken(id: string, usedAt: string): Promise<boolean> {
    if (!isUuid(id)) return false;
    const r = await this.qg(
      'UPDATE auth_tokens SET used_at = $2::timestamptz WHERE id = $1::uuid AND used_at IS NULL RETURNING id',
      [id, usedAt]);
    return r.length > 0;
  }
  async invalidateAuthTokens(userId: string, purpose: AuthTokenPurpose, usedAt: string, exceptId?: string): Promise<void> {
    if (!isUuid(userId)) return;
    await this.qg(
      `UPDATE auth_tokens SET used_at = $3::timestamptz
        WHERE user_id = $1::uuid AND purpose = $2 AND used_at IS NULL AND ($4::uuid IS NULL OR id <> $4::uuid)`,
      [userId, purpose, usedAt, exceptId ?? null]);
  }
  async recordAuthEvent(keyHash: string, atIso: string): Promise<void> {
    await this.qg('INSERT INTO auth_events (key, at) VALUES ($1, $2::timestamptz)', [keyHash, atIso]);
  }
  async countAuthEvents(keyHash: string, sinceIso: string): Promise<number> {
    return n((await this.qg('SELECT count(*)::int AS n FROM auth_events WHERE key = $1 AND at > $2::timestamptz', [keyHash, sinceIso]))[0]!.n);
  }
  async pruneAuthEvents(beforeIso: string): Promise<void> {
    await this.qg('DELETE FROM auth_events WHERE at <= $1::timestamptz', [beforeIso]);
  }
  async clearAuthEvents(keyHash: string): Promise<void> {
    await this.qg('DELETE FROM auth_events WHERE key = $1', [keyHash]);
  }

  // ───── Verificación en dos pasos TOTP (identidad global sin RLS, como auth_tokens;
  // el secreto llega cifrado y los códigos de recuperación hasheados) ─────
  async getTwoFactor(userId: string): Promise<TwoFactorRecord | null> {
    if (!isUuid(userId)) return null;
    const r = await this.qg(
      `SELECT user_id::text AS user_id, secret_ciphertext, status,
              last_used_counter::text AS last_used_counter,
              ${TS('pending_expires_at')} AS pending_expires_at,
              ${TS('created_at')} AS created_at, ${TS('confirmed_at')} AS confirmed_at,
              ${TS('updated_at')} AS updated_at
         FROM user_two_factor WHERE user_id = $1::uuid`, [userId]);
    const x = r[0];
    return x ? {
      userId: s(x.user_id), secretCiphertext: s(x.secret_ciphertext),
      status: s(x.status) as TwoFactorRecord['status'],
      lastUsedCounter: sn(x.last_used_counter) === null ? null : Number(sn(x.last_used_counter)),
      pendingExpiresAt: sn(x.pending_expires_at), createdAt: s(x.created_at),
      confirmedAt: sn(x.confirmed_at), updatedAt: s(x.updated_at),
    } : null;
  }
  private async upsertTwoFactor(r: TwoFactorRecord): Promise<void> {
    await this.qg(
      `INSERT INTO user_two_factor (user_id, secret_ciphertext, status, last_used_counter, pending_expires_at, created_at, confirmed_at, updated_at)
       VALUES ($1::uuid,$2,$3,$4::bigint,$5::timestamptz,$6::timestamptz,$7::timestamptz,$8::timestamptz)
       ON CONFLICT (user_id) DO UPDATE SET secret_ciphertext=EXCLUDED.secret_ciphertext, status=EXCLUDED.status,
         last_used_counter=EXCLUDED.last_used_counter, pending_expires_at=EXCLUDED.pending_expires_at,
         created_at=EXCLUDED.created_at, confirmed_at=EXCLUDED.confirmed_at, updated_at=EXCLUDED.updated_at`,
      [r.userId, r.secretCiphertext, r.status, r.lastUsedCounter, r.pendingExpiresAt, r.createdAt, r.confirmedAt, r.updatedAt],
    );
  }
  private async insertRecoveryCodes(codes: RecoveryCodeRecord[]): Promise<void> {
    for (const c of codes) {
      await this.qg(
        `INSERT INTO user_recovery_codes (id, user_id, code_hash, created_at, used_at)
         VALUES ($1::uuid,$2::uuid,$3,$4::timestamptz,$5::timestamptz)`,
        [c.id, c.userId, c.codeHash, c.createdAt, c.usedAt],
      );
    }
  }
  async savePendingTwoFactor(record: TwoFactorRecord): Promise<void> {
    await this.upsertTwoFactor(record);
  }
  async activateTwoFactor(record: TwoFactorRecord, recoveryCodes: RecoveryCodeRecord[]): Promise<void> {
    // Una transacción: activación y códigos nuevos entran juntos o no entra nada.
    await this.withPgContext({ tenantId: null }, async () => {
      await this.upsertTwoFactor(record);
      await this.qg('DELETE FROM user_recovery_codes WHERE user_id = $1::uuid', [record.userId]);
      await this.insertRecoveryCodes(recoveryCodes);
    });
  }
  async disableTwoFactor(userId: string): Promise<void> {
    if (!isUuid(userId)) return;
    await this.withPgContext({ tenantId: null }, async () => {
      await this.qg('DELETE FROM user_recovery_codes WHERE user_id = $1::uuid', [userId]);
      await this.qg('DELETE FROM user_two_factor WHERE user_id = $1::uuid', [userId]);
    });
  }
  async replaceRecoveryCodes(userId: string, recoveryCodes: RecoveryCodeRecord[]): Promise<void> {
    await this.withPgContext({ tenantId: null }, async () => {
      await this.qg('DELETE FROM user_recovery_codes WHERE user_id = $1::uuid', [userId]);
      await this.insertRecoveryCodes(recoveryCodes);
    });
  }
  async consumeRecoveryCode(userId: string, codeHash: string, usedAt: string): Promise<boolean> {
    if (!isUuid(userId)) return false;
    const r = await this.qg(
      `UPDATE user_recovery_codes SET used_at = $3::timestamptz
        WHERE user_id = $1::uuid AND code_hash = $2 AND used_at IS NULL RETURNING id`,
      [userId, codeHash, usedAt]);
    return r.length > 0;
  }
  async countUnusedRecoveryCodes(userId: string): Promise<number> {
    if (!isUuid(userId)) return 0;
    return n((await this.qg(
      'SELECT count(*)::int AS n FROM user_recovery_codes WHERE user_id = $1::uuid AND used_at IS NULL',
      [userId]))[0]!.n);
  }
  async markTotpCounterUsed(userId: string, counter: number, updatedAt: string): Promise<boolean> {
    if (!isUuid(userId)) return false;
    const r = await this.qg(
      `UPDATE user_two_factor SET last_used_counter = $2::bigint, updated_at = $3::timestamptz
        WHERE user_id = $1::uuid AND status = 'enabled'
          AND (last_used_counter IS NULL OR last_used_counter < $2::bigint)
        RETURNING user_id`,
      [userId, counter, updatedAt]);
    return r.length > 0;
  }

  // ───── Notificaciones persistentes (S5) ─────
  async createNotification(n: NotificationRecord): Promise<boolean> {
    const r = await this.q(
      `INSERT INTO notifications (id, tenant_id, dedupe_key, kind, severity, title, body, link, read_at, created_at)
       VALUES ($1::uuid, brandium_current_tenant(), $2,$3,$4,$5,$6,$7,$8::timestamptz,$9::timestamptz)
       ON CONFLICT (tenant_id, dedupe_key) DO NOTHING RETURNING id::text AS id`,
      [n.id, n.dedupeKey, n.kind, n.severity, n.title, n.body, n.link, n.readAt, n.createdAt]);
    return r.length > 0;
  }
  async listNotifications(limit: number): Promise<NotificationRecord[]> {
    const r = await this.q(
      `SELECT id::text AS id, tenant_id::text AS tenant_id, dedupe_key, kind, severity, title, body, link,
              ${TS('read_at')} AS read_at, ${TS('created_at')} AS created_at
         FROM notifications WHERE tenant_id = brandium_current_tenant()
        ORDER BY created_at DESC, id DESC LIMIT $1::int`, [limit]);
    return r.map((x) => ({
      id: s(x.id), tenantId: s(x.tenant_id), dedupeKey: s(x.dedupe_key),
      kind: s(x.kind) as NotificationRecord['kind'], severity: s(x.severity) as NotificationRecord['severity'],
      title: s(x.title), body: s(x.body), link: sn(x.link), readAt: sn(x.read_at), createdAt: s(x.created_at),
    }));
  }
  async countUnreadNotifications(): Promise<number> {
    const r = await this.q('SELECT count(*)::int AS n FROM notifications WHERE tenant_id = brandium_current_tenant() AND read_at IS NULL');
    return n(r[0]!.n);
  }
  async markNotificationRead(id: string, readAt: string): Promise<boolean> {
    const r = await this.q(
      `UPDATE notifications SET read_at = COALESCE(read_at, $2::timestamptz)
        WHERE id = $1::uuid AND tenant_id = brandium_current_tenant() RETURNING id::text AS id`, [id, readAt]);
    return r.length > 0;
  }
  async markAllNotificationsRead(readAt: string): Promise<number> {
    const r = await this.q(
      `UPDATE notifications SET read_at = $1::timestamptz
        WHERE tenant_id = brandium_current_tenant() AND read_at IS NULL RETURNING id::text AS id`, [readAt]);
    return r.length;
  }
  async listActiveTenantIds(): Promise<string[]> {
    // Función estrecha de 0017: solo ids de empresas activas, sin datos.
    const r = await this.qg('SELECT brandium_active_tenants()::text AS id');
    return r.map((x) => s(x.id));
  }

  // ───── Privacidad y cumplimiento legal (S6) ─────
  async recordLegalAcceptance(a: LegalAcceptanceRecord): Promise<boolean> {
    const r = await this.q(
      `INSERT INTO legal_acceptances (id, tenant_id, user_id, document_id, document_version, kind, method, evidence, accepted_at)
       VALUES ($1::uuid, brandium_current_tenant(), $2::uuid,$3,$4,$5,$6,$7::jsonb,$8::timestamptz)
       ON CONFLICT (tenant_id, user_id, document_id, document_version, kind) DO NOTHING RETURNING id::text AS id`,
      [a.id, a.userId, a.documentId, a.documentVersion, a.kind, a.method, JSON.stringify(a.evidence), a.acceptedAt]);
    return r.length > 0;
  }
  async listLegalAcceptances(): Promise<LegalAcceptanceRecord[]> {
    const r = await this.q(
      `SELECT id::text AS id, tenant_id::text AS tenant_id, user_id::text AS user_id, document_id,
              document_version, kind, method, evidence, ${TS('accepted_at')} AS accepted_at
         FROM legal_acceptances WHERE tenant_id = brandium_current_tenant() ORDER BY accepted_at DESC`);
    return r.map((x) => ({
      id: s(x.id), tenantId: s(x.tenant_id), userId: s(x.user_id),
      documentId: s(x.document_id) as LegalAcceptanceRecord['documentId'],
      documentVersion: s(x.document_version), kind: s(x.kind) as LegalAcceptanceRecord['kind'],
      method: s(x.method),
      evidence: (typeof x.evidence === 'string' ? JSON.parse(x.evidence) : (x.evidence ?? {})) as Record<string, string>,
      acceptedAt: s(x.accepted_at),
    }));
  }
  private privacyRequestFrom(x: Row): PrivacyRequestRecord {
    return {
      id: s(x.id), tenantId: s(x.tenant_id), requesterUserId: s(x.requester_user_id),
      type: s(x.type) as PrivacyRequestRecord['type'], status: s(x.status) as PrivacyRequestRecord['status'],
      details: s(x.details), assignedTo: sn(x.assigned_to), resolution: sn(x.resolution),
      dueAt: s(x.due_at), createdAt: s(x.created_at), updatedAt: s(x.updated_at), resolvedAt: sn(x.resolved_at),
    };
  }
  async createPrivacyRequest(r: PrivacyRequestRecord): Promise<void> {
    await this.q(
      `INSERT INTO privacy_requests (id, tenant_id, requester_user_id, type, status, details, assigned_to, resolution, due_at, created_at, updated_at, resolved_at)
       VALUES ($1::uuid, brandium_current_tenant(), $2::uuid,$3,$4,$5,$6,$7,$8::timestamptz,$9::timestamptz,$10::timestamptz,$11::timestamptz)`,
      [r.id, r.requesterUserId, r.type, r.status, r.details, r.assignedTo, r.resolution, r.dueAt, r.createdAt, r.updatedAt, r.resolvedAt]);
  }
  async listPrivacyRequests(): Promise<PrivacyRequestRecord[]> {
    const cols = `id::text AS id, tenant_id::text AS tenant_id, requester_user_id::text AS requester_user_id, type, status,
      details, assigned_to, resolution, ${TS('due_at')} AS due_at, ${TS('created_at')} AS created_at,
      ${TS('updated_at')} AS updated_at, ${TS('resolved_at')} AS resolved_at`;
    const r = await this.q(`SELECT ${cols} FROM privacy_requests WHERE tenant_id = brandium_current_tenant() ORDER BY created_at DESC`);
    return r.map((x) => this.privacyRequestFrom(x));
  }
  async getPrivacyRequest(id: string): Promise<PrivacyRequestRecord | null> {
    if (!isUuid(id)) return null;
    const cols = `id::text AS id, tenant_id::text AS tenant_id, requester_user_id::text AS requester_user_id, type, status,
      details, assigned_to, resolution, ${TS('due_at')} AS due_at, ${TS('created_at')} AS created_at,
      ${TS('updated_at')} AS updated_at, ${TS('resolved_at')} AS resolved_at`;
    const r = await this.q(`SELECT ${cols} FROM privacy_requests WHERE id = $1::uuid AND tenant_id = brandium_current_tenant()`, [id]);
    return r[0] ? this.privacyRequestFrom(r[0]) : null;
  }
  async updatePrivacyRequest(r: PrivacyRequestRecord): Promise<boolean> {
    const rows = await this.q(
      `UPDATE privacy_requests SET status=$2, assigned_to=$3, resolution=$4, updated_at=$5::timestamptz, resolved_at=$6::timestamptz
        WHERE id=$1::uuid AND tenant_id = brandium_current_tenant() RETURNING id::text AS id`,
      [r.id, r.status, r.assignedTo, r.resolution, r.updatedAt, r.resolvedAt]);
    return rows.length > 0;
  }
  async addPrivacyRequestEvent(e: PrivacyRequestEventRecord): Promise<void> {
    await this.q(
      `INSERT INTO privacy_request_events (id, tenant_id, request_id, actor_user_id, action, detail, created_at)
       VALUES ($1::uuid, brandium_current_tenant(), $2::uuid,$3::uuid,$4,$5,$6::timestamptz)`,
      [e.id, e.requestId, e.actorUserId, e.action, e.detail, e.createdAt]);
  }
  async listPrivacyRequestEvents(requestId: string): Promise<PrivacyRequestEventRecord[]> {
    if (!isUuid(requestId)) return [];
    const r = await this.q(
      `SELECT id::text AS id, tenant_id::text AS tenant_id, request_id::text AS request_id,
              actor_user_id::text AS actor_user_id, action, detail, ${TS('created_at')} AS created_at
         FROM privacy_request_events WHERE request_id=$1::uuid AND tenant_id = brandium_current_tenant() ORDER BY created_at`,
      [requestId]);
    return r.map((x) => ({
      id: s(x.id), tenantId: s(x.tenant_id), requestId: s(x.request_id), actorUserId: sn(x.actor_user_id),
      action: s(x.action), detail: s(x.detail), createdAt: s(x.created_at),
    }));
  }
  async recordCookieConsent(c: CookieConsentRecord): Promise<void> {
    await this.q(
      `INSERT INTO cookie_consents (id, tenant_id, user_id, action, preferences, policy_version, created_at)
       VALUES ($1::uuid, brandium_current_tenant(), $2::uuid,$3,$4::jsonb,$5,$6::timestamptz)`,
      [c.id, c.userId, c.action, JSON.stringify(c.preferences), c.policyVersion, c.createdAt]);
  }
  private cookieConsentFrom(x: Row): CookieConsentRecord {
    return {
      id: s(x.id), tenantId: s(x.tenant_id), userId: s(x.user_id),
      action: s(x.action) as CookieConsentRecord['action'],
      preferences: (typeof x.preferences === 'string' ? JSON.parse(x.preferences) : x.preferences) as CookieConsentRecord['preferences'],
      policyVersion: s(x.policy_version), createdAt: s(x.created_at),
    };
  }
  async latestCookieConsent(userId: string): Promise<CookieConsentRecord | null> {
    const list = await this.listCookieConsents(userId);
    return list[0] ?? null;
  }
  async listCookieConsents(userId: string): Promise<CookieConsentRecord[]> {
    if (!isUuid(userId)) return [];
    const r = await this.q(
      `SELECT id::text AS id, tenant_id::text AS tenant_id, user_id::text AS user_id, action, preferences,
              policy_version, ${TS('created_at')} AS created_at
         FROM cookie_consents WHERE user_id=$1::uuid AND tenant_id = brandium_current_tenant()
        ORDER BY created_at DESC, id DESC`, [userId]);
    return r.map((x) => this.cookieConsentFrom(x));
  }
  private incidentFrom(x: Row): SecurityIncidentRecord {
    return {
      id: s(x.id), tenantId: s(x.tenant_id), detectedAt: s(x.detected_at), type: s(x.type),
      description: s(x.description), dataCategories: s(x.data_categories),
      affectedUsersCount: n(x.affected_users_count),
      riskLevel: s(x.risk_level) as SecurityIncidentRecord['riskLevel'],
      measures: s(x.measures), status: s(x.status) as SecurityIncidentRecord['status'],
      authorityNotificationDueAt: s(x.authority_notification_due_at),
      authorityNotifiedAt: sn(x.authority_notified_at), usersNotifiedAt: sn(x.users_notified_at),
      resolution: sn(x.resolution), createdBy: sn(x.created_by),
      createdAt: s(x.created_at), updatedAt: s(x.updated_at),
    };
  }
  async createSecurityIncident(i: SecurityIncidentRecord): Promise<void> {
    await this.q(
      `INSERT INTO security_incidents (id, tenant_id, detected_at, type, description, data_categories,
         affected_users_count, risk_level, measures, status, authority_notification_due_at,
         authority_notified_at, users_notified_at, resolution, created_by, created_at, updated_at)
       VALUES ($1::uuid, brandium_current_tenant(), $2::timestamptz,$3,$4,$5,$6::int,$7,$8,$9,
         $10::timestamptz,$11::timestamptz,$12::timestamptz,$13,$14::uuid,$15::timestamptz,$16::timestamptz)`,
      [i.id, i.detectedAt, i.type, i.description, i.dataCategories, i.affectedUsersCount, i.riskLevel,
       i.measures, i.status, i.authorityNotificationDueAt, i.authorityNotifiedAt, i.usersNotifiedAt,
       i.resolution, i.createdBy, i.createdAt, i.updatedAt]);
  }
  async listSecurityIncidents(): Promise<SecurityIncidentRecord[]> {
    const cols = `id::text AS id, tenant_id::text AS tenant_id, ${TS('detected_at')} AS detected_at, type, description,
      data_categories, affected_users_count::int AS affected_users_count, risk_level, measures, status,
      ${TS('authority_notification_due_at')} AS authority_notification_due_at,
      ${TS('authority_notified_at')} AS authority_notified_at, ${TS('users_notified_at')} AS users_notified_at,
      resolution, created_by::text AS created_by, ${TS('created_at')} AS created_at, ${TS('updated_at')} AS updated_at`;
    const r = await this.q(`SELECT ${cols} FROM security_incidents WHERE tenant_id = brandium_current_tenant() ORDER BY detected_at DESC`);
    return r.map((x) => this.incidentFrom(x));
  }
  async getSecurityIncident(id: string): Promise<SecurityIncidentRecord | null> {
    if (!isUuid(id)) return null;
    const list = await this.listSecurityIncidents();
    return list.find((i) => i.id === id) ?? null;
  }
  async updateSecurityIncident(i: SecurityIncidentRecord): Promise<boolean> {
    const rows = await this.q(
      `UPDATE security_incidents SET measures=$2, status=$3, authority_notified_at=$4::timestamptz,
         users_notified_at=$5::timestamptz, resolution=$6, updated_at=$7::timestamptz
        WHERE id=$1::uuid AND tenant_id = brandium_current_tenant() RETURNING id::text AS id`,
      [i.id, i.measures, i.status, i.authorityNotifiedAt, i.usersNotifiedAt, i.resolution, i.updatedAt]);
    return rows.length > 0;
  }

  // ───── Beta privada (S8): feedback por empresa, RLS + FORCE en 0007 ─────
  private feedbackFrom(x: Row): FeedbackRecord {
    return {
      id: s(x.id), tenantId: s(x.tenant_id), authorUserId: s(x.author_user_id),
      kind: s(x.kind) as FeedbackRecord['kind'], severity: s(x.severity) as FeedbackRecord['severity'],
      module: s(x.module) as FeedbackRecord['module'], status: s(x.status) as FeedbackRecord['status'],
      title: s(x.title), details: s(x.details),
      satisfaction: x.satisfaction === null || x.satisfaction === undefined ? null : n(x.satisfaction),
      resolution: sn(x.resolution), createdAt: s(x.created_at), updatedAt: s(x.updated_at),
      resolvedAt: sn(x.resolved_at),
    };
  }
  private feedbackCols(): string {
    return `id::text AS id, tenant_id::text AS tenant_id, author_user_id::text AS author_user_id, kind, severity,
      module, status, title, details, satisfaction::int AS satisfaction, resolution,
      ${TS('created_at')} AS created_at, ${TS('updated_at')} AS updated_at, ${TS('resolved_at')} AS resolved_at`;
  }
  async createFeedback(f: FeedbackRecord): Promise<void> {
    await this.q(
      `INSERT INTO beta_feedback (id, tenant_id, author_user_id, kind, severity, module, status, title, details, satisfaction, resolution, created_at, updated_at, resolved_at)
       VALUES ($1::uuid, brandium_current_tenant(), $2::uuid,$3,$4,$5,$6,$7,$8,$9::int,$10,$11::timestamptz,$12::timestamptz,$13::timestamptz)`,
      [f.id, f.authorUserId, f.kind, f.severity, f.module, f.status, f.title, f.details,
       f.satisfaction, f.resolution, f.createdAt, f.updatedAt, f.resolvedAt]);
  }
  async listFeedback(): Promise<FeedbackRecord[]> {
    const r = await this.q(
      `SELECT ${this.feedbackCols()} FROM beta_feedback WHERE tenant_id = brandium_current_tenant() ORDER BY created_at DESC, id DESC`);
    return r.map((x) => this.feedbackFrom(x));
  }
  async getFeedback(id: string): Promise<FeedbackRecord | null> {
    if (!isUuid(id)) return null;
    const r = await this.q(
      `SELECT ${this.feedbackCols()} FROM beta_feedback WHERE id = $1::uuid AND tenant_id = brandium_current_tenant()`, [id]);
    return r[0] ? this.feedbackFrom(r[0]) : null;
  }
  async updateFeedback(f: FeedbackRecord): Promise<boolean> {
    const rows = await this.q(
      `UPDATE beta_feedback SET severity=$2, status=$3, resolution=$4, updated_at=$5::timestamptz, resolved_at=$6::timestamptz
        WHERE id=$1::uuid AND tenant_id = brandium_current_tenant() RETURNING id::text AS id`,
      [f.id, f.severity, f.status, f.resolution, f.updatedAt, f.resolvedAt]);
    return rows.length > 0;
  }

  // ───── Informes programados: programaciones e historial (RLS + FORCE en 0010) ─────
  private scheduleFrom(x: Row): ReportScheduleRecord {
    return {
      id: s(x.id), tenantId: s(x.tenant_id),
      reportId: s(x.report_id) as ReportScheduleRecord['reportId'],
      format: s(x.format) as ReportScheduleRecord['format'],
      frequency: s(x.frequency) as ReportScheduleRecord['frequency'],
      dayOfWeek: x.day_of_week === null || x.day_of_week === undefined ? null : n(x.day_of_week),
      dayOfMonth: x.day_of_month === null || x.day_of_month === undefined ? null : n(x.day_of_month),
      timeOfDay: s(x.time_of_day), timezone: s(x.timezone),
      recipients: x.recipients ? JSON.parse(s(x.recipients)) as string[] : [],
      locationId: sn(x.location_id),
      active: b(x.active), lastRunAt: sn(x.last_run_at), nextRunAt: sn(x.next_run_at),
      createdBy: sn(x.created_by), createdAt: s(x.created_at), updatedAt: s(x.updated_at),
    };
  }
  private scheduleCols(): string {
    return `id::text AS id, tenant_id::text AS tenant_id, report_id, format, frequency,
      day_of_week::int AS day_of_week, day_of_month::int AS day_of_month, time_of_day, timezone,
      recipients::text AS recipients, location_id::text AS location_id, active::int AS active,
      ${TS('last_run_at')} AS last_run_at, ${TS('next_run_at')} AS next_run_at,
      created_by::text AS created_by, ${TS('created_at')} AS created_at, ${TS('updated_at')} AS updated_at`;
  }
  async createSchedule(r: ReportScheduleRecord): Promise<void> {
    await this.q(
      `INSERT INTO report_schedules (id, tenant_id, report_id, format, frequency, day_of_week, day_of_month,
         time_of_day, timezone, recipients, location_id, active, last_run_at, next_run_at, created_by, created_at, updated_at)
       VALUES ($1::uuid, brandium_current_tenant(), $2,$3,$4,$5::int,$6::int,$7,$8,$9::jsonb,$10::uuid,$11::boolean,
         $12::timestamptz,$13::timestamptz,$14::uuid,$15::timestamptz,$16::timestamptz)`,
      [r.id, r.reportId, r.format, r.frequency, r.dayOfWeek, r.dayOfMonth, r.timeOfDay, r.timezone,
       JSON.stringify(r.recipients), r.locationId, r.active, r.lastRunAt, r.nextRunAt, r.createdBy, r.createdAt, r.updatedAt]);
  }
  async listSchedules(): Promise<ReportScheduleRecord[]> {
    const r = await this.q(
      `SELECT ${this.scheduleCols()} FROM report_schedules
        WHERE tenant_id = brandium_current_tenant() ORDER BY created_at, seq`);
    return r.map((x) => this.scheduleFrom(x));
  }
  async getSchedule(id: string): Promise<ReportScheduleRecord | null> {
    if (!isUuid(id)) return null;
    const r = await this.q(
      `SELECT ${this.scheduleCols()} FROM report_schedules
        WHERE id = $1::uuid AND tenant_id = brandium_current_tenant()`, [id]);
    return r[0] ? this.scheduleFrom(r[0]) : null;
  }
  async updateSchedule(r: ReportScheduleRecord): Promise<boolean> {
    const rows = await this.q(
      `UPDATE report_schedules SET report_id=$2, format=$3, frequency=$4, day_of_week=$5::int,
         day_of_month=$6::int, time_of_day=$7, timezone=$8, recipients=$9::jsonb, location_id=$10::uuid,
         active=$11::boolean, last_run_at=$12::timestamptz, next_run_at=$13::timestamptz, updated_at=$14::timestamptz
        WHERE id=$1::uuid AND tenant_id = brandium_current_tenant() RETURNING id::text AS id`,
      [r.id, r.reportId, r.format, r.frequency, r.dayOfWeek, r.dayOfMonth, r.timeOfDay, r.timezone,
       JSON.stringify(r.recipients), r.locationId, r.active, r.lastRunAt, r.nextRunAt, r.updatedAt]);
    return rows.length > 0;
  }
  async deleteSchedule(id: string): Promise<boolean> {
    if (!isUuid(id)) return false;
    const rows = await this.q(
      `DELETE FROM report_schedules WHERE id=$1::uuid AND tenant_id = brandium_current_tenant()
        RETURNING id::text AS id`, [id]);
    return rows.length > 0;
  }
  private runFrom(x: Row): ReportRunRecord {
    return {
      id: s(x.id), tenantId: s(x.tenant_id), scheduleId: sn(x.schedule_id),
      reportId: s(x.report_id) as ReportRunRecord['reportId'],
      format: s(x.format) as ReportRunRecord['format'],
      status: s(x.status) as ReportRunRecord['status'],
      deliveryStatus: s(x.delivery_status) as ReportRunRecord['deliveryStatus'],
      recipients: x.recipients ? JSON.parse(s(x.recipients)) as string[] : [],
      locationId: sn(x.location_id), locationName: sn(x.location_name),
      scheduledFor: s(x.scheduled_for), generatedAt: s(x.generated_at),
      report: x.report_json ? JSON.parse(s(x.report_json)) : null,
      errorMessage: sn(x.error_message), createdAt: s(x.created_at),
    };
  }
  private runCols(): string {
    return `id::text AS id, tenant_id::text AS tenant_id, schedule_id::text AS schedule_id,
      report_id, format, status, delivery_status, recipients::text AS recipients,
      location_id::text AS location_id, location_name,
      ${TS('scheduled_for')} AS scheduled_for, ${TS('generated_at')} AS generated_at,
      report_json::text AS report_json, error_message, ${TS('created_at')} AS created_at`;
  }
  async createRun(r: ReportRunRecord): Promise<void> {
    await this.q(
      `INSERT INTO report_runs (id, tenant_id, schedule_id, report_id, format, status, delivery_status,
         recipients, location_id, location_name, scheduled_for, generated_at, report_json, error_message, created_at)
       VALUES ($1::uuid, brandium_current_tenant(), $2::uuid,$3,$4,$5,$6,$7::jsonb,
         $8::uuid,$9,$10::timestamptz,$11::timestamptz,$12::jsonb,$13,$14::timestamptz)`,
      [r.id, r.scheduleId, r.reportId, r.format, r.status, r.deliveryStatus,
       JSON.stringify(r.recipients), r.locationId, r.locationName, r.scheduledFor, r.generatedAt,
       r.report ? JSON.stringify(r.report) : null, r.errorMessage, r.createdAt]);
  }
  async listRuns(limit = 50): Promise<ReportRunRecord[]> {
    const n2 = Math.max(1, Math.min(200, Math.floor(limit) || 50));
    const r = await this.q(
      `SELECT ${this.runCols()} FROM report_runs
        WHERE tenant_id = brandium_current_tenant() ORDER BY created_at DESC, seq DESC LIMIT $1::int`, [n2]);
    return r.map((x) => this.runFrom(x));
  }
  async getRun(id: string): Promise<ReportRunRecord | null> {
    if (!isUuid(id)) return null;
    const r = await this.q(
      `SELECT ${this.runCols()} FROM report_runs
        WHERE id = $1::uuid AND tenant_id = brandium_current_tenant()`, [id]);
    return r[0] ? this.runFrom(r[0]) : null;
  }
  async listDueTenantIds(nowIso: string): Promise<string[]> {
    // Función estrecha de 0010: solo ids, sin datos de empresa (ver migración).
    const r = await this.qg(
      'SELECT brandium_due_report_tenants($1::timestamptz)::text AS id', [nowIso]);
    return r.map((x) => s(x.id));
  }

  // ───── Fianzas: depósitos por empresa (RLS + FORCE en 0011; proveedor en 0015) ─────
  private depositFrom(x: Row): DepositRecord {
    return {
      id: s(x.id), tenantId: s(x.tenant_id), locationId: sn(x.location_id),
      concept: s(x.concept) as DepositRecord['concept'],
      supplierId: sn(x.supplier_id),
      counterparty: s(x.counterparty),
      amount: s(x.amount),
      deliveredAt: s(x.delivered_at),
      dueAt: sn(x.due_at),
      status: s(x.status) as DepositRecord['status'],
      returnedAmount: s(x.returned_amount),
      retainedAmount: s(x.retained_amount),
      returnedAt: sn(x.returned_at),
      notes: s(x.notes),
      events: x.events_json ? JSON.parse(s(x.events_json)) as DepositRecord['events'] : [],
      createdBy: sn(x.created_by),
      createdAt: s(x.created_at), updatedAt: s(x.updated_at),
    };
  }
  private depositCols(): string {
    return `id::text AS id, tenant_id::text AS tenant_id, location_id::text AS location_id, concept,
      supplier_id::text AS supplier_id, counterparty,
      amount::text AS amount, ${DT('delivered_at')} AS delivered_at, ${DT('due_at')} AS due_at,
      status, returned_amount::text AS returned_amount, retained_amount::text AS retained_amount,
      ${DT('returned_at')} AS returned_at, notes, events_json::text AS events_json,
      created_by::text AS created_by, ${TS('created_at')} AS created_at, ${TS('updated_at')} AS updated_at`;
  }
  async createDeposit(r: DepositRecord): Promise<void> {
    await this.q(
      `INSERT INTO deposits (id, tenant_id, location_id, concept, supplier_id, counterparty, amount, delivered_at, due_at,
         status, returned_amount, retained_amount, returned_at, notes, events_json, created_by,
         created_at, updated_at)
       VALUES ($1::uuid, brandium_current_tenant(), COALESCE($16::uuid, (SELECT id FROM locations WHERE tenant_id = brandium_current_tenant() AND is_primary)), $2,$17::uuid,$3,$4::numeric,$5::date,$6::date,
         $7,$8::numeric,$9::numeric,$10::date,$11,$12::jsonb,$13::uuid,
         $14::timestamptz,$15::timestamptz)`,
      [r.id, r.concept, r.counterparty, r.amount, r.deliveredAt, r.dueAt,
       r.status, r.returnedAmount, r.retainedAmount, r.returnedAt, r.notes,
       JSON.stringify(r.events), r.createdBy, r.createdAt, r.updatedAt,
       isUuid(r.locationId) ? r.locationId : null, isUuid(r.supplierId) ? r.supplierId : null]);
  }
  async listDeposits(): Promise<DepositRecord[]> {
    const r = await this.q(
      `SELECT ${this.depositCols()} FROM deposits
        WHERE tenant_id = brandium_current_tenant() ORDER BY created_at, seq`);
    return r.map((x) => this.depositFrom(x));
  }
  async getDeposit(id: string): Promise<DepositRecord | null> {
    if (!isUuid(id)) return null;
    const r = await this.q(
      `SELECT ${this.depositCols()} FROM deposits
        WHERE id = $1::uuid AND tenant_id = brandium_current_tenant()`, [id]);
    return r[0] ? this.depositFrom(r[0]) : null;
  }
  async updateDeposit(r: DepositRecord): Promise<boolean> {
    const rows = await this.q(
      `UPDATE deposits SET location_id=COALESCE($14::uuid, location_id), concept=$2, supplier_id=$15::uuid, counterparty=$3, amount=$4::numeric, delivered_at=$5::date,
         due_at=$6::date, status=$7, returned_amount=$8::numeric, retained_amount=$9::numeric,
         returned_at=$10::date, notes=$11, events_json=$12::jsonb, updated_at=$13::timestamptz
        WHERE id=$1::uuid AND tenant_id = brandium_current_tenant() RETURNING id::text AS id`,
      [r.id, r.concept, r.counterparty, r.amount, r.deliveredAt, r.dueAt, r.status,
       r.returnedAmount, r.retainedAmount, r.returnedAt, r.notes,
       JSON.stringify(r.events), r.updatedAt,
       isUuid(r.locationId) ? r.locationId : null, isUuid(r.supplierId) ? r.supplierId : null]);
    return rows.length > 0;
  }
  async deleteDeposit(id: string): Promise<boolean> {
    if (!isUuid(id)) return false;
    const rows = await this.q(
      `DELETE FROM deposits WHERE id=$1::uuid AND tenant_id = brandium_current_tenant()
        RETURNING id::text AS id`, [id]);
    return rows.length > 0;
  }

  // ───── Directorio de proveedores (Descubrir, 0018) ─────
  // Global sin tenant: la RLS solo deja leer fichas verified al rol de la
  // app y le rechaza cualquier escritura global (sin GRANT ni política);
  // los métodos Admin solo funcionan con un login que herede de
  // brandium_directory_admin (CLI interno), nunca desde la API.
  private directoryEntryCols(prefix = ''): string {
    const p = prefix ? `${prefix}.` : '';
    return `${p}id::text AS id, ${p}slug, ${p}name, ${p}description,
      ${p}contact_name, ${p}phone, ${p}email, ${p}website, ${p}tax_id,
      ${p}min_order_amount::text AS min_order_amount, ${p}min_order_note,
      ${p}delivery_days::text AS delivery_days, ${p}delivery_window, ${p}status,
      ${TS(`${p}consent_at`)} AS consent_at, ${p}consent_note,
      ${TS(`${p}verified_at`)} AS verified_at, ${p}verified_by::text AS verified_by,
      ${DT(`${p}featured_from`)} AS featured_from, ${DT(`${p}featured_until`)} AS featured_until,
      ${p}is_example::int AS is_example,
      ${TS(`${p}created_at`)} AS created_at, ${TS(`${p}updated_at`)} AS updated_at,
      COALESCE((SELECT array_agg(c.category ORDER BY c.category)
                  FROM supplier_directory_categories c WHERE c.entry_id = ${p}id),
               ARRAY[]::text[]) AS categories,
      COALESCE((SELECT array_agg(pr.province_code ORDER BY pr.province_code)
                  FROM supplier_directory_provinces pr WHERE pr.entry_id = ${p}id),
               ARRAY[]::text[]) AS provinces`;
  }
  private directoryEntryFrom(x: Row): SupplierDirectoryEntryRecord {
    const arr = (v: unknown): string[] =>
      Array.isArray(v) ? v.map(String)
        : typeof v === 'string' && v.startsWith('{')
          ? v.slice(1, -1).split(',').filter(Boolean)
          : [];
    return {
      id: s(x.id), slug: s(x.slug), name: s(x.name), description: s(x.description),
      contactName: sn(x.contact_name), phone: sn(x.phone), email: sn(x.email),
      website: sn(x.website), taxId: sn(x.tax_id),
      minOrderAmount: sn(x.min_order_amount), minOrderNote: sn(x.min_order_note),
      deliveryDays: (x.delivery_days ? JSON.parse(s(x.delivery_days)) : []) as SupplierDirectoryEntryRecord['deliveryDays'],
      deliveryWindow: sn(x.delivery_window),
      categories: arr(x.categories) as SupplierDirectoryEntryRecord['categories'],
      provinces: arr(x.provinces) as SupplierDirectoryEntryRecord['provinces'],
      status: s(x.status) as SupplierDirectoryEntryRecord['status'],
      consentAt: sn(x.consent_at), consentNote: sn(x.consent_note),
      verifiedAt: sn(x.verified_at), verifiedBy: sn(x.verified_by),
      featuredFrom: sn(x.featured_from), featuredUntil: sn(x.featured_until),
      isExample: b(x.is_example),
      createdAt: s(x.created_at), updatedAt: s(x.updated_at),
    };
  }
  async listVerifiedDirectoryEntries(): Promise<SupplierDirectoryEntryRecord[]> {
    const r = await this.q(
      `SELECT ${this.directoryEntryCols()} FROM supplier_directory_entries
        WHERE status = 'verified' ORDER BY lower(name), name, id`);
    return r.map((x) => this.directoryEntryFrom(x));
  }
  async getVerifiedDirectoryEntry(id: string): Promise<SupplierDirectoryEntryRecord | null> {
    if (!isUuid(id)) return null;
    const r = await this.q(
      `SELECT ${this.directoryEntryCols()} FROM supplier_directory_entries
        WHERE id = $1::uuid AND status = 'verified'`, [id]);
    return r[0] ? this.directoryEntryFrom(r[0]) : null;
  }
  private suggestionCols(): string {
    return `id::text AS id, tenant_id::text AS tenant_id, name, category, province_code,
      contact, notes, status, created_by::text AS created_by,
      ${TS('created_at')} AS created_at, ${TS('updated_at')} AS updated_at`;
  }
  private suggestionFrom(x: Row): SupplierDirectorySuggestionRecord {
    return {
      id: s(x.id), tenantId: s(x.tenant_id), name: s(x.name),
      category: s(x.category) as SupplierDirectorySuggestionRecord['category'],
      provinceCode: s(x.province_code) as SupplierDirectorySuggestionRecord['provinceCode'],
      contact: sn(x.contact), notes: s(x.notes),
      status: s(x.status) as SupplierDirectorySuggestionRecord['status'],
      createdBy: sn(x.created_by), createdAt: s(x.created_at), updatedAt: s(x.updated_at),
    };
  }
  async createDirectorySuggestion(r: SupplierDirectorySuggestionRecord): Promise<void> {
    await this.q(
      `INSERT INTO supplier_directory_suggestions
         (id, tenant_id, name, category, province_code, contact, notes, status,
          created_by, created_at, updated_at)
       VALUES ($1::uuid, brandium_current_tenant(), $2, $3, $4, $5, $6, $7,
               $8::uuid, $9::timestamptz, $10::timestamptz)`,
      [r.id, r.name, r.category, r.provinceCode, r.contact, r.notes, r.status,
        isUuid(r.createdBy) ? r.createdBy : null, r.createdAt, r.updatedAt]);
  }
  async listDirectorySuggestions(): Promise<SupplierDirectorySuggestionRecord[]> {
    const r = await this.q(
      `SELECT ${this.suggestionCols()} FROM supplier_directory_suggestions
        WHERE tenant_id = brandium_current_tenant() ORDER BY created_at DESC, seq DESC`);
    return r.map((x) => this.suggestionFrom(x));
  }
  // Administración interna: conexión directa sin contexto de empresa; la
  // BD exige el rol brandium_directory_admin para escribir (y para ver
  // fichas no verified / propuestas de todas las empresas).
  async listDirectoryEntriesAdmin(): Promise<SupplierDirectoryEntryRecord[]> {
    const r = await this.qg(
      `SELECT ${this.directoryEntryCols()} FROM supplier_directory_entries
        ORDER BY lower(name), name, id`);
    return r.map((x) => this.directoryEntryFrom(x));
  }
  async getDirectoryEntryAdmin(id: string): Promise<SupplierDirectoryEntryRecord | null> {
    if (!isUuid(id)) return null;
    const r = await this.qg(
      `SELECT ${this.directoryEntryCols()} FROM supplier_directory_entries WHERE id = $1::uuid`,
      [id]);
    return r[0] ? this.directoryEntryFrom(r[0]) : null;
  }
  private async writeDirectoryEntryAdmin(
    r: SupplierDirectoryEntryRecord, insert: boolean,
  ): Promise<boolean> {
    const client = await this.pool.connect();
    let destroy = false;
    try {
      await client.query('BEGIN');
      const params = [r.id, r.slug, r.name, r.description, r.contactName, r.phone,
        r.email, r.website, r.taxId, r.minOrderAmount, r.minOrderNote,
        JSON.stringify(r.deliveryDays), r.deliveryWindow, r.status, r.consentAt,
        r.consentNote, r.verifiedAt, isUuid(r.verifiedBy) ? r.verifiedBy : null,
        r.featuredFrom, r.featuredUntil, r.isExample, r.createdAt, r.updatedAt];
      const rows = insert
        ? (await client.query(
          `INSERT INTO supplier_directory_entries
             (id, slug, name, description, contact_name, phone, email, website, tax_id,
              min_order_amount, min_order_note, delivery_days, delivery_window, status,
              consent_at, consent_note, verified_at, verified_by, featured_from,
              featured_until, is_example, created_at, updated_at)
           VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,$8,$9,$10::numeric,$11,$12::jsonb,$13,$14,
                   $15::timestamptz,$16,$17::timestamptz,$18::uuid,$19::date,$20::date,
                   $21::boolean,$22::timestamptz,$23::timestamptz)
           RETURNING id::text AS id`, params)).rows
        : (await client.query(
          `UPDATE supplier_directory_entries SET slug=$2, name=$3, description=$4,
             contact_name=$5, phone=$6, email=$7, website=$8, tax_id=$9,
             min_order_amount=$10::numeric, min_order_note=$11,
             delivery_days=$12::jsonb, delivery_window=$13, status=$14,
             consent_at=$15::timestamptz, consent_note=$16,
             verified_at=$17::timestamptz, verified_by=$18::uuid,
             featured_from=$19::date, featured_until=$20::date,
             is_example=$21::boolean, updated_at=$23::timestamptz
           WHERE id=$1::uuid RETURNING id::text AS id`, params)).rows;
      if (rows.length === 0) {
        await client.query('ROLLBACK');
        return false;
      }
      await client.query('DELETE FROM supplier_directory_categories WHERE entry_id = $1::uuid', [r.id]);
      await client.query('DELETE FROM supplier_directory_provinces WHERE entry_id = $1::uuid', [r.id]);
      for (const c of r.categories) {
        await client.query(
          'INSERT INTO supplier_directory_categories (entry_id, category) VALUES ($1::uuid,$2)',
          [r.id, c]);
      }
      for (const p of r.provinces) {
        await client.query(
          'INSERT INTO supplier_directory_provinces (entry_id, province_code) VALUES ($1::uuid,$2)',
          [r.id, p]);
      }
      await client.query('COMMIT');
      return true;
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch { destroy = true; }
      throw translateError(err);
    } finally {
      client.release(destroy);
    }
  }
  async createDirectoryEntryAdmin(r: SupplierDirectoryEntryRecord): Promise<void> {
    await this.writeDirectoryEntryAdmin(r, true);
  }
  async updateDirectoryEntryAdmin(r: SupplierDirectoryEntryRecord): Promise<boolean> {
    if (!isUuid(r.id)) return false;
    return this.writeDirectoryEntryAdmin(r, false);
  }
  async listDirectorySuggestionsAdmin(): Promise<SupplierDirectorySuggestionRecord[]> {
    const r = await this.qg(
      `SELECT ${this.suggestionCols()} FROM supplier_directory_suggestions
        ORDER BY created_at DESC, seq DESC`);
    return r.map((x) => this.suggestionFrom(x));
  }
  async updateDirectorySuggestionStatusAdmin(
    id: string, status: SupplierSuggestionStatus, updatedAt: string,
  ): Promise<boolean> {
    if (!isUuid(id)) return false;
    const r = await this.qg(
      `UPDATE supplier_directory_suggestions SET status=$2, updated_at=$3::timestamptz
        WHERE id=$1::uuid RETURNING id::text AS id`,
      [id, status, updatedAt]);
    return r.length > 0;
  }

  // ───── Brandium Sales: ventas, correspondencias e historial (RLS + FORCE en 0008) ─────
  private saleFrom(x: Row): SaleRecord {
    return {
      id: s(x.id), tenantId: s(x.tenant_id), locationId: sn(x.location_id), date: s(x.date),
      recipeId: sn(x.recipe_id), productName: s(x.product_name), externalId: sn(x.external_id),
      source: s(x.source) as SaleRecord['source'], kind: s(x.kind) as SaleRecord['kind'],
      quantity: s(x.quantity), unitPriceGross: s(x.unit_price_gross),
      vatRatePct: s(x.vat_rate_pct), discountPct: s(x.discount_pct),
      costPerServingSnapshot: sn(x.cost_per_serving_snapshot), notes: s(x.notes),
      createdBy: sn(x.created_by), createdAt: s(x.created_at), updatedAt: s(x.updated_at),
      deletedAt: sn(x.deleted_at),
    };
  }
  private saleCols(): string {
    return `id::text AS id, tenant_id::text AS tenant_id, location_id::text AS location_id, ${DT('date')} AS date, recipe_id::text AS recipe_id,
      product_name, external_id, source, kind, quantity::text AS quantity,
      unit_price_gross::text AS unit_price_gross, vat_rate_pct::text AS vat_rate_pct,
      discount_pct::text AS discount_pct, cost_per_serving_snapshot::text AS cost_per_serving_snapshot,
      notes, created_by::text AS created_by, ${TS('created_at')} AS created_at,
      ${TS('updated_at')} AS updated_at, ${TS('deleted_at')} AS deleted_at`;
  }
  async createSale(r: SaleRecord): Promise<void> {
    await this.q(
      `INSERT INTO sales_records (id, tenant_id, location_id, date, recipe_id, product_name, external_id, source, kind,
         quantity, unit_price_gross, vat_rate_pct, discount_pct, cost_per_serving_snapshot, notes,
         created_by, created_at, updated_at, deleted_at)
       VALUES ($1::uuid, brandium_current_tenant(), COALESCE($18::uuid, (SELECT id FROM locations WHERE tenant_id = brandium_current_tenant() AND is_primary)), $2::date, $3::uuid, $4, $5, $6, $7,
         $8::numeric, $9::numeric, $10::numeric, $11::numeric, $12::numeric, $13,
         $14::uuid, $15::timestamptz, $16::timestamptz, $17::timestamptz)`,
      [r.id, r.date, r.recipeId, r.productName, r.externalId, r.source, r.kind, r.quantity,
       r.unitPriceGross, r.vatRatePct, r.discountPct, r.costPerServingSnapshot, r.notes,
       r.createdBy, r.createdAt, r.updatedAt, r.deletedAt, isUuid(r.locationId) ? r.locationId : null]);
  }
  async getSale(id: string, includeDeleted = false): Promise<SaleRecord | null> {
    if (!isUuid(id)) return null;
    const r = await this.q(
      `SELECT ${this.saleCols()} FROM sales_records
        WHERE id = $1::uuid AND tenant_id = brandium_current_tenant()${includeDeleted ? '' : ' AND deleted_at IS NULL'}`,
      [id]);
    return r[0] ? this.saleFrom(r[0]) : null;
  }
  async listSales(filter: SaleListFilter = {}): Promise<SaleRecord[]> {
    const where: string[] = ['tenant_id = brandium_current_tenant()'];
    const args: unknown[] = [];
    const arg = (v: unknown, cast: string): string => { args.push(v); return `$${args.length}::${cast}`; };
    if (!filter.includeDeleted) where.push('deleted_at IS NULL');
    if (filter.from) where.push(`date >= ${arg(filter.from, 'date')}`);
    if (filter.to) where.push(`date <= ${arg(filter.to, 'date')}`);
    if (filter.recipeId) {
      if (!isUuid(filter.recipeId)) return [];
      where.push(`recipe_id = ${arg(filter.recipeId, 'uuid')}`);
    }
    if (filter.pendingOnly) where.push('recipe_id IS NULL');
    if (filter.kind) where.push(`kind = ${arg(filter.kind, 'text')}`);
    if (filter.source) where.push(`source = ${arg(filter.source, 'text')}`);
    if (filter.locationId) { if (!isUuid(filter.locationId)) return []; where.push(`location_id = ${arg(filter.locationId, 'uuid')}`); }
    const r = await this.q(
      `SELECT ${this.saleCols()} FROM sales_records WHERE ${where.join(' AND ')}
        ORDER BY date DESC, created_at DESC, seq DESC`, args);
    return r.map((x) => this.saleFrom(x));
  }
  async updateSale(r: SaleRecord): Promise<boolean> {
    if (!isUuid(r.id)) return false;
    const rows = await this.q(
      `UPDATE sales_records SET location_id=COALESCE($16::uuid, location_id), date=$2::date, recipe_id=$3::uuid, product_name=$4, external_id=$5,
         source=$6, kind=$7, quantity=$8::numeric, unit_price_gross=$9::numeric, vat_rate_pct=$10::numeric,
         discount_pct=$11::numeric, cost_per_serving_snapshot=$12::numeric, notes=$13,
         updated_at=$14::timestamptz, deleted_at=$15::timestamptz
        WHERE id=$1::uuid AND tenant_id = brandium_current_tenant() RETURNING id::text AS id`,
      [r.id, r.date, r.recipeId, r.productName, r.externalId, r.source, r.kind, r.quantity,
       r.unitPriceGross, r.vatRatePct, r.discountPct, r.costPerServingSnapshot, r.notes,
       r.updatedAt, r.deletedAt, isUuid(r.locationId) ? r.locationId : null]);
    return rows.length > 0;
  }
  private mappingFrom(x: Row): SaleProductMapping {
    return {
      id: s(x.id), tenantId: s(x.tenant_id), externalName: s(x.external_name),
      normalizedName: s(x.normalized_name), recipeId: s(x.recipe_id),
      createdAt: s(x.created_at), updatedAt: s(x.updated_at),
    };
  }
  async listMappings(): Promise<SaleProductMapping[]> {
    const r = await this.q(
      `SELECT id::text AS id, tenant_id::text AS tenant_id, external_name, normalized_name,
         recipe_id::text AS recipe_id, ${TS('created_at')} AS created_at, ${TS('updated_at')} AS updated_at
        FROM sales_product_mappings WHERE tenant_id = brandium_current_tenant()
        ORDER BY lower(external_name), external_name`);
    return r.map((x) => this.mappingFrom(x));
  }
  async upsertMapping(m: SaleProductMapping): Promise<void> {
    await this.q(
      `INSERT INTO sales_product_mappings (id, tenant_id, external_name, normalized_name, recipe_id, created_at, updated_at)
       VALUES ($1::uuid, brandium_current_tenant(), $2, $3, $4::uuid, $5::timestamptz, $6::timestamptz)
       ON CONFLICT (tenant_id, normalized_name) DO UPDATE SET
         external_name = EXCLUDED.external_name, recipe_id = EXCLUDED.recipe_id, updated_at = EXCLUDED.updated_at`,
      [m.id, m.externalName, m.normalizedName, m.recipeId, m.createdAt, m.updatedAt]);
  }
  async deleteMapping(normalizedName: string): Promise<boolean> {
    const rows = await this.q(
      `DELETE FROM sales_product_mappings
        WHERE tenant_id = brandium_current_tenant() AND normalized_name = $1 RETURNING id::text AS id`,
      [normalizedName]);
    return rows.length > 0;
  }
  async createHistory(e: SaleHistoryEntry): Promise<void> {
    await this.q(
      `INSERT INTO sales_history (id, tenant_id, sale_id, action, before_json, after_json, user_id, created_at)
       VALUES ($1::uuid, brandium_current_tenant(), $2::uuid, $3, $4::jsonb, $5::jsonb, $6::uuid, $7::timestamptz)`,
      [e.id, e.saleId, e.action,
       e.before ? JSON.stringify(e.before) : null,
       e.after ? JSON.stringify(e.after) : null,
       e.userId, e.createdAt]);
  }
  async listHistory(saleId?: string): Promise<SaleHistoryEntry[]> {
    if (saleId !== undefined && !isUuid(saleId)) return [];
    const cols = `id::text AS id, tenant_id::text AS tenant_id, sale_id::text AS sale_id, action,
      before_json::text AS before_json, after_json::text AS after_json,
      user_id::text AS user_id, ${TS('created_at')} AS created_at`;
    const r = saleId
      ? await this.q(`SELECT ${cols} FROM sales_history
           WHERE tenant_id = brandium_current_tenant() AND sale_id = $1::uuid ORDER BY created_at, seq`, [saleId])
      : await this.q(`SELECT ${cols} FROM sales_history
           WHERE tenant_id = brandium_current_tenant() ORDER BY created_at, seq`);
    return r.map((x) => ({
      id: s(x.id), tenantId: s(x.tenant_id), saleId: s(x.sale_id),
      action: s(x.action) as SaleHistoryEntry['action'],
      before: x.before_json ? JSON.parse(s(x.before_json)) as SaleRecord : null,
      after: x.after_json ? JSON.parse(s(x.after_json)) as SaleRecord : null,
      userId: sn(x.user_id), createdAt: s(x.created_at),
    }));
  }

  // ───── Importación Inteligente (RLS + FORCE en 0009) ─────
  private importJobCols(): string {
    return `id::text AS id, tenant_id::text AS tenant_id, kind, status, filename, format,
      file_sha256, total_rows::int AS total_rows, imported_rows::int AS imported_rows,
      skipped_rows::int AS skipped_rows, error_rows::int AS error_rows,
      duplicate_rows::int AS duplicate_rows, warning_count::int AS warning_count,
      summary_json::text AS summary_json, error_message, created_by::text AS created_by,
      ${TS('created_at')} AS created_at, ${TS('completed_at')} AS completed_at,
      ${TS('reverted_at')} AS reverted_at, reverted_by::text AS reverted_by`;
  }
  private importJobFrom(x: Row): ImportJobRecord {
    return {
      id: s(x.id), tenantId: s(x.tenant_id), kind: s(x.kind) as ImportJobRecord['kind'],
      status: s(x.status) as ImportJobRecord['status'], filename: s(x.filename),
      format: s(x.format) as ImportJobRecord['format'], fileSha256: sn(x.file_sha256),
      totalRows: n(x.total_rows), importedRows: n(x.imported_rows), skippedRows: n(x.skipped_rows),
      errorRows: n(x.error_rows), duplicateRows: n(x.duplicate_rows), warningCount: n(x.warning_count),
      summary: x.summary_json ? JSON.parse(s(x.summary_json)) as Record<string, unknown> : {},
      errorMessage: sn(x.error_message), createdBy: sn(x.created_by), createdAt: s(x.created_at),
      completedAt: sn(x.completed_at), revertedAt: sn(x.reverted_at), revertedBy: sn(x.reverted_by),
    };
  }
  async createImportJob(j: ImportJobRecord): Promise<void> {
    await this.q(
      `INSERT INTO import_jobs (id, tenant_id, kind, status, filename, format, file_sha256,
         total_rows, imported_rows, skipped_rows, error_rows, duplicate_rows, warning_count,
         summary_json, error_message, created_by, created_at, completed_at, reverted_at, reverted_by)
       VALUES ($1::uuid, brandium_current_tenant(), $2, $3, $4, $5, $6, $7::int, $8::int,
         $9::int, $10::int, $11::int, $12::int, $13::jsonb, $14, $15::uuid,
         $16::timestamptz, $17::timestamptz, $18::timestamptz, $19::uuid)`,
      [j.id, j.kind, j.status, j.filename, j.format, j.fileSha256, j.totalRows, j.importedRows,
       j.skippedRows, j.errorRows, j.duplicateRows, j.warningCount, JSON.stringify(j.summary),
       j.errorMessage, j.createdBy, j.createdAt, j.completedAt, j.revertedAt, j.revertedBy]);
  }
  async updateImportJob(j: ImportJobRecord): Promise<boolean> {
    if (!isUuid(j.id)) return false;
    const rows = await this.q(
      `UPDATE import_jobs SET kind=$2, status=$3, filename=$4, format=$5, file_sha256=$6,
         total_rows=$7::int, imported_rows=$8::int, skipped_rows=$9::int, error_rows=$10::int,
         duplicate_rows=$11::int, warning_count=$12::int, summary_json=$13::jsonb,
         error_message=$14, completed_at=$15::timestamptz, reverted_at=$16::timestamptz,
         reverted_by=$17::uuid
       WHERE id=$1::uuid AND tenant_id = brandium_current_tenant() RETURNING id::text AS id`,
      [j.id, j.kind, j.status, j.filename, j.format, j.fileSha256, j.totalRows, j.importedRows,
       j.skippedRows, j.errorRows, j.duplicateRows, j.warningCount, JSON.stringify(j.summary),
       j.errorMessage, j.completedAt, j.revertedAt, j.revertedBy]);
    return rows.length > 0;
  }
  async getImportJob(id: string): Promise<ImportJobRecord | null> {
    if (!isUuid(id)) return null;
    const r = await this.q(
      `SELECT ${this.importJobCols()} FROM import_jobs
        WHERE id=$1::uuid AND tenant_id = brandium_current_tenant()`, [id]);
    return r[0] ? this.importJobFrom(r[0]) : null;
  }
  async listImportJobs(limit = 50): Promise<ImportJobRecord[]> {
    const count = Math.max(1, Math.min(200, Math.floor(limit) || 50));
    const r = await this.q(
      `SELECT ${this.importJobCols()} FROM import_jobs
        WHERE tenant_id = brandium_current_tenant()
        ORDER BY created_at DESC, seq DESC LIMIT $1::int`, [count]);
    return r.map((x) => this.importJobFrom(x));
  }
  async createImportJobItem(i: ImportJobItemRecord): Promise<void> {
    await this.q(
      `INSERT INTO import_job_items (id, tenant_id, job_id, row_number, entity_type, entity_id,
         action, before_json, after_json, created_at)
       VALUES ($1::uuid, brandium_current_tenant(), $2::uuid, $3::int, $4, $5, $6,
         $7::jsonb, $8::jsonb, $9::timestamptz)`,
      [i.id, i.jobId, i.rowNumber, i.entityType, i.entityId, i.action,
       i.before ? JSON.stringify(i.before) : null,
       i.after ? JSON.stringify(i.after) : null, i.createdAt]);
  }
  async listImportJobItems(jobId: string): Promise<ImportJobItemRecord[]> {
    if (!isUuid(jobId)) return [];
    const r = await this.q(
      `SELECT id::text AS id, tenant_id::text AS tenant_id, job_id::text AS job_id,
         row_number::int AS row_number, entity_type, entity_id, action,
         before_json::text AS before_json, after_json::text AS after_json,
         ${TS('created_at')} AS created_at
       FROM import_job_items
       WHERE tenant_id = brandium_current_tenant() AND job_id=$1::uuid ORDER BY seq`, [jobId]);
    return r.map((x) => ({
      id: s(x.id), tenantId: s(x.tenant_id), jobId: s(x.job_id),
      rowNumber: x.row_number === null || x.row_number === undefined ? null : n(x.row_number),
      entityType: s(x.entity_type), entityId: s(x.entity_id),
      action: s(x.action) as ImportJobItemRecord['action'],
      before: x.before_json ? JSON.parse(s(x.before_json)) as Record<string, unknown> : null,
      after: x.after_json ? JSON.parse(s(x.after_json)) as Record<string, unknown> : null,
      createdAt: s(x.created_at),
    }));
  }
  private productCols(): string {
    return `id::text AS id, tenant_id::text AS tenant_id, name, normalized_name, category,
      selling_price_gross::text AS selling_price_gross, vat_rate_pct::text AS vat_rate_pct,
      recipe_id::text AS recipe_id, active::int AS active, notes,
      ${TS('created_at')} AS created_at, ${TS('updated_at')} AS updated_at`;
  }
  private productFrom(x: Row): ProductCatalogRecord {
    return {
      id: s(x.id), tenantId: s(x.tenant_id), name: s(x.name),
      normalizedName: s(x.normalized_name), category: s(x.category),
      sellingPriceGross: sn(x.selling_price_gross), vatRatePct: sn(x.vat_rate_pct),
      recipeId: sn(x.recipe_id), active: b(x.active), notes: s(x.notes),
      createdAt: s(x.created_at), updatedAt: s(x.updated_at),
    };
  }
  async listProducts(): Promise<ProductCatalogRecord[]> {
    const r = await this.q(
      `SELECT ${this.productCols()} FROM product_catalog
        WHERE tenant_id = brandium_current_tenant() ORDER BY lower(name), name`);
    return r.map((x) => this.productFrom(x));
  }
  async getProduct(id: string): Promise<ProductCatalogRecord | null> {
    if (!isUuid(id)) return null;
    const r = await this.q(
      `SELECT ${this.productCols()} FROM product_catalog
        WHERE id=$1::uuid AND tenant_id = brandium_current_tenant()`, [id]);
    return r[0] ? this.productFrom(r[0]) : null;
  }
  async createProduct(p: ProductCatalogRecord): Promise<void> {
    await this.q(
      `INSERT INTO product_catalog (id, tenant_id, name, normalized_name, category,
         selling_price_gross, vat_rate_pct, recipe_id, active, notes, created_at, updated_at)
       VALUES ($1::uuid, brandium_current_tenant(), $2, $3, $4, $5::numeric, $6::numeric,
         $7::uuid, $8::boolean, $9, $10::timestamptz, $11::timestamptz)`,
      [p.id, p.name, p.normalizedName, p.category, p.sellingPriceGross, p.vatRatePct,
       p.recipeId, p.active, p.notes, p.createdAt, p.updatedAt]);
  }
  async updateProduct(p: ProductCatalogRecord): Promise<boolean> {
    if (!isUuid(p.id)) return false;
    const rows = await this.q(
      `UPDATE product_catalog SET name=$2, normalized_name=$3, category=$4,
         selling_price_gross=$5::numeric, vat_rate_pct=$6::numeric, recipe_id=$7::uuid,
         active=$8::boolean, notes=$9, updated_at=$10::timestamptz
       WHERE id=$1::uuid AND tenant_id = brandium_current_tenant() RETURNING id::text AS id`,
      [p.id, p.name, p.normalizedName, p.category, p.sellingPriceGross, p.vatRatePct,
       p.recipeId, p.active, p.notes, p.updatedAt]);
    return rows.length > 0;
  }
  async deleteProduct(id: string): Promise<boolean> {
    if (!isUuid(id)) return false;
    const rows = await this.q(
      `DELETE FROM product_catalog
        WHERE id=$1::uuid AND tenant_id = brandium_current_tenant() RETURNING id::text AS id`, [id]);
    return rows.length > 0;
  }
  async listColumnMappings(kind: SmartImportKind): Promise<ImportColumnMappingRecord[]> {
    const r = await this.q(
      `SELECT id::text AS id, tenant_id::text AS tenant_id, kind, header, normalized_header,
         field_key, ${TS('created_at')} AS created_at, ${TS('updated_at')} AS updated_at
       FROM import_column_mappings
       WHERE tenant_id = brandium_current_tenant() AND kind=$1 ORDER BY lower(header), header`, [kind]);
    return r.map((x) => ({
      id: s(x.id), tenantId: s(x.tenant_id), kind: s(x.kind) as SmartImportKind,
      header: s(x.header), normalizedHeader: s(x.normalized_header), fieldKey: s(x.field_key),
      createdAt: s(x.created_at), updatedAt: s(x.updated_at),
    }));
  }
  async upsertColumnMapping(m: ImportColumnMappingRecord): Promise<void> {
    await this.q(
      `INSERT INTO import_column_mappings (id, tenant_id, kind, header, normalized_header,
         field_key, created_at, updated_at)
       VALUES ($1::uuid, brandium_current_tenant(), $2, $3, $4, $5,
         $6::timestamptz, $7::timestamptz)
       ON CONFLICT (tenant_id, kind, normalized_header) DO UPDATE SET
         header = EXCLUDED.header, field_key = EXCLUDED.field_key, updated_at = EXCLUDED.updated_at`,
      [m.id, m.kind, m.header, m.normalizedHeader, m.fieldKey, m.createdAt, m.updatedAt]);
  }
  private invoiceDraftCols(): string {
    return `id::text AS id, tenant_id::text AS tenant_id, status, ocr_provider, filename,
      mime_type, size_bytes::int AS size_bytes, file_sha256,
      extraction_json::text AS extraction_json, reviewed_json::text AS reviewed_json,
      error_message, created_by::text AS created_by, ${TS('created_at')} AS created_at,
      ${TS('updated_at')} AS updated_at, ${TS('confirmed_at')} AS confirmed_at`;
  }
  private invoiceDraftFrom(x: Row): InvoiceDraftRecord {
    return {
      id: s(x.id), tenantId: s(x.tenant_id), status: s(x.status) as InvoiceDraftRecord['status'],
      ocrProvider: sn(x.ocr_provider), filename: s(x.filename), mimeType: s(x.mime_type),
      sizeBytes: n(x.size_bytes), fileSha256: s(x.file_sha256),
      extraction: x.extraction_json ? JSON.parse(s(x.extraction_json)) as InvoiceDraftRecord['extraction'] : null,
      reviewed: x.reviewed_json ? JSON.parse(s(x.reviewed_json)) as InvoiceDraftRecord['reviewed'] : null,
      errorMessage: sn(x.error_message), createdBy: sn(x.created_by), createdAt: s(x.created_at),
      updatedAt: s(x.updated_at), confirmedAt: sn(x.confirmed_at),
    };
  }
  async createInvoiceDraft(d: InvoiceDraftRecord): Promise<void> {
    await this.q(
      `INSERT INTO invoice_drafts (id, tenant_id, status, ocr_provider, filename, mime_type,
         size_bytes, file_sha256, extraction_json, reviewed_json, error_message, created_by,
         created_at, updated_at, confirmed_at)
       VALUES ($1::uuid, brandium_current_tenant(), $2, $3, $4, $5, $6::int, $7,
         $8::jsonb, $9::jsonb, $10, $11::uuid, $12::timestamptz, $13::timestamptz,
         $14::timestamptz)`,
      [d.id, d.status, d.ocrProvider, d.filename, d.mimeType, d.sizeBytes, d.fileSha256,
       d.extraction ? JSON.stringify(d.extraction) : null,
       d.reviewed ? JSON.stringify(d.reviewed) : null, d.errorMessage, d.createdBy,
       d.createdAt, d.updatedAt, d.confirmedAt]);
  }
  async updateInvoiceDraft(d: InvoiceDraftRecord): Promise<boolean> {
    if (!isUuid(d.id)) return false;
    const rows = await this.q(
      `UPDATE invoice_drafts SET status=$2, ocr_provider=$3, filename=$4, mime_type=$5,
         size_bytes=$6::int, file_sha256=$7, extraction_json=$8::jsonb,
         reviewed_json=$9::jsonb, error_message=$10, updated_at=$11::timestamptz,
         confirmed_at=$12::timestamptz
       WHERE id=$1::uuid AND tenant_id = brandium_current_tenant() RETURNING id::text AS id`,
      [d.id, d.status, d.ocrProvider, d.filename, d.mimeType, d.sizeBytes, d.fileSha256,
       d.extraction ? JSON.stringify(d.extraction) : null,
       d.reviewed ? JSON.stringify(d.reviewed) : null, d.errorMessage, d.updatedAt, d.confirmedAt]);
    return rows.length > 0;
  }
  async getInvoiceDraft(id: string): Promise<InvoiceDraftRecord | null> {
    if (!isUuid(id)) return null;
    const r = await this.q(
      `SELECT ${this.invoiceDraftCols()} FROM invoice_drafts
        WHERE id=$1::uuid AND tenant_id = brandium_current_tenant()`, [id]);
    return r[0] ? this.invoiceDraftFrom(r[0]) : null;
  }
  async listInvoiceDrafts(limit = 50): Promise<InvoiceDraftRecord[]> {
    const count = Math.max(1, Math.min(200, Math.floor(limit) || 50));
    const r = await this.q(
      `SELECT ${this.invoiceDraftCols()} FROM invoice_drafts
        WHERE tenant_id = brandium_current_tenant()
        ORDER BY created_at DESC, seq DESC LIMIT $1::int`, [count]);
    return r.map((x) => this.invoiceDraftFrom(x));
  }

  async getSettings(): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const r of await this.q('SELECT key, value FROM settings WHERE tenant_id = brandium_current_tenant()')) out[s(r.key)] = s(r.value);
    return out;
  }
  async setSettings(values: Record<string, string>, updatedAt: string): Promise<void> {
    if (Object.keys(values).length === 0) return;
    await this.q(
      `INSERT INTO settings (tenant_id, key, value, updated_at)
       SELECT brandium_current_tenant(), k, v, $2::timestamptz FROM jsonb_each_text($1::jsonb) AS t(k, v)
       ON CONFLICT (tenant_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
      [JSON.stringify(values), updatedAt],
    );
  }

  async addAudit(e: Omit<AuditEntry, 'id'>): Promise<void> {
    await this.q('INSERT INTO audit_log (tenant_id, at, user_id, user_name, action, entity, entity_id, detail) VALUES (brandium_current_tenant(),$1::timestamptz,$2,$3,$4,$5,$6,$7)',
      [e.at, e.userId, e.userName, e.action, e.entity, e.entityId, e.detail]);
  }
  async listAudit(f: { limit: number; beforeId?: number; userId?: string; q?: string }): Promise<AuditEntry[]> {
    const where: string[] = ['tenant_id = brandium_current_tenant()'];
    const args: unknown[] = [];
    const arg = (v: unknown, cast: string): string => { args.push(v); return `$${args.length}::${cast}`; };
    if (f.beforeId !== undefined) where.push(`id < ${arg(f.beforeId, 'bigint')}`);
    if (f.userId) where.push(`user_id = ${arg(f.userId, 'text')}`);
    if (f.q) {
      const like = arg(`%${f.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`, 'text');
      where.push(`(action ILIKE ${like} ESCAPE '\\' OR detail ILIKE ${like} ESCAPE '\\' OR user_name ILIKE ${like} ESCAPE '\\')`);
    }
    const sql = `SELECT id::text AS id, tenant_id::text AS tenant_id, ${TS('at')} AS at, user_id, user_name, action, entity, entity_id, detail FROM audit_log
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ${arg(f.limit, 'int')}`;
    return (await this.q(sql, args)).map((r) => ({
      id: Number(r.id), tenantId: sn(r.tenant_id), at: s(r.at), userId: sn(r.user_id), userName: s(r.user_name), action: s(r.action),
      entity: sn(r.entity), entityId: sn(r.entity_id), detail: s(r.detail),
    }));
  }


  // ───── Empresas, membresías e invitaciones (S2) ─────

  private static toTenant(r: Row): Tenant {
    return {
      id: s(r.id), name: s(r.name), legalName: sn(r.legal_name), status: s(r.status) as Tenant['status'],
      config: (typeof r.config === 'string' ? JSON.parse(r.config) : (r.config ?? {})) as Record<string, string>,
      createdAt: s(r.created_at), updatedAt: s(r.updated_at),
    };
  }
  private static readonly TENANT_COLS = `id::text AS id, name, legal_name, status, config::text AS config,
    ${TS('created_at')} AS created_at, ${TS('updated_at')} AS updated_at`;

  async createTenant(tenant: Tenant): Promise<void> {
    // La política de INSERT exige que el contexto sea la propia empresa nueva.
    await this.withPgContext({ tenantId: tenant.id }, async () => {
      await this.q(
        `INSERT INTO tenants (id, name, legal_name, status, config, created_at, updated_at)
         VALUES ($1::uuid,$2,$3,$4,$5::jsonb,$6::timestamptz,$7::timestamptz)`,
        [tenant.id, tenant.name, tenant.legalName, tenant.status, JSON.stringify(tenant.config), tenant.createdAt, tenant.updatedAt],
      );
      // Multilocal: toda empresa nace con su local principal.
      await this.q(
        `INSERT INTO locations (id, tenant_id, name, address, is_primary, active, created_at, updated_at)
         VALUES ($1::uuid, brandium_current_tenant(), $2, NULL, TRUE, TRUE, $3::timestamptz, $4::timestamptz)
         ON CONFLICT (id) DO NOTHING`,
        [randomUUID(), tenant.name || 'Local principal', tenant.createdAt, tenant.updatedAt],
      );
    });
  }

  // ───── Locales (multilocal, RLS + FORCE en 0012) ─────
  private locationFrom(x: Row): LocationRecord {
    return {
      id: s(x.id), tenantId: s(x.tenant_id), name: s(x.name), address: sn(x.address),
      provinceCode: sn(x.province_code),
      isPrimary: x.is_primary === true || Number(x.is_primary) === 1,
      active: x.active === true || Number(x.active) === 1,
      createdAt: s(x.created_at), updatedAt: s(x.updated_at),
    };
  }
  private locationCols(): string {
    return `id::text AS id, tenant_id::text AS tenant_id, name, address, province_code,
      is_primary::int AS is_primary, active::int AS active,
      ${TS('created_at')} AS created_at, ${TS('updated_at')} AS updated_at`;
  }
  async createLocation(r: LocationRecord): Promise<void> {
    await this.q(
      `INSERT INTO locations (id, tenant_id, name, address, province_code, is_primary, active, created_at, updated_at)
       VALUES ($1::uuid, brandium_current_tenant(), $2, $3, $8, $4::boolean, $5::boolean, $6::timestamptz, $7::timestamptz)`,
      [r.id, r.name, r.address, r.isPrimary, r.active, r.createdAt, r.updatedAt, r.provinceCode ?? null]);
  }
  async listLocations(): Promise<LocationRecord[]> {
    const r = await this.q(
      `SELECT ${this.locationCols()} FROM locations
        WHERE tenant_id = brandium_current_tenant()
        ORDER BY is_primary DESC, active DESC, lower(name), seq`);
    return r.map((x) => this.locationFrom(x));
  }
  async getLocation(id: string): Promise<LocationRecord | null> {
    if (!isUuid(id)) return null;
    const r = await this.q(
      `SELECT ${this.locationCols()} FROM locations
        WHERE id = $1::uuid AND tenant_id = brandium_current_tenant()`, [id]);
    return r[0] ? this.locationFrom(r[0]) : null;
  }
  async updateLocation(r: LocationRecord): Promise<boolean> {
    if (!isUuid(r.id)) return false;
    const rows = await this.q(
      `UPDATE locations SET name=$2, address=$3, province_code=$7, is_primary=$4::boolean, active=$5::boolean, updated_at=$6::timestamptz
        WHERE id=$1::uuid AND tenant_id = brandium_current_tenant() RETURNING id::text AS id`,
      [r.id, r.name, r.address, r.isPrimary, r.active, r.updatedAt, r.provinceCode ?? null]);
    return rows.length > 0;
  }
  async countTenants(): Promise<number> {
    // Sin contexto de empresa: solo el número, para decidir si una copia local es segura.
    const rows = await this.qg('SELECT count(*)::int AS n FROM tenants') as Array<{ n: number }>;
    return rows[0]?.n ?? 0;
  }

  async getTenant(id: string): Promise<Tenant | null> {
    if (!isUuid(id)) return null;
    const ctx = tenantContext();
    return this.withPgContext({ tenantId: id, userId: ctx.userId }, async () => {
      const r = await this.q(`SELECT ${PostgresRepository.TENANT_COLS} FROM tenants WHERE id = $1::uuid`, [id]);
      return r[0] ? PostgresRepository.toTenant(r[0]) : null;
    });
  }
  async updateTenant(tenant: Tenant): Promise<boolean> {
    if (!isUuid(tenant.id)) return false;
    return this.withPgContext({ tenantId: tenant.id }, async () => {
      const r = await this.q(
        `UPDATE tenants SET name=$1, legal_name=$2, status=$3, config=$4::jsonb, updated_at=$5::timestamptz
          WHERE id=$6::uuid RETURNING id`,
        [tenant.name, tenant.legalName, tenant.status, JSON.stringify(tenant.config), tenant.updatedAt, tenant.id],
      );
      return r.length > 0;
    });
  }

  private async membershipViews(where: string, params: unknown[]): Promise<MembershipView[]> {
    const rows = await this.q(
      `SELECT m.tenant_id::text AS tenant_id, m.user_id::text AS user_id, m.role, ${TS('m.created_at')} AS m_created_at,
              u.email, u.name AS user_name, u.active::int AS user_active,
              t.id::text AS t_id, t.name AS t_name, t.legal_name AS t_legal_name, t.status AS t_status,
              t.config::text AS t_config, ${TS('t.created_at')} AS t_created_at, ${TS('t.updated_at')} AS t_updated_at
         FROM memberships m
         JOIN users u ON u.id = m.user_id
         JOIN tenants t ON t.id = m.tenant_id
        WHERE ${where}
        ORDER BY lower(t.name), t.name, u.active DESC, lower(u.name), u.name`,
      params,
    );
    return rows.map((r) => ({
      tenant: {
        id: s(r.t_id), name: s(r.t_name), legalName: sn(r.t_legal_name), status: s(r.t_status) as Tenant['status'],
        config: JSON.parse(s(r.t_config)) as Record<string, string>, createdAt: s(r.t_created_at), updatedAt: s(r.t_updated_at),
      },
      userId: s(r.user_id), email: s(r.email), name: s(r.user_name), role: s(r.role) as TenantRole,
      active: b(r.user_active), createdAt: s(r.m_created_at),
    }));
  }

  async listMembershipsForUser(userId: string): Promise<MembershipView[]> {
    if (!isUuid(userId)) return [];
    // Sin empresa elegida todavía: el contexto de usuario es lo que RLS usa para ver las propias membresías.
    return this.withPgContext({ tenantId: null, userId }, () => this.membershipViews('m.user_id = $1::uuid', [userId]));
  }
  async listMembers(tenantId: string): Promise<MembershipView[]> {
    if (!isUuid(tenantId)) return [];
    return this.withPgContext({ tenantId }, () => this.membershipViews('m.tenant_id = $1::uuid', [tenantId]));
  }
  async getMembership(tenantId: string, userId: string): Promise<Membership | null> {
    if (!isUuid(tenantId) || !isUuid(userId)) return null;
    return this.withPgContext({ tenantId, userId }, async () => {
      const r = await this.q(
        `SELECT tenant_id::text AS tenant_id, user_id::text AS user_id, role,
                ${TS('created_at')} AS created_at, ${TS('updated_at')} AS updated_at
           FROM memberships WHERE tenant_id = $1::uuid AND user_id = $2::uuid`,
        [tenantId, userId],
      );
      const x = r[0];
      return x ? { tenantId: s(x.tenant_id), userId: s(x.user_id), role: s(x.role) as TenantRole, createdAt: s(x.created_at), updatedAt: s(x.updated_at) } : null;
    });
  }
  async upsertMembership(m: Membership): Promise<void> {
    await this.withPgContext({ tenantId: m.tenantId }, async () => {
      await this.q(
        `INSERT INTO memberships (tenant_id, user_id, role, created_at, updated_at)
         VALUES ($1::uuid,$2::uuid,$3,$4::timestamptz,$5::timestamptz)
         ON CONFLICT (tenant_id, user_id) DO UPDATE SET role = EXCLUDED.role, updated_at = EXCLUDED.updated_at`,
        [m.tenantId, m.userId, m.role, m.createdAt, m.updatedAt],
      );
    });
  }
  async deleteMembership(tenantId: string, userId: string): Promise<boolean> {
    if (!isUuid(tenantId) || !isUuid(userId)) return false;
    return this.withPgContext({ tenantId }, async () =>
      (await this.q('DELETE FROM memberships WHERE tenant_id = $1::uuid AND user_id = $2::uuid RETURNING user_id', [tenantId, userId])).length > 0);
  }
  async countTenantOwners(tenantId: string): Promise<number> {
    if (!isUuid(tenantId)) return 0;
    return this.withPgContext({ tenantId }, async () =>
      n((await this.q(
        `SELECT count(*)::int AS n FROM memberships m JOIN users u ON u.id = m.user_id
          WHERE m.tenant_id = $1::uuid AND m.role = 'owner' AND u.active`, [tenantId]))[0]!.n));
  }

  private static toInvitation(r: Row): Invitation {
    return {
      id: s(r.id), tenantId: s(r.tenant_id), email: s(r.email), role: s(r.role) as TenantRole,
      tokenHash: s(r.token_hash), status: s(r.status) as Invitation['status'], invitedBy: sn(r.invited_by),
      expiresAt: s(r.expires_at), acceptedAt: sn(r.accepted_at), createdAt: s(r.created_at), updatedAt: s(r.updated_at),
    };
  }
  private static readonly INV_COLS = `id::text AS id, tenant_id::text AS tenant_id, email, role, token_hash, status,
    invited_by::text AS invited_by, ${TS('expires_at')} AS expires_at, ${TS('accepted_at')} AS accepted_at,
    ${TS('created_at')} AS created_at, ${TS('updated_at')} AS updated_at`;

  async createInvitation(inv: Invitation): Promise<void> {
    await this.withPgContext({ tenantId: inv.tenantId }, async () => {
      await this.q(
        `INSERT INTO invitations (id, tenant_id, email, role, token_hash, status, invited_by, expires_at, accepted_at, created_at, updated_at)
         VALUES ($1::uuid,$2::uuid,$3,$4,$5,$6,$7::uuid,$8::timestamptz,$9::timestamptz,$10::timestamptz,$11::timestamptz)`,
        [inv.id, inv.tenantId, inv.email, inv.role, inv.tokenHash, inv.status, inv.invitedBy, inv.expiresAt, inv.acceptedAt, inv.createdAt, inv.updatedAt],
      );
    });
  }
  async getInvitationByTokenHash(tokenHash: string): Promise<Invitation | null> {
    return this.withPgContext({ tenantId: null, invitationTokenHash: tokenHash }, async () => {
      const r = await this.q(`SELECT ${PostgresRepository.INV_COLS} FROM invitations WHERE token_hash = $1`, [tokenHash]);
      return r[0] ? PostgresRepository.toInvitation(r[0]) : null;
    });
  }
  async listInvitations(tenantId: string): Promise<Invitation[]> {
    if (!isUuid(tenantId)) return [];
    return this.withPgContext({ tenantId }, async () =>
      (await this.q(`SELECT ${PostgresRepository.INV_COLS} FROM invitations WHERE tenant_id = $1::uuid ORDER BY created_at DESC`, [tenantId]))
        .map(PostgresRepository.toInvitation));
  }
  async updateInvitation(inv: Invitation): Promise<boolean> {
    if (!isUuid(inv.id)) return false;
    return this.withPgContext({ tenantId: inv.tenantId, invitationTokenHash: inv.tokenHash }, async () => {
      const r = await this.q(
        `UPDATE invitations SET email=$1, role=$2, status=$3, expires_at=$4::timestamptz, accepted_at=$5::timestamptz,
           updated_at=$6::timestamptz WHERE id=$7::uuid RETURNING id`,
        [inv.email, inv.role, inv.status, inv.expiresAt, inv.acceptedAt, inv.updatedAt, inv.id],
      );
      return r.length > 0;
    });
  }

  // ───── Facturación (S4): representación sincronizada de Stripe, con RLS ─────

  private static toBillingCustomer(r: Row): BillingCustomerRecord {
    return {
      tenantId: s(r.tenant_id), stripeCustomerId: s(r.stripe_customer_id),
      email: sn(r.email), name: sn(r.name), createdAt: s(r.created_at), updatedAt: s(r.updated_at),
    };
  }
  async getBillingCustomer(): Promise<BillingCustomerRecord | null> {
    const r = await this.q(
      `SELECT tenant_id::text AS tenant_id, stripe_customer_id, email, name,
              ${TS('created_at')} AS created_at, ${TS('updated_at')} AS updated_at
         FROM billing_customers WHERE tenant_id = brandium_current_tenant()`);
    return r[0] ? PostgresRepository.toBillingCustomer(r[0]) : null;
  }
  async upsertBillingCustomer(c: BillingCustomerRecord): Promise<void> {
    await this.q(
      `INSERT INTO billing_customers (tenant_id, stripe_customer_id, email, name, created_at, updated_at)
       VALUES (brandium_current_tenant(),$1,$2,$3,$4::timestamptz,$5::timestamptz)
       ON CONFLICT (tenant_id) DO UPDATE SET stripe_customer_id = EXCLUDED.stripe_customer_id,
         email = EXCLUDED.email, name = EXCLUDED.name, updated_at = EXCLUDED.updated_at`,
      [c.stripeCustomerId, c.email, c.name, c.createdAt, c.updatedAt]);
  }
  async findTenantByStripeCustomer(stripeCustomerId: string): Promise<string | null> {
    // Webhook sin sesión: la política RLS solo deja ver la fila con el id exacto fijado.
    return this.withPgContext({ tenantId: null, stripeCustomerId }, async () => {
      const r = await this.q(
        'SELECT tenant_id::text AS tenant_id FROM billing_customers WHERE stripe_customer_id = $1',
        [stripeCustomerId]);
      return r[0] ? s(r[0].tenant_id) : null;
    });
  }

  private static readonly SUB_COLS = `id::text AS id, tenant_id::text AS tenant_id, stripe_subscription_id,
    stripe_customer_id, stripe_price_id, plan_id, interval, status,
    ${TS('current_period_start')} AS current_period_start, ${TS('current_period_end')} AS current_period_end,
    ${TS('trial_start')} AS trial_start, ${TS('trial_end')} AS trial_end,
    cancel_at_period_end::int AS cancel_at_period_end, ${TS('cancel_at')} AS cancel_at,
    ${TS('canceled_at')} AS canceled_at, ${TS('payment_failed_at')} AS payment_failed_at,
    ${TS('last_event_at')} AS last_event_at, ${TS('created_at')} AS created_at, ${TS('updated_at')} AS updated_at`;

  private static toSubscription(r: Row): SubscriptionRecord {
    return {
      id: s(r.id), tenantId: s(r.tenant_id), stripeSubscriptionId: s(r.stripe_subscription_id),
      stripeCustomerId: s(r.stripe_customer_id), stripePriceId: sn(r.stripe_price_id),
      planId: (sn(r.plan_id) as PlanId | null), interval: (sn(r.interval) as BillingInterval | null),
      status: s(r.status) as SubscriptionStatus,
      currentPeriodStart: sn(r.current_period_start), currentPeriodEnd: sn(r.current_period_end),
      trialStart: sn(r.trial_start), trialEnd: sn(r.trial_end),
      cancelAtPeriodEnd: b(r.cancel_at_period_end), cancelAt: sn(r.cancel_at),
      canceledAt: sn(r.canceled_at), paymentFailedAt: sn(r.payment_failed_at),
      lastEventAt: sn(r.last_event_at), createdAt: s(r.created_at), updatedAt: s(r.updated_at),
    };
  }
  async getCurrentSubscription(): Promise<SubscriptionRecord | null> {
    const r = await this.q(
      `SELECT ${PostgresRepository.SUB_COLS} FROM subscriptions
        WHERE tenant_id = brandium_current_tenant()
        ORDER BY CASE WHEN status IN ('canceled','incomplete_expired') THEN 1 ELSE 0 END,
                 created_at DESC LIMIT 1`);
    return r[0] ? PostgresRepository.toSubscription(r[0]) : null;
  }
  async getSubscriptionByStripeId(stripeSubscriptionId: string): Promise<SubscriptionRecord | null> {
    const r = await this.q(
      `SELECT ${PostgresRepository.SUB_COLS} FROM subscriptions
        WHERE stripe_subscription_id = $1 AND tenant_id = brandium_current_tenant()`,
      [stripeSubscriptionId]);
    return r[0] ? PostgresRepository.toSubscription(r[0]) : null;
  }
  async upsertSubscription(sub: SubscriptionRecord): Promise<void> {
    await this.q(
      `INSERT INTO subscriptions (id, tenant_id, stripe_subscription_id, stripe_customer_id, stripe_price_id,
         plan_id, interval, status, current_period_start, current_period_end, trial_start, trial_end,
         cancel_at_period_end, cancel_at, canceled_at, payment_failed_at, last_event_at, created_at, updated_at)
       VALUES ($1::uuid, brandium_current_tenant(), $2,$3,$4,$5,$6,$7,$8::timestamptz,$9::timestamptz,
               $10::timestamptz,$11::timestamptz,$12::boolean,$13::timestamptz,$14::timestamptz,
               $15::timestamptz,$16::timestamptz,$17::timestamptz,$18::timestamptz)
       ON CONFLICT (stripe_subscription_id) DO UPDATE SET
         stripe_customer_id = EXCLUDED.stripe_customer_id, stripe_price_id = EXCLUDED.stripe_price_id,
         plan_id = EXCLUDED.plan_id, interval = EXCLUDED.interval, status = EXCLUDED.status,
         current_period_start = EXCLUDED.current_period_start, current_period_end = EXCLUDED.current_period_end,
         trial_start = EXCLUDED.trial_start, trial_end = EXCLUDED.trial_end,
         cancel_at_period_end = EXCLUDED.cancel_at_period_end, cancel_at = EXCLUDED.cancel_at,
         canceled_at = EXCLUDED.canceled_at, payment_failed_at = EXCLUDED.payment_failed_at,
         last_event_at = EXCLUDED.last_event_at, updated_at = EXCLUDED.updated_at
       WHERE subscriptions.tenant_id = EXCLUDED.tenant_id`,
      [sub.id, sub.stripeSubscriptionId, sub.stripeCustomerId, sub.stripePriceId, sub.planId, sub.interval,
        sub.status, sub.currentPeriodStart, sub.currentPeriodEnd, sub.trialStart, sub.trialEnd,
        sub.cancelAtPeriodEnd, sub.cancelAt, sub.canceledAt, sub.paymentFailedAt, sub.lastEventAt,
        sub.createdAt, sub.updatedAt]);
  }

  private static readonly PAY_COLS = `id::text AS id, tenant_id::text AS tenant_id, stripe_invoice_id,
    stripe_subscription_id, stripe_customer_id, number, status,
    amount_due_cents::int AS amount_due_cents, amount_paid_cents::int AS amount_paid_cents, currency,
    ${TS('period_start')} AS period_start, ${TS('period_end')} AS period_end,
    hosted_invoice_url, invoice_pdf_url, ${TS('paid_at')} AS paid_at,
    ${TS('last_event_at')} AS last_event_at, ${TS('created_at')} AS created_at, ${TS('updated_at')} AS updated_at`;

  private static toPayment(r: Row): PaymentRecord {
    return {
      id: s(r.id), tenantId: s(r.tenant_id), stripeInvoiceId: s(r.stripe_invoice_id),
      stripeSubscriptionId: sn(r.stripe_subscription_id), stripeCustomerId: sn(r.stripe_customer_id),
      number: sn(r.number), status: sn(r.status),
      amountDueCents: n(r.amount_due_cents), amountPaidCents: n(r.amount_paid_cents),
      currency: s(r.currency), periodStart: sn(r.period_start), periodEnd: sn(r.period_end),
      hostedInvoiceUrl: sn(r.hosted_invoice_url), invoicePdfUrl: sn(r.invoice_pdf_url),
      paidAt: sn(r.paid_at), lastEventAt: sn(r.last_event_at),
      createdAt: s(r.created_at), updatedAt: s(r.updated_at),
    };
  }
  async listPaymentRecords(limit = 24): Promise<PaymentRecord[]> {
    const r = await this.q(
      `SELECT ${PostgresRepository.PAY_COLS} FROM payment_records
        WHERE tenant_id = brandium_current_tenant() ORDER BY created_at DESC LIMIT $1::int`, [limit]);
    return r.map(PostgresRepository.toPayment);
  }
  async upsertPaymentRecord(p: PaymentRecord): Promise<void> {
    await this.q(
      `INSERT INTO payment_records (id, tenant_id, stripe_invoice_id, stripe_subscription_id, stripe_customer_id,
         number, status, amount_due_cents, amount_paid_cents, currency, period_start, period_end,
         hosted_invoice_url, invoice_pdf_url, paid_at, last_event_at, created_at, updated_at)
       VALUES ($1::uuid, brandium_current_tenant(), $2,$3,$4,$5,$6,$7::int,$8::int,$9,
               $10::timestamptz,$11::timestamptz,$12,$13,$14::timestamptz,$15::timestamptz,
               $16::timestamptz,$17::timestamptz)
       ON CONFLICT (stripe_invoice_id) DO UPDATE SET
         stripe_subscription_id = EXCLUDED.stripe_subscription_id,
         stripe_customer_id = EXCLUDED.stripe_customer_id, number = EXCLUDED.number,
         status = EXCLUDED.status, amount_due_cents = EXCLUDED.amount_due_cents,
         amount_paid_cents = EXCLUDED.amount_paid_cents, currency = EXCLUDED.currency,
         period_start = EXCLUDED.period_start, period_end = EXCLUDED.period_end,
         hosted_invoice_url = EXCLUDED.hosted_invoice_url, invoice_pdf_url = EXCLUDED.invoice_pdf_url,
         paid_at = EXCLUDED.paid_at, last_event_at = EXCLUDED.last_event_at, updated_at = EXCLUDED.updated_at
       WHERE payment_records.tenant_id = EXCLUDED.tenant_id`,
      [p.id, p.stripeInvoiceId, p.stripeSubscriptionId, p.stripeCustomerId, p.number, p.status,
        p.amountDueCents, p.amountPaidCents, p.currency, p.periodStart, p.periodEnd,
        p.hostedInvoiceUrl, p.invoicePdfUrl, p.paidAt, p.lastEventAt, p.createdAt, p.updatedAt]);
  }

  async recordBillingEvent(e: BillingEventRecord): Promise<boolean> {
    const r = await this.qg(
      `INSERT INTO subscription_events (stripe_event_id, type, tenant_id, event_created_at, processed_at, outcome, detail)
       VALUES ($1,$2,$3::uuid,$4::timestamptz,$5::timestamptz,$6,$7)
       ON CONFLICT (stripe_event_id) DO NOTHING RETURNING stripe_event_id`,
      [e.stripeEventId, e.type, e.tenantId, e.eventCreatedAt, e.processedAt, e.outcome, e.detail]);
    return r.length > 0;
  }
  async updateBillingEventOutcome(
    stripeEventId: string, outcome: BillingEventRecord['outcome'], detail: string, tenantId: string | null,
  ): Promise<void> {
    await this.qg(
      `UPDATE subscription_events SET outcome = $2, detail = $3,
         tenant_id = COALESCE($4::uuid, tenant_id) WHERE stripe_event_id = $1`,
      [stripeEventId, outcome, detail.slice(0, 500), tenantId]);
  }
  async listBillingEvents(limit = 50): Promise<BillingEventRecord[]> {
    const r = await this.qg(
      `SELECT stripe_event_id, type, tenant_id::text AS tenant_id,
              ${TS('event_created_at')} AS event_created_at, ${TS('processed_at')} AS processed_at,
              outcome, detail
         FROM subscription_events ORDER BY processed_at DESC LIMIT $1::int`, [limit]);
    return r.map((x) => ({
      stripeEventId: s(x.stripe_event_id), type: s(x.type), tenantId: sn(x.tenant_id),
      eventCreatedAt: s(x.event_created_at), processedAt: s(x.processed_at),
      outcome: s(x.outcome) as BillingEventRecord['outcome'], detail: s(x.detail),
    }));
  }

  private static toTrial(r: Row): TrialRecord {
    return {
      tenantId: s(r.tenant_id), planId: s(r.plan_id) as PlanId,
      startedAt: s(r.started_at), endsAt: s(r.ends_at), emailHash: s(r.email_hash),
      convertedAt: sn(r.converted_at), createdAt: s(r.created_at), updatedAt: s(r.updated_at),
    };
  }
  async getTrial(): Promise<TrialRecord | null> {
    const r = await this.q(
      `SELECT tenant_id::text AS tenant_id, plan_id, ${TS('started_at')} AS started_at,
              ${TS('ends_at')} AS ends_at, email_hash, ${TS('converted_at')} AS converted_at,
              ${TS('created_at')} AS created_at, ${TS('updated_at')} AS updated_at
         FROM billing_trials WHERE tenant_id = brandium_current_tenant()`);
    return r[0] ? PostgresRepository.toTrial(r[0]) : null;
  }
  async upsertTrial(t: TrialRecord): Promise<void> {
    await this.q(
      `INSERT INTO billing_trials (tenant_id, plan_id, started_at, ends_at, email_hash, converted_at, created_at, updated_at)
       VALUES (brandium_current_tenant(),$1,$2::timestamptz,$3::timestamptz,$4,$5::timestamptz,$6::timestamptz,$7::timestamptz)
       ON CONFLICT (tenant_id) DO UPDATE SET plan_id = EXCLUDED.plan_id, started_at = EXCLUDED.started_at,
         ends_at = EXCLUDED.ends_at, email_hash = EXCLUDED.email_hash,
         converted_at = EXCLUDED.converted_at, updated_at = EXCLUDED.updated_at`,
      [t.planId, t.startedAt, t.endsAt, t.emailHash, t.convertedAt, t.createdAt, t.updatedAt]);
  }
  async trialExistsForEmailHash(emailHash: string, exceptTenantId: string): Promise<boolean> {
    return this.withPgContext({ tenantId: null, trialEmailHash: emailHash }, async () => {
      const r = await this.q(
        'SELECT count(*)::int AS n FROM billing_trials WHERE email_hash = $1 AND tenant_id <> $2::uuid',
        [emailHash, exceptTenantId]);
      return n(r[0]!.n) > 0;
    });
  }

  /** Las copias de PostgreSQL se hacen a nivel de infraestructura (pg_dump / copias gestionadas), no desde la aplicación. */
  async backupTo(): Promise<void> {
    throw new Error('Las copias de seguridad de PostgreSQL se gestionan con pg_dump o con las copias del proveedor (ver docs/POSTGRES.md)');
  }
}
