import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { DatabaseSync } from 'node:sqlite';
import type {
  FinanceEntry, Ingredient, IngredientLocationStock, InventoryMovement, MovementType, PriceHistoryEntry, Purchase, PurchaseLineInput, PurchaseStatus,
  Recipe, RecipeLine, Supplier,
} from '../shared/types.ts';
import type { UnitCode } from '../shared/engine/units.ts';
import type { Repository } from './repository.ts';
import type { AccountsStore } from './accountsStore.ts';
import type { AuditEntry, AuthTokenPurpose, AuthTokenRecord, NotificationRecord, RecoveryCodeRecord, SessionRecord, TwoFactorRecord, UserRecord, Role } from '../shared/accounts.ts';
import { DEFAULT_TENANT_ID, DEFAULT_TENANT_NAME, type Invitation, type Membership, type MembershipView, type Tenant, type TenantRole } from '../shared/tenancy.ts';
import { currentTenantId } from '../tenancy/context.ts';
import type {
  BillingCustomerRecord, BillingEventRecord, BillingStore, PaymentRecord, SubscriptionRecord, TrialRecord,
} from '../billing/store.ts';
import type { BillingInterval, PlanId, SubscriptionStatus } from '../shared/billing.ts';
import type {
  CookieConsentRecord, LegalAcceptanceRecord, PrivacyRequestEventRecord, PrivacyRequestRecord,
  PrivacyStore, SecurityIncidentRecord,
} from '../privacy/store.ts';
import type { BetaStore, FeedbackRecord } from '../beta/store.ts';
import type { SaleHistoryEntry, SaleListFilter, SaleProductMapping, SaleRecord, SalesStore } from '../sales/store.ts';
import type {
  ImportColumnMappingRecord, ImportJobItemRecord, ImportJobRecord, InvoiceDraftRecord,
  ProductCatalogRecord, SmartImportStore,
} from '../imports/store.ts';
import type { SmartImportKind } from '../imports/definitions.ts';
import type { ReportRunRecord, ReportScheduleRecord, ScheduledReportsStore } from '../reports/store.ts';
import type { DepositRecord, DepositsStore } from '../deposits/store.ts';
import type { LocationRecord, LocationsStore } from '../locations/store.ts';
import type {
  SupplierDirectoryAdminStore, SupplierDirectoryEntryRecord,
  SupplierDirectoryStore, SupplierDirectorySuggestionRecord,
} from '../supplier-directory/store.ts';
import type { SupplierSuggestionStatus } from '../shared/supplierDirectory.ts';
import { Decimal } from '../shared/engine/decimal.ts';

/**
 * Implementación SQLite (módulo integrado de Node, sin dependencias).
 * Los importes se guardan como TEXTO decimal exacto, nunca como REAL.
 * Todas las consultas usan parámetros enlazados (sin concatenar SQL).
 */

/** Versión del esquema (PRAGMA user_version). 0 = bases de las fases 1 y 2 (sin inventario ni compras). */
export const SCHEMA_VERSION = 19;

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


/** Migración v4 (S2): empresas, membresías e invitaciones. El tenant_id se añade a cada tabla de empresa. */
const MIGRATION_V4_TABLES = `
CREATE TABLE IF NOT EXISTS tenants (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  legal_name TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended')),
  config TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS memberships (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner','admin','manager','employee')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_memberships_user ON memberships(user_id);
CREATE TABLE IF NOT EXISTS invitations (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner','admin','manager','employee')),
  token_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','revoked','expired')),
  invited_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  expires_at TEXT NOT NULL,
  accepted_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_invitations_token ON invitations(token_hash);
CREATE UNIQUE INDEX IF NOT EXISTS idx_invitations_pending ON invitations(tenant_id, lower(email)) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_invitations_tenant ON invitations(tenant_id, status);
`;

/** Migración v5 (S3): verificación de correo, tokens de un solo uso y límites persistentes.
 *  Identidad global (sin tenant_id), como users/sessions. */
const MIGRATION_V5_TABLES = `
CREATE TABLE IF NOT EXISTS auth_tokens (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose    TEXT NOT NULL CHECK (purpose IN ('verify_email','password_reset')),
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  used_at    TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_auth_tokens_user ON auth_tokens(user_id, purpose);
CREATE TABLE IF NOT EXISTS auth_events (
  key TEXT NOT NULL,
  at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_auth_events_key_at ON auth_events(key, at);
CREATE INDEX IF NOT EXISTS idx_auth_events_at ON auth_events(at);
`;

/** Migración v6 (S4): facturación Stripe. Representación sincronizada; Stripe manda.
 *  Sin RLS en SQLite: el aislamiento lo aplican las consultas acotadas por tenant_id.
 *  En PostgreSQL manda la migración 0004 con RLS + FORCE. billing_events es global
 *  (idempotencia de webhooks, que llegan sin sesión) y billing_plans es catálogo. */
const MIGRATION_V6_TABLES = `
CREATE TABLE IF NOT EXISTS billing_plans (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  monthly_price_cents INTEGER NOT NULL CHECK (monthly_price_cents >= 0),
  currency TEXT NOT NULL DEFAULT 'eur',
  max_locations INTEGER NOT NULL CHECK (max_locations >= 1),
  max_users INTEGER CHECK (max_users IS NULL OR max_users >= 1),
  purchasable INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS billing_customers (
  tenant_id TEXT PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  stripe_customer_id TEXT NOT NULL UNIQUE,
  email TEXT,
  name TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS subscriptions (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  stripe_subscription_id TEXT NOT NULL UNIQUE,
  stripe_customer_id TEXT NOT NULL,
  stripe_price_id TEXT,
  plan_id TEXT CHECK (plan_id IS NULL OR plan_id IN ('esencial','profesional','grupo')),
  interval TEXT CHECK (interval IS NULL OR interval IN ('month','year')),
  status TEXT NOT NULL CHECK (status IN ('trialing','active','past_due','unpaid','canceled','incomplete','incomplete_expired','paused')),
  current_period_start TEXT,
  current_period_end TEXT,
  trial_start TEXT,
  trial_end TEXT,
  cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
  cancel_at TEXT,
  canceled_at TEXT,
  payment_failed_at TEXT,
  last_event_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_subscriptions_tenant ON subscriptions(tenant_id, created_at DESC);
CREATE TABLE IF NOT EXISTS subscription_events (
  stripe_event_id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  tenant_id TEXT REFERENCES tenants(id) ON DELETE SET NULL,
  event_created_at TEXT NOT NULL,
  processed_at TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('processed','ignored','duplicate','stale','error')),
  detail TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_subscription_events_tenant ON subscription_events(tenant_id, processed_at DESC);
CREATE TABLE IF NOT EXISTS payment_records (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  stripe_invoice_id TEXT NOT NULL UNIQUE,
  stripe_subscription_id TEXT,
  stripe_customer_id TEXT,
  number TEXT,
  status TEXT,
  amount_due_cents INTEGER NOT NULL DEFAULT 0,
  amount_paid_cents INTEGER NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'eur',
  period_start TEXT,
  period_end TEXT,
  hosted_invoice_url TEXT,
  invoice_pdf_url TEXT,
  paid_at TEXT,
  last_event_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_payment_records_tenant ON payment_records(tenant_id, created_at DESC);
CREATE TABLE IF NOT EXISTS billing_trials (
  tenant_id TEXT PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  plan_id TEXT NOT NULL CHECK (plan_id IN ('esencial','profesional','grupo')),
  started_at TEXT NOT NULL,
  ends_at TEXT NOT NULL,
  email_hash TEXT NOT NULL,
  converted_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_billing_trials_email ON billing_trials(email_hash);
`;
/** Migración v7 (S5): notificaciones persistentes por empresa. Sin RLS en SQLite:
 *  el aislamiento lo aplican las consultas acotadas por tenant_id. En PostgreSQL
 *  manda la migración 0005 con RLS + FORCE. */
const MIGRATION_V7_TABLES = `
CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  dedupe_key TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('finance','food_cost','inventory','subscription','invitation','admin')),
  severity TEXT NOT NULL DEFAULT 'info' CHECK (severity IN ('info','warn','bad')),
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  link TEXT,
  read_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (tenant_id, dedupe_key)
);
CREATE INDEX IF NOT EXISTS idx_notifications_tenant_created ON notifications(tenant_id, created_at DESC);
`;

/** Migración v8 (S6): privacidad — aceptaciones documentales, solicitudes de derechos,
 *  decisiones de cookies e incidentes. Sin RLS en SQLite: aislamiento por tenant_id
 *  en las consultas. En PostgreSQL manda la migración 0006 con RLS + FORCE. */
const MIGRATION_V8_TABLES = `
CREATE TABLE IF NOT EXISTS legal_acceptances (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  document_id TEXT NOT NULL CHECK (document_id IN ('privacy_policy','terms','dpa','cookie_policy')),
  document_version TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('contractual','consent','acknowledgement')),
  method TEXT NOT NULL,
  evidence TEXT NOT NULL DEFAULT '{}',
  accepted_at TEXT NOT NULL,
  UNIQUE (tenant_id, user_id, document_id, document_version, kind)
);
CREATE TABLE IF NOT EXISTS privacy_requests (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  requester_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK (type IN ('access','rectification','erasure','restriction','portability','objection','withdraw_consent')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','in_progress','resolved','rejected')),
  details TEXT NOT NULL DEFAULT '',
  assigned_to TEXT,
  resolution TEXT,
  due_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_privacy_requests_tenant ON privacy_requests(tenant_id, created_at DESC);
CREATE TABLE IF NOT EXISTS privacy_request_events (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  request_id TEXT NOT NULL REFERENCES privacy_requests(id) ON DELETE CASCADE,
  actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS cookie_consents (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  action TEXT NOT NULL CHECK (action IN ('accept_all','reject_non_essential','configure','withdraw')),
  preferences TEXT NOT NULL DEFAULT '{}',
  policy_version TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cookie_consents_user ON cookie_consents(tenant_id, user_id, created_at DESC);
CREATE TABLE IF NOT EXISTS security_incidents (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  detected_at TEXT NOT NULL,
  type TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  data_categories TEXT NOT NULL DEFAULT '',
  affected_users_count INTEGER NOT NULL DEFAULT 0,
  risk_level TEXT NOT NULL DEFAULT 'medium' CHECK (risk_level IN ('low','medium','high','critical')),
  measures TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'detected' CHECK (status IN ('detected','investigating','contained','notified','resolved')),
  authority_notification_due_at TEXT NOT NULL,
  authority_notified_at TEXT,
  users_notified_at TEXT,
  resolution TEXT,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_security_incidents_tenant ON security_incidents(tenant_id, detected_at DESC);
`;

/** Migración v9 (S8): beta privada — feedback de clientes piloto por empresa.
 *  Sin RLS en SQLite: aislamiento por tenant_id en las consultas.
 *  En PostgreSQL manda la migración 0007 con RLS + FORCE. */
const MIGRATION_V9_TABLES = `
CREATE TABLE IF NOT EXISTS beta_feedback (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  author_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('problem','technical_error','feature_request','usability','improvement','rating')),
  severity TEXT NOT NULL DEFAULT 'medium' CHECK (severity IN ('critical','high','medium','low')),
  module TEXT NOT NULL DEFAULT 'other' CHECK (module IN ('dashboard','kitchen','inventory','purchases','finance','reports','ai','onboarding','notifications','settings','billing','privacy','help','other')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','in_progress','resolved','closed')),
  title TEXT NOT NULL,
  details TEXT NOT NULL DEFAULT '',
  satisfaction INTEGER CHECK (satisfaction IS NULL OR satisfaction BETWEEN 1 AND 5),
  resolution TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_beta_feedback_tenant ON beta_feedback(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_beta_feedback_author ON beta_feedback(tenant_id, author_user_id, created_at DESC);
`;
/** Migración v10 (Brandium Sales): ventas/devoluciones, correspondencias TPV→receta
 *  e historial. Sin RLS en SQLite: aislamiento por tenant_id en las consultas.
 *  En PostgreSQL manda la migración 0008 con RLS + FORCE. Importes como TEXTO
 *  decimal exacto; coste por ración congelado (snapshot) en cada registro. */
const MIGRATION_V10_TABLES = `
CREATE TABLE IF NOT EXISTS sales_records (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  recipe_id TEXT REFERENCES recipes(id) ON DELETE SET NULL,
  product_name TEXT NOT NULL,
  external_id TEXT,
  source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','csv','xlsx')),
  kind TEXT NOT NULL DEFAULT 'sale' CHECK (kind IN ('sale','return')),
  quantity TEXT NOT NULL,
  unit_price_gross TEXT NOT NULL,
  vat_rate_pct TEXT NOT NULL,
  discount_pct TEXT NOT NULL DEFAULT '0',
  cost_per_serving_snapshot TEXT,
  notes TEXT NOT NULL DEFAULT '',
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_sales_records_tenant_date ON sales_records(tenant_id, date DESC, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sales_records_tenant_recipe ON sales_records(tenant_id, recipe_id, date DESC);
CREATE INDEX IF NOT EXISTS idx_sales_records_pending ON sales_records(tenant_id, date DESC) WHERE recipe_id IS NULL AND deleted_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_sales_records_external ON sales_records(tenant_id, external_id)
  WHERE external_id IS NOT NULL AND deleted_at IS NULL;
CREATE TABLE IF NOT EXISTS sales_product_mappings (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  external_name TEXT NOT NULL,
  normalized_name TEXT NOT NULL,
  recipe_id TEXT NOT NULL REFERENCES recipes(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (tenant_id, normalized_name)
);
CREATE INDEX IF NOT EXISTS idx_sales_mappings_recipe ON sales_product_mappings(tenant_id, recipe_id);
CREATE TABLE IF NOT EXISTS sales_history (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  sale_id TEXT NOT NULL REFERENCES sales_records(id) ON DELETE CASCADE,
  action TEXT NOT NULL CHECK (action IN ('create','update','delete','import','link')),
  before_json TEXT,
  after_json TEXT,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sales_history_sale ON sales_history(tenant_id, sale_id, created_at);
CREATE INDEX IF NOT EXISTS idx_sales_history_tenant ON sales_history(tenant_id, created_at DESC);
`;
/** Migración v11 (Importación Inteligente): trabajos/items de importación,
 *  catálogo de productos, correspondencias de columnas y borradores de factura.
 *  Sin RLS en SQLite: aislamiento por tenant_id. En PostgreSQL manda 0009. */
const MIGRATION_V11_TABLES = `
CREATE TABLE IF NOT EXISTS import_jobs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('ingredients','recipes','products','suppliers','purchase-prices','initial-stock','sales')),
  status TEXT NOT NULL CHECK (status IN ('completed','failed','reverted')),
  filename TEXT NOT NULL DEFAULT '',
  format TEXT NOT NULL CHECK (format IN ('csv','xlsx','manual')),
  file_sha256 TEXT,
  total_rows INTEGER NOT NULL DEFAULT 0,
  imported_rows INTEGER NOT NULL DEFAULT 0,
  skipped_rows INTEGER NOT NULL DEFAULT 0,
  error_rows INTEGER NOT NULL DEFAULT 0,
  duplicate_rows INTEGER NOT NULL DEFAULT 0,
  warning_count INTEGER NOT NULL DEFAULT 0,
  summary_json TEXT NOT NULL DEFAULT '{}',
  error_message TEXT,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  completed_at TEXT,
  reverted_at TEXT,
  reverted_by TEXT REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_import_jobs_tenant_created ON import_jobs(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_import_jobs_tenant_kind ON import_jobs(tenant_id, kind, created_at DESC);
CREATE TABLE IF NOT EXISTS import_job_items (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  job_id TEXT NOT NULL REFERENCES import_jobs(id) ON DELETE CASCADE,
  row_number INTEGER,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('create','update','stock','price','sale','mapping')),
  before_json TEXT,
  after_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_import_job_items_job ON import_job_items(tenant_id, job_id);
CREATE INDEX IF NOT EXISTS idx_import_job_items_entity ON import_job_items(tenant_id, entity_type, entity_id);
CREATE TABLE IF NOT EXISTS product_catalog (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  normalized_name TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT '',
  selling_price_gross TEXT,
  vat_rate_pct TEXT,
  recipe_id TEXT REFERENCES recipes(id) ON DELETE SET NULL,
  active INTEGER NOT NULL DEFAULT 1,
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (tenant_id, normalized_name)
);
CREATE INDEX IF NOT EXISTS idx_product_catalog_tenant_name ON product_catalog(tenant_id, name COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_product_catalog_recipe ON product_catalog(tenant_id, recipe_id);
CREATE TABLE IF NOT EXISTS import_column_mappings (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  header TEXT NOT NULL,
  normalized_header TEXT NOT NULL,
  field_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (tenant_id, kind, normalized_header)
);
CREATE INDEX IF NOT EXISTS idx_import_column_mappings_kind ON import_column_mappings(tenant_id, kind);
CREATE TABLE IF NOT EXISTS invoice_drafts (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('ocr_not_configured','extracted','reviewed','confirmed','failed')),
  ocr_provider TEXT,
  filename TEXT NOT NULL DEFAULT '',
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  file_sha256 TEXT NOT NULL,
  extraction_json TEXT,
  reviewed_json TEXT,
  error_message TEXT,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  confirmed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_invoice_drafts_tenant_created ON invoice_drafts(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_invoice_drafts_tenant_status ON invoice_drafts(tenant_id, status, created_at DESC);
`;

/** Migración v12 (informes programados): programaciones e historial de
 *  ejecuciones con snapshot del informe. Sin RLS en SQLite: aislamiento por
 *  tenant_id. En PostgreSQL manda 0010 con RLS + FORCE. */
const MIGRATION_V12_TABLES = `
CREATE TABLE IF NOT EXISTS report_schedules (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  report_id TEXT NOT NULL CHECK (report_id IN ('costs','inventory','purchases','movements','result')),
  format TEXT NOT NULL CHECK (format IN ('csv','pdf')),
  frequency TEXT NOT NULL CHECK (frequency IN ('daily','weekly','monthly')),
  day_of_week INTEGER CHECK (day_of_week IS NULL OR day_of_week BETWEEN 1 AND 7),
  day_of_month INTEGER CHECK (day_of_month IS NULL OR day_of_month BETWEEN 1 AND 28),
  time_of_day TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'Europe/Madrid',
  recipients_json TEXT NOT NULL DEFAULT '[]',
  active INTEGER NOT NULL DEFAULT 1,
  last_run_at TEXT,
  next_run_at TEXT,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_report_schedules_tenant_due ON report_schedules(tenant_id, active, next_run_at);
CREATE TABLE IF NOT EXISTS report_runs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  schedule_id TEXT REFERENCES report_schedules(id) ON DELETE SET NULL,
  report_id TEXT NOT NULL CHECK (report_id IN ('costs','inventory','purchases','movements','result')),
  format TEXT NOT NULL CHECK (format IN ('csv','pdf')),
  status TEXT NOT NULL CHECK (status IN ('generated','sent','email_unavailable','failed')),
  delivery_status TEXT NOT NULL CHECK (delivery_status IN ('not_requested','sent','unavailable','failed')),
  recipients_json TEXT NOT NULL DEFAULT '[]',
  scheduled_for TEXT NOT NULL,
  generated_at TEXT NOT NULL,
  report_json TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_report_runs_tenant_created ON report_runs(tenant_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_report_runs_schedule_due ON report_runs(tenant_id, schedule_id, scheduled_for) WHERE schedule_id IS NOT NULL;
`;

/** Migración v13 (fianzas): depósitos/garantías por empresa. Una fianza no
 *  es gasto ni ingreso (dinero inmovilizado recuperable): tabla propia, sin
 *  tocar finance_entries. Importes como TEXTO decimal exacto. Sin RLS en
 *  SQLite: aislamiento por tenant_id. En PostgreSQL manda 0011 con RLS. */
const MIGRATION_V13_TABLES = `
CREATE TABLE IF NOT EXISTS deposits (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  concept TEXT NOT NULL CHECK (concept IN ('rent','supplier','utility','other')),
  counterparty TEXT NOT NULL DEFAULT '',
  amount TEXT NOT NULL,
  delivered_at TEXT NOT NULL,
  due_at TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','returned','partially_returned','retained')),
  returned_amount TEXT NOT NULL DEFAULT '0',
  retained_amount TEXT NOT NULL DEFAULT '0',
  returned_at TEXT,
  notes TEXT NOT NULL DEFAULT '',
  events_json TEXT NOT NULL DEFAULT '[]',
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_deposits_tenant_status_due ON deposits(tenant_id, status, due_at);
CREATE INDEX IF NOT EXISTS idx_deposits_tenant_created ON deposits(tenant_id, created_at);
`;
/** Migración v14 (multilocal): locales por empresa y location_id en los
 *  registros operativos. Sin RLS en SQLite: aislamiento por tenant_id y
 *  FK compuesta emulada en consultas. En PostgreSQL manda 0012 con RLS. */
const MIGRATION_V14_TABLES = `
CREATE TABLE IF NOT EXISTS locations (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  address TEXT,
  is_primary INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (tenant_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_locations_one_primary ON locations(tenant_id) WHERE is_primary = 1;
CREATE INDEX IF NOT EXISTS idx_locations_tenant_active ON locations(tenant_id, active, is_primary);
`;
/** Migración v15 (stock por local): existencias y mínimo por
 *  (empresa, ingrediente, local) como TEXTO decimal exacto. El mínimo es
 *  por local; ingredients.stock_base/min_stock_base quedan como totales
 *  exactos resincronizados. Sin RLS en SQLite: aislamiento por tenant_id
 *  y FK compuestas. En PostgreSQL manda 0013 con RLS + FORCE. */
const MIGRATION_V15_TABLES = `
CREATE UNIQUE INDEX IF NOT EXISTS idx_ingredients_tenant_id ON ingredients(tenant_id, id);
CREATE TABLE IF NOT EXISTS ingredient_location_stock (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  ingredient_id TEXT NOT NULL,
  location_id TEXT NOT NULL,
  stock_base TEXT NOT NULL DEFAULT '0',
  min_stock_base TEXT NOT NULL DEFAULT '0',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, ingredient_id, location_id),
  FOREIGN KEY (tenant_id, ingredient_id) REFERENCES ingredients(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, location_id) REFERENCES locations(tenant_id, id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS idx_ingredient_location_stock_tenant_location
  ON ingredient_location_stock(tenant_id, location_id);
`;

/** Migración v18 (2FA TOTP): verificación en dos pasos por usuario.
 *  Identidad global (sin tenant_id), como users/sessions/auth_tokens: el login
 *  ocurre antes de elegir empresa. El secreto solo vive CIFRADO
 *  (AES-256-GCM, clave en el entorno; src/services/totp.ts) y los códigos de
 *  recuperación solo hasheados (SHA-256). En PostgreSQL manda 0016. */
const MIGRATION_V18_TABLES = `
CREATE TABLE IF NOT EXISTS user_two_factor (
  user_id           TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  secret_ciphertext TEXT NOT NULL,
  status            TEXT NOT NULL CHECK (status IN ('pending','enabled')),
  last_used_counter INTEGER,
  pending_expires_at TEXT,
  created_at        TEXT NOT NULL,
  confirmed_at      TEXT,
  updated_at        TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS user_recovery_codes (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash  TEXT NOT NULL,
  created_at TEXT NOT NULL,
  used_at    TEXT,
  UNIQUE (user_id, code_hash)
);
CREATE INDEX IF NOT EXISTS idx_recovery_codes_user ON user_recovery_codes(user_id);
`;

/** Migración v19 (directorio de proveedores): fichas globales de Descubrir
 *  (solo verified se lista; is_example rechazado: las ficticias viven solo
 *  en la demo en memoria), categorías/provincias muchos a muchos,
 *  propuestas por empresa, suppliers.directory_entry_id con único parcial
 *  por empresa y locations.province_code. Sin RLS en SQLite: el servicio
 *  filtra verified y las propuestas van por tenant_id. En PostgreSQL
 *  manda 0018 con RLS + FORCE y escritura solo del rol admin. */
const MIGRATION_V19_TABLES = `
CREATE TABLE IF NOT EXISTS supplier_directory_entries (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 160),
  description TEXT NOT NULL DEFAULT '' CHECK (length(description) <= 1000),
  contact_name TEXT,
  phone TEXT,
  email TEXT,
  website TEXT,
  tax_id TEXT,
  min_order_amount TEXT,
  min_order_note TEXT,
  delivery_days TEXT NOT NULL DEFAULT '[]',
  delivery_window TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','verified','suspended','retired')),
  consent_at TEXT,
  consent_note TEXT,
  verified_at TEXT,
  verified_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  featured_from TEXT,
  featured_until TEXT,
  is_example INTEGER NOT NULL DEFAULT 0 CHECK (is_example = 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (status <> 'verified' OR (consent_at IS NOT NULL AND consent_note IS NOT NULL)),
  CHECK ((featured_from IS NULL) = (featured_until IS NULL)),
  CHECK (featured_from IS NULL OR featured_until >= featured_from)
);
CREATE INDEX IF NOT EXISTS idx_supplier_directory_status_name
  ON supplier_directory_entries(status, name COLLATE NOCASE);
CREATE TABLE IF NOT EXISTS supplier_directory_categories (
  entry_id TEXT NOT NULL REFERENCES supplier_directory_entries(id) ON DELETE CASCADE,
  category TEXT NOT NULL CHECK (category IN
    ('carne','pescado','fruta_verdura','bebidas','congelados','limpieza')),
  PRIMARY KEY (entry_id, category)
);
CREATE INDEX IF NOT EXISTS idx_supplier_directory_categories_category
  ON supplier_directory_categories(category, entry_id);
CREATE TABLE IF NOT EXISTS supplier_directory_provinces (
  entry_id TEXT NOT NULL REFERENCES supplier_directory_entries(id) ON DELETE CASCADE,
  province_code TEXT NOT NULL CHECK (province_code IN ('01','02','03','04','05','06','07','08','09','10','11','12','13','14','15','16','17','18','19','20','21','22','23','24','25','26','27','28','29','30','31','32','33','34','35','36','37','38','39','40','41','42','43','44','45','46','47','48','49','50','51','52')),
  PRIMARY KEY (entry_id, province_code)
);
CREATE INDEX IF NOT EXISTS idx_supplier_directory_provinces_province
  ON supplier_directory_provinces(province_code, entry_id);
CREATE TABLE IF NOT EXISTS supplier_directory_suggestions (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 160),
  category TEXT NOT NULL CHECK (category IN
    ('carne','pescado','fruta_verdura','bebidas','congelados','limpieza')),
  province_code TEXT NOT NULL CHECK (province_code IN ('01','02','03','04','05','06','07','08','09','10','11','12','13','14','15','16','17','18','19','20','21','22','23','24','25','26','27','28','29','30','31','32','33','34','35','36','37','38','39','40','41','42','43','44','45','46','47','48','49','50','51','52')),
  contact TEXT,
  notes TEXT NOT NULL DEFAULT '' CHECK (length(notes) <= 500),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','reviewing','accepted','rejected')),
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_supplier_directory_suggestions_tenant
  ON supplier_directory_suggestions(tenant_id, created_at DESC);
`;

const TENANT_TABLES = [
  'suppliers', 'ingredients', 'recipes', 'recipe_lines', 'purchases', 'purchase_lines',
  'ingredient_price_history', 'inventory_movements', 'finance_entries', 'audit_log',
] as const;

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

export class SqliteRepository implements Repository, AccountsStore, BillingStore, PrivacyStore, BetaStore, SalesStore, SmartImportStore, ScheduledReportsStore, DepositsStore, LocationsStore, SupplierDirectoryStore, SupplierDirectoryAdminStore {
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
    if (version < 4) {
      if (version >= 1) this.backupBeforeMigration(path, 4);
      this.db.exec('BEGIN');
      try {
        this.migrateV4();
        this.db.exec('PRAGMA user_version = 4');
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }
    if (version < 5) {
      if (version >= 1) this.backupBeforeMigration(path, 5);
      this.db.exec('BEGIN');
      try {
        this.addColumn('users', 'email_verified_at', 'TEXT');
        // Los usuarios anteriores a S3 quedan verificados (ya entraban con su contraseña).
        this.db.exec('UPDATE users SET email_verified_at = created_at WHERE email_verified_at IS NULL');
        this.db.exec(MIGRATION_V5_TABLES);
        this.db.exec('PRAGMA user_version = 5');
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }
    if (version < 6) {
      if (version >= 1) this.backupBeforeMigration(path, 6);
      this.db.exec('BEGIN');
      try {
        this.db.exec(MIGRATION_V6_TABLES);
        // Catálogo de planes aprobados (49/79/99 € sin IVA): espejo de src/shared/billing.ts.
        const now = new Date().toISOString();
        const seed = this.db.prepare(
          `INSERT OR REPLACE INTO billing_plans
             (id, name, monthly_price_cents, currency, max_locations, max_users, purchasable, updated_at)
           VALUES (?,?,?,?,?,?,?,?)`,
        );
        seed.run('esencial', 'Esencial', 4900, 'eur', 1, 2, 1, now);
        seed.run('profesional', 'Profesional', 7900, 'eur', 1, 5, 1, now);
        seed.run('grupo', 'Grupo', 9900, 'eur', 3, null, 0, now);
        this.db.exec('PRAGMA user_version = 6');
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }
    if (version < 7) {
      if (version >= 1) this.backupBeforeMigration(path, 7);
      this.db.exec('BEGIN');
      try {
        this.db.exec(MIGRATION_V7_TABLES);
        this.db.exec('PRAGMA user_version = 7');
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }
    if (version < 8) {
      if (version >= 1) this.backupBeforeMigration(path, 8);
      this.db.exec('BEGIN');
      try {
        this.db.exec(MIGRATION_V8_TABLES);
        this.db.exec('PRAGMA user_version = 8');
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }
    if (version < 9) {
      if (version >= 1) this.backupBeforeMigration(path, 9);
      this.db.exec('BEGIN');
      try {
        this.db.exec(MIGRATION_V9_TABLES);
        this.db.exec('PRAGMA user_version = 9');
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }
    if (version < 10) {
      if (version >= 1) this.backupBeforeMigration(path, 10);
      this.db.exec('BEGIN');
      try {
        this.db.exec(MIGRATION_V10_TABLES);
        this.db.exec('PRAGMA user_version = 10');
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }
    if (version < 11) {
      if (version >= 1) this.backupBeforeMigration(path, 11);
      this.db.exec('BEGIN');
      try {
        this.db.exec(MIGRATION_V11_TABLES);
        this.db.exec('PRAGMA user_version = 11');
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }
    if (version < 12) {
      if (version >= 1) this.backupBeforeMigration(path, 12);
      this.db.exec('BEGIN');
      try {
        this.db.exec(MIGRATION_V12_TABLES);
        this.db.exec('PRAGMA user_version = 12');
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }
    if (version < 13) {
      if (version >= 1) this.backupBeforeMigration(path, 13);
      this.db.exec('BEGIN');
      try {
        this.db.exec(MIGRATION_V13_TABLES);
        this.db.exec('PRAGMA user_version = 13');
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }
    if (version < 14) {
      if (version >= 1) this.backupBeforeMigration(path, 14);
      this.db.exec('BEGIN');
      try {
        this.migrateV14();
        this.db.exec('PRAGMA user_version = 14');
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }
    if (version < 15) {
      if (version >= 1) this.backupBeforeMigration(path, 15);
      this.db.exec('BEGIN');
      try {
        this.migrateV15();
        this.db.exec('PRAGMA user_version = 15');
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }
    if (version < 16) {
      if (version >= 1) this.backupBeforeMigration(path, 16);
      this.db.exec('BEGIN');
      try {
        this.migrateV16();
        this.db.exec('PRAGMA user_version = 16');
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }
    if (version < 17) {
      if (version >= 1) this.backupBeforeMigration(path, 17);
      this.db.exec('BEGIN');
      try {
        this.migrateV17();
        this.db.exec('PRAGMA user_version = 17');
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }
    if (version < 18) {
      if (version >= 1) this.backupBeforeMigration(path, 18);
      this.db.exec('BEGIN');
      try {
        this.db.exec(MIGRATION_V18_TABLES);
        this.db.exec('PRAGMA user_version = 18');
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }
    if (version < 19) {
      if (version >= 1) this.backupBeforeMigration(path, 19);
      this.db.exec('BEGIN');
      try {
        this.migrateV19();
        this.db.exec('PRAGMA user_version = 19');
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }
  }


  /** v19 directorio de proveedores: tablas globales + propuestas por
   *  empresa, origen en suppliers y provincia en locations. */
  private migrateV19(): void {
    this.db.exec(MIGRATION_V19_TABLES);
    this.addColumn('suppliers', 'directory_entry_id',
      'TEXT REFERENCES supplier_directory_entries(id) ON DELETE SET NULL');
    this.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_suppliers_tenant_directory_entry
      ON suppliers(tenant_id, directory_entry_id) WHERE directory_entry_id IS NOT NULL`);
    this.addColumn('locations', 'province_code',
      "TEXT CHECK (province_code IS NULL OR province_code IN ('01','02','03','04','05','06','07','08','09','10','11','12','13','14','15','16','17','18','19','20','21','22','23','24','25','26','27','28','29','30','31','32','33','34','35','36','37','38','39','40','41','42','43','44','45','46','47','48','49','50','51','52'))");
  }

  /** v17 fianzas-proveedor: supplier_id opcional en deposits (NULL = solo
   *  texto libre; las fianzas existentes quedan así). FK simple a suppliers
   *  con RESTRICT como ingredientes; el servicio valida que el proveedor sea
   *  de la empresa. En PostgreSQL manda 0015 con FK compuesta y RLS. */
  private migrateV17(): void {
    this.addColumn('deposits', 'supplier_id', 'TEXT REFERENCES suppliers(id) ON DELETE RESTRICT');
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_deposits_tenant_supplier ON deposits(tenant_id, supplier_id)');
  }

  /** v16 informes por local: location_id en programaciones e historial
   *  (NULL = todos los locales; lo existente no cambia) y nombre del local
   *  al generar. Sin RLS en SQLite: aislamiento por tenant_id y el servicio
   *  valida que el local sea de la empresa. En PostgreSQL manda 0014. */
  private migrateV16(): void {
    this.addColumn('report_schedules', 'location_id', 'TEXT REFERENCES locations(id) ON DELETE RESTRICT');
    this.addColumn('report_runs', 'location_id', 'TEXT REFERENCES locations(id) ON DELETE RESTRICT');
    this.addColumn('report_runs', 'location_name', 'TEXT');
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_report_schedules_tenant_location ON report_schedules(tenant_id, location_id)');
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_report_runs_tenant_location ON report_runs(tenant_id, location_id)');
  }

  /** v15 stock por local: existencias y mínimo históricos al principal, sin pérdida. */
  private migrateV15(): void {
    this.db.exec(MIGRATION_V15_TABLES);
    const now = new Date().toISOString();
    const tenants = this.db.prepare('SELECT id, name FROM tenants').all() as Row[];
    const insertLoc = this.db.prepare(
      `INSERT OR IGNORE INTO locations (id, tenant_id, name, address, is_primary, active, created_at, updated_at)
       VALUES (?,?,?,NULL,1,1,?,?)`);
    for (const t of tenants) {
      const has = this.db.prepare('SELECT id FROM locations WHERE tenant_id = ? AND is_primary = 1').get(t.id as string);
      if (!has) insertLoc.run(randomUUID(), t.id as string, (t.name as string) || 'Local principal', now, now);
    }
    this.db.exec(
      `INSERT OR IGNORE INTO ingredient_location_stock
         (tenant_id, ingredient_id, location_id, stock_base, min_stock_base, created_at, updated_at)
       SELECT i.tenant_id, i.id, l.id, i.stock_base, i.min_stock_base, i.created_at, i.updated_at
         FROM ingredients i
         JOIN locations l ON l.tenant_id = i.tenant_id AND l.is_primary = 1`);
  }

  /** v14 multilocal: local principal por empresa e histórico asignado a él. */
  private migrateV14(): void {
    this.db.exec(MIGRATION_V14_TABLES);
    const now = new Date().toISOString();
    const tenants = this.db.prepare('SELECT id, name FROM tenants').all() as Row[];
    const insert = this.db.prepare(
      `INSERT OR IGNORE INTO locations (id, tenant_id, name, address, is_primary, active, created_at, updated_at)
       VALUES (?,?,?,NULL,1,1,?,?)`);
    for (const t of tenants) {
      const has = this.db.prepare('SELECT id FROM locations WHERE tenant_id = ? AND is_primary = 1').get(t.id as string);
      if (!has) insert.run(randomUUID(), t.id as string, (t.name as string) || 'Local principal', now, now);
    }
    for (const table of ['sales_records', 'purchases', 'inventory_movements', 'finance_entries', 'deposits']) {
      this.addColumn(table, 'location_id', 'TEXT REFERENCES locations(id) ON DELETE RESTRICT');
      this.db.exec(
        `UPDATE ${table} SET location_id = (SELECT l.id FROM locations l
           WHERE l.tenant_id = ${table}.tenant_id AND l.is_primary = 1)
          WHERE location_id IS NULL`);
      this.db.exec(`CREATE INDEX IF NOT EXISTS idx_${table}_tenant_location ON ${table}(tenant_id, location_id)`);
    }
  }

  /** Local principal de la empresa activa (null si aún no existe). */
  private primaryLocationId(): string | null {
    try {
      const r = this.db.prepare('SELECT id FROM locations WHERE tenant_id = ? AND is_primary = 1').get(this.tid()) as Row | undefined;
      return r ? r.id as string : null;
    } catch { return null; }
  }
  private locOrPrimary(id: string | null | undefined): string | null {
    return id ?? this.primaryLocationId();
  }

  /**
   * S2 en SQLite (desarrollo local): mismas empresas/membresías que PostgreSQL y tenant_id en cada
   * tabla de empresa, con los datos anteriores asignados a la empresa histórica. Sin RLS (SQLite no
   * tiene): el aislamiento lo aplican las consultas del repositorio, siempre acotadas por tenant_id.
   * En producción manda PostgreSQL con RLS + FORCE RLS.
   */
  private migrateV4(): void {
    this.db.exec(MIGRATION_V4_TABLES);
    const now = new Date().toISOString();
    const nameRow = this.db.prepare("SELECT value FROM settings WHERE key = 'businessName'").get() as Row | undefined;
    const legalRow = this.db.prepare("SELECT value FROM settings WHERE key = 'legalName'").get() as Row | undefined;
    const name = (nameRow?.value as string) || DEFAULT_TENANT_NAME;
    this.db.prepare('INSERT OR IGNORE INTO tenants (id, name, legal_name, status, config, created_at, updated_at) VALUES (?,?,?,?,?,?,?)')
      .run(DEFAULT_TENANT_ID, name, (legalRow?.value as string) || null, 'active', '{}', now, now);
    for (const table of TENANT_TABLES) {
      // SQLite no permite ADD COLUMN con REFERENCES y DEFAULT no nulo; la FK completa vive en PostgreSQL.
      this.addColumn(table, 'tenant_id', `TEXT NOT NULL DEFAULT '${DEFAULT_TENANT_ID}'`);
      this.db.exec(`CREATE INDEX IF NOT EXISTS idx_${table}_tenant ON ${table}(tenant_id)`);
    }
    // Ajustes por empresa: se reconstruye la tabla con PK (tenant_id, key).
    if (!this.hasColumn('settings', 'tenant_id')) {
      this.db.exec(`CREATE TABLE settings_v4 (
        tenant_id TEXT NOT NULL DEFAULT '${DEFAULT_TENANT_ID}' REFERENCES tenants(id),
        key TEXT NOT NULL, value TEXT NOT NULL, updated_at TEXT NOT NULL,
        PRIMARY KEY (tenant_id, key))`);
      this.db.exec(`INSERT INTO settings_v4 (tenant_id, key, value, updated_at)
                    SELECT '${DEFAULT_TENANT_ID}', key, value, updated_at FROM settings`);
      this.db.exec('DROP TABLE settings');
      this.db.exec('ALTER TABLE settings_v4 RENAME TO settings');
    }
    this.addColumn('sessions', 'active_tenant_id', 'TEXT REFERENCES tenants(id)');
    // Unicidades por empresa.
    this.db.exec('DROP INDEX IF EXISTS idx_suppliers_name');
    this.db.exec('CREATE UNIQUE INDEX idx_suppliers_name ON suppliers(tenant_id, name COLLATE NOCASE)');
    this.db.exec('DROP INDEX IF EXISTS idx_purchases_key');
    this.db.exec('CREATE UNIQUE INDEX idx_purchases_key ON purchases(tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL');
    this.db.exec('DROP INDEX IF EXISTS idx_purchases_document');
    this.db.exec(`CREATE UNIQUE INDEX idx_purchases_document ON purchases(tenant_id, supplier_id, document_number COLLATE NOCASE)
                  WHERE document_number IS NOT NULL AND status <> 'voided'`);
    this.db.exec('DROP INDEX IF EXISTS idx_movements_key');
    this.db.exec('CREATE UNIQUE INDEX idx_movements_key ON inventory_movements(tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL');
    // Membresías de los usuarios existentes en la empresa histórica.
    this.db.exec(`INSERT OR IGNORE INTO memberships (tenant_id, user_id, role, created_at, updated_at)
                  SELECT '${DEFAULT_TENANT_ID}', id,
                         CASE role WHEN 'owner' THEN 'owner' WHEN 'manager' THEN 'manager' ELSE 'employee' END,
                         created_at, updated_at FROM users`);
  }

  /** Empresa activa del contexto (validada en el servidor; fuera de petición, la histórica). */
  private tid(): string {
    return currentTenantId();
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
      }, (r.tenant_id as string) || DEFAULT_TENANT_ID);
    }
  }

  private insertHistory(e: PriceHistoryEntry, tenantId: string = this.tid()): void {
    this.db
      .prepare(
        `INSERT INTO ingredient_price_history (tenant_id, id, ingredient_id, purchase_price, purchase_quantity, purchase_unit,
           waste_pct, consumption_unit, recorded_at, source, purchase_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        tenantId, e.id, e.ingredientId, e.purchasePrice, e.purchaseQuantity, e.purchaseUnit, e.wastePct, e.consumptionUnit,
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
      .prepare('SELECT * FROM ingredient_price_history WHERE ingredient_id = ? AND tenant_id = ? ORDER BY recorded_at, rowid')
      .all(ingredientId, this.tid()) as Row[];
    return rows.map(SqliteRepository.toEntry);
  }

  async listAllPriceHistory(): Promise<PriceHistoryEntry[]> {
    const rows = this.db
      .prepare('SELECT * FROM ingredient_price_history WHERE tenant_id = ? ORDER BY ingredient_id, recorded_at, rowid')
      .all(this.tid()) as Row[];
    return rows.map(SqliteRepository.toEntry);
  }

  async addPriceHistory(entry: PriceHistoryEntry): Promise<void> {
    this.insertHistory(entry);
  }

  // ───── Cuentas, sesiones, ajustes y registro (Fase 7) ─────

  private userFrom(r: Row): UserRecord {
    return {
      id: r.id as string, email: r.email as string, name: r.name as string, role: r.role as Role,
      passwordHash: r.password_hash as string, active: r.active === 1, emailVerifiedAt: (r.email_verified_at as string | null) ?? null,
      createdAt: r.created_at as string, updatedAt: r.updated_at as string, lastLoginAt: (r.last_login_at as string | null) ?? null,
    };
  }

  async countUsers(): Promise<number> {
    return Number((this.db.prepare('SELECT COUNT(*) AS n FROM users').get() as Row).n);
  }
  async listUsers(): Promise<UserRecord[]> {
    const rows = this.db.prepare(
      `SELECT u.* FROM users u JOIN memberships m ON m.user_id = u.id AND m.tenant_id = ?
        ORDER BY u.active DESC, u.name COLLATE NOCASE`,
    ).all(this.tid()) as Row[];
    return rows.map((r) => this.userFrom(r));
  }
  async getUser(id: string): Promise<UserRecord | null> {
    const r = this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as Row | undefined;
    return r ? this.userFrom(r) : null;
  }
  async findUserByEmail(email: string): Promise<UserRecord | null> {
    const r = this.db.prepare('SELECT * FROM users WHERE email = ? COLLATE NOCASE').get(email) as Row | undefined;
    return r ? this.userFrom(r) : null;
  }
  async createUser(u: UserRecord, opts?: { skipMembership?: boolean }): Promise<void> {
    this.db
      .prepare('INSERT INTO users (id, email, name, role, password_hash, active, email_verified_at, created_at, updated_at, last_login_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(u.id, u.email, u.name, u.role, u.passwordHash, u.active ? 1 : 0, u.emailVerifiedAt, u.createdAt, u.updatedAt, u.lastLoginAt);
    if (opts?.skipMembership) return; // registro público: la membresía llega con su empresa/invitación
    // El alta se hace dentro de una empresa: el usuario queda como miembro de la empresa activa.
    await this.upsertMembership({
      tenantId: this.tid(), userId: u.id,
      role: u.role === 'owner' ? 'owner' : u.role === 'manager' ? 'manager' : 'employee',
      createdAt: u.createdAt, updatedAt: u.updatedAt,
    });
  }
  async updateUser(u: UserRecord): Promise<boolean> {
    const res = this.db
      .prepare('UPDATE users SET email=?, name=?, role=?, password_hash=?, active=?, email_verified_at=?, updated_at=?, last_login_at=? WHERE id=?')
      .run(u.email, u.name, u.role, u.passwordHash, u.active ? 1 : 0, u.emailVerifiedAt, u.updatedAt, u.lastLoginAt, u.id);
    return Number(res.changes) > 0;
  }
  async countActiveOwners(): Promise<number> {
    return Number((this.db.prepare(
      `SELECT COUNT(*) AS n FROM memberships m JOIN users u ON u.id = m.user_id
        WHERE m.tenant_id = ? AND m.role = 'owner' AND u.active = 1`,
    ).get(this.tid()) as Row).n);
  }

  async createSession(s: SessionRecord): Promise<void> {
    this.db.prepare('INSERT INTO sessions (id, user_id, active_tenant_id, created_at, expires_at, last_seen_at) VALUES (?,?,?,?,?,?)')
      .run(s.id, s.userId, s.activeTenantId ?? null, s.createdAt, s.expiresAt, s.lastSeenAt);
  }
  async getSession(id: string): Promise<SessionRecord | null> {
    const r = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as Row | undefined;
    return r ? { id: r.id as string, userId: r.user_id as string, ...((r.active_tenant_id as string | null) ? { activeTenantId: r.active_tenant_id as string } : {}), createdAt: r.created_at as string, expiresAt: r.expires_at as string, lastSeenAt: r.last_seen_at as string } : null;
  }
  async setSessionTenant(sessionId: string, tenantId: string | null): Promise<void> {
    this.db.prepare('UPDATE sessions SET active_tenant_id = ? WHERE id = ?').run(tenantId, sessionId);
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

  private sessionFrom(r: Row): SessionRecord {
    return { id: r.id as string, userId: r.user_id as string, ...((r.active_tenant_id as string | null) ? { activeTenantId: r.active_tenant_id as string } : {}), createdAt: r.created_at as string, expiresAt: r.expires_at as string, lastSeenAt: r.last_seen_at as string };
  }
  async listUserSessions(userId: string): Promise<SessionRecord[]> {
    return (this.db.prepare('SELECT * FROM sessions WHERE user_id = ? ORDER BY created_at DESC').all(userId) as Row[])
      .map((r) => this.sessionFrom(r));
  }

  // ───── Tokens de correo y límites persistentes (S3) ─────
  async createAuthToken(t: AuthTokenRecord): Promise<void> {
    this.db.prepare('INSERT INTO auth_tokens (id, user_id, purpose, token_hash, expires_at, used_at, created_at) VALUES (?,?,?,?,?,?,?)')
      .run(t.id, t.userId, t.purpose, t.tokenHash, t.expiresAt, t.usedAt, t.createdAt);
  }
  async getAuthTokenByHash(tokenHash: string): Promise<AuthTokenRecord | null> {
    const r = this.db.prepare('SELECT * FROM auth_tokens WHERE token_hash = ?').get(tokenHash) as Row | undefined;
    return r ? {
      id: r.id as string, userId: r.user_id as string, purpose: r.purpose as AuthTokenPurpose,
      tokenHash: r.token_hash as string, expiresAt: r.expires_at as string,
      usedAt: (r.used_at as string | null) ?? null, createdAt: r.created_at as string,
    } : null;
  }
  async consumeAuthToken(id: string, usedAt: string): Promise<boolean> {
    return Number(this.db.prepare('UPDATE auth_tokens SET used_at = ? WHERE id = ? AND used_at IS NULL').run(usedAt, id).changes) > 0;
  }
  async invalidateAuthTokens(userId: string, purpose: AuthTokenPurpose, usedAt: string, exceptId?: string): Promise<void> {
    this.db.prepare('UPDATE auth_tokens SET used_at = ? WHERE user_id = ? AND purpose = ? AND used_at IS NULL AND (? IS NULL OR id <> ?)')
      .run(usedAt, userId, purpose, exceptId ?? null, exceptId ?? null);
  }
  async recordAuthEvent(keyHash: string, atIso: string): Promise<void> {
    this.db.prepare('INSERT INTO auth_events (key, at) VALUES (?,?)').run(keyHash, atIso);
  }
  async countAuthEvents(keyHash: string, sinceIso: string): Promise<number> {
    return Number((this.db.prepare('SELECT COUNT(*) AS n FROM auth_events WHERE key = ? AND at > ?').get(keyHash, sinceIso) as Row).n);
  }
  async pruneAuthEvents(beforeIso: string): Promise<void> {
    this.db.prepare('DELETE FROM auth_events WHERE at <= ?').run(beforeIso);
  }
  async clearAuthEvents(keyHash: string): Promise<void> {
    this.db.prepare('DELETE FROM auth_events WHERE key = ?').run(keyHash);
  }

  // ───── Verificación en dos pasos TOTP (identidad global; secreto cifrado,
  // códigos de recuperación hasheados: aquí nunca llega nada en claro) ─────
  async getTwoFactor(userId: string): Promise<TwoFactorRecord | null> {
    const r = this.db.prepare('SELECT * FROM user_two_factor WHERE user_id = ?').get(userId) as Row | undefined;
    return r ? {
      userId: r.user_id as string, secretCiphertext: r.secret_ciphertext as string,
      status: r.status as TwoFactorRecord['status'],
      lastUsedCounter: (r.last_used_counter as number | null) ?? null,
      pendingExpiresAt: (r.pending_expires_at as string | null) ?? null,
      createdAt: r.created_at as string,
      confirmedAt: (r.confirmed_at as string | null) ?? null,
      updatedAt: r.updated_at as string,
    } : null;
  }
  private upsertTwoFactor(r: TwoFactorRecord): void {
    this.db.prepare(
      `INSERT INTO user_two_factor (user_id, secret_ciphertext, status, last_used_counter, pending_expires_at, created_at, confirmed_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?)
       ON CONFLICT(user_id) DO UPDATE SET secret_ciphertext=excluded.secret_ciphertext, status=excluded.status,
         last_used_counter=excluded.last_used_counter, pending_expires_at=excluded.pending_expires_at,
         created_at=excluded.created_at, confirmed_at=excluded.confirmed_at, updated_at=excluded.updated_at`,
    ).run(r.userId, r.secretCiphertext, r.status, r.lastUsedCounter, r.pendingExpiresAt, r.createdAt, r.confirmedAt, r.updatedAt);
  }
  private insertRecoveryCodes(codes: RecoveryCodeRecord[]): void {
    const stmt = this.db.prepare('INSERT INTO user_recovery_codes (id, user_id, code_hash, created_at, used_at) VALUES (?,?,?,?,?)');
    for (const c of codes) stmt.run(c.id, c.userId, c.codeHash, c.createdAt, c.usedAt);
  }
  async savePendingTwoFactor(record: TwoFactorRecord): Promise<void> {
    this.upsertTwoFactor(record);
  }
  async activateTwoFactor(record: TwoFactorRecord, recoveryCodes: RecoveryCodeRecord[]): Promise<void> {
    this.db.exec('BEGIN');
    try {
      this.upsertTwoFactor(record);
      this.db.prepare('DELETE FROM user_recovery_codes WHERE user_id = ?').run(record.userId);
      this.insertRecoveryCodes(recoveryCodes);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }
  async disableTwoFactor(userId: string): Promise<void> {
    this.db.exec('BEGIN');
    try {
      this.db.prepare('DELETE FROM user_recovery_codes WHERE user_id = ?').run(userId);
      this.db.prepare('DELETE FROM user_two_factor WHERE user_id = ?').run(userId);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }
  async replaceRecoveryCodes(userId: string, recoveryCodes: RecoveryCodeRecord[]): Promise<void> {
    this.db.exec('BEGIN');
    try {
      this.db.prepare('DELETE FROM user_recovery_codes WHERE user_id = ?').run(userId);
      this.insertRecoveryCodes(recoveryCodes);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }
  async consumeRecoveryCode(userId: string, codeHash: string, usedAt: string): Promise<boolean> {
    return Number(this.db.prepare(
      'UPDATE user_recovery_codes SET used_at = ? WHERE user_id = ? AND code_hash = ? AND used_at IS NULL',
    ).run(usedAt, userId, codeHash).changes) > 0;
  }
  async countUnusedRecoveryCodes(userId: string): Promise<number> {
    return Number((this.db.prepare(
      'SELECT COUNT(*) AS n FROM user_recovery_codes WHERE user_id = ? AND used_at IS NULL',
    ).get(userId) as Row).n);
  }
  async markTotpCounterUsed(userId: string, counter: number, updatedAt: string): Promise<boolean> {
    return Number(this.db.prepare(
      `UPDATE user_two_factor SET last_used_counter = ?, updated_at = ?
        WHERE user_id = ? AND status = 'enabled' AND (last_used_counter IS NULL OR last_used_counter < ?)`,
    ).run(counter, updatedAt, userId, counter).changes) > 0;
  }

  // ───── Notificaciones persistentes (S5) ─────
  async createNotification(n: NotificationRecord): Promise<boolean> {
    const r = this.db.prepare(
      `INSERT OR IGNORE INTO notifications (id, tenant_id, dedupe_key, kind, severity, title, body, link, read_at, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
    ).run(n.id, this.tid(), n.dedupeKey, n.kind, n.severity, n.title, n.body, n.link, n.readAt, n.createdAt);
    return Number(r.changes) > 0;
  }
  async listNotifications(limit: number): Promise<NotificationRecord[]> {
    return (this.db.prepare('SELECT * FROM notifications WHERE tenant_id = ? ORDER BY created_at DESC, id DESC LIMIT ?')
      .all(this.tid(), limit) as Row[]).map((r) => ({
      id: r.id as string, tenantId: r.tenant_id as string, dedupeKey: r.dedupe_key as string,
      kind: r.kind as NotificationRecord['kind'], severity: r.severity as NotificationRecord['severity'],
      title: r.title as string, body: r.body as string, link: (r.link as string | null) ?? null,
      readAt: (r.read_at as string | null) ?? null, createdAt: r.created_at as string,
    }));
  }
  async countUnreadNotifications(): Promise<number> {
    return (this.db.prepare('SELECT count(*) AS n FROM notifications WHERE tenant_id = ? AND read_at IS NULL').get(this.tid()) as { n: number }).n;
  }
  async markNotificationRead(id: string, readAt: string): Promise<boolean> {
    const r = this.db.prepare('UPDATE notifications SET read_at = COALESCE(read_at, ?) WHERE id = ? AND tenant_id = ?').run(readAt, id, this.tid());
    return Number(r.changes) > 0;
  }
  async markAllNotificationsRead(readAt: string): Promise<number> {
    const r = this.db.prepare('UPDATE notifications SET read_at = ? WHERE tenant_id = ? AND read_at IS NULL').run(readAt, this.tid());
    return Number(r.changes);
  }
  async listActiveTenantIds(): Promise<string[]> {
    // Solo ids de empresas activas para el worker; sin datos de ninguna.
    return (this.db.prepare(
      "SELECT id FROM tenants WHERE status = 'active' ORDER BY created_at, id",
    ).all() as Row[]).map((r) => r.id as string);
  }

  // ───── Privacidad y cumplimiento legal (S6) ─────
  async recordLegalAcceptance(a: LegalAcceptanceRecord): Promise<boolean> {
    const r = this.db.prepare(
      `INSERT OR IGNORE INTO legal_acceptances (id, tenant_id, user_id, document_id, document_version, kind, method, evidence, accepted_at)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    ).run(a.id, this.tid(), a.userId, a.documentId, a.documentVersion, a.kind, a.method, JSON.stringify(a.evidence), a.acceptedAt);
    return Number(r.changes) > 0;
  }
  async listLegalAcceptances(): Promise<LegalAcceptanceRecord[]> {
    return (this.db.prepare('SELECT * FROM legal_acceptances WHERE tenant_id = ? ORDER BY accepted_at DESC')
      .all(this.tid()) as Row[]).map((r) => ({
      id: r.id as string, tenantId: r.tenant_id as string, userId: r.user_id as string,
      documentId: r.document_id as LegalAcceptanceRecord['documentId'],
      documentVersion: r.document_version as string, kind: r.kind as LegalAcceptanceRecord['kind'],
      method: r.method as string, evidence: JSON.parse((r.evidence as string) || '{}') as Record<string, string>,
      acceptedAt: r.accepted_at as string,
    }));
  }
  private privacyRequestFrom(r: Row): PrivacyRequestRecord {
    return {
      id: r.id as string, tenantId: r.tenant_id as string, requesterUserId: r.requester_user_id as string,
      type: r.type as PrivacyRequestRecord['type'], status: r.status as PrivacyRequestRecord['status'],
      details: r.details as string, assignedTo: (r.assigned_to as string | null) ?? null,
      resolution: (r.resolution as string | null) ?? null, dueAt: r.due_at as string,
      createdAt: r.created_at as string, updatedAt: r.updated_at as string,
      resolvedAt: (r.resolved_at as string | null) ?? null,
    };
  }
  async createPrivacyRequest(r: PrivacyRequestRecord): Promise<void> {
    this.db.prepare(
      `INSERT INTO privacy_requests (id, tenant_id, requester_user_id, type, status, details, assigned_to, resolution, due_at, created_at, updated_at, resolved_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(r.id, this.tid(), r.requesterUserId, r.type, r.status, r.details, r.assignedTo, r.resolution,
      r.dueAt, r.createdAt, r.updatedAt, r.resolvedAt);
  }
  async listPrivacyRequests(): Promise<PrivacyRequestRecord[]> {
    return (this.db.prepare('SELECT * FROM privacy_requests WHERE tenant_id = ? ORDER BY created_at DESC')
      .all(this.tid()) as Row[]).map((r) => this.privacyRequestFrom(r));
  }
  async getPrivacyRequest(id: string): Promise<PrivacyRequestRecord | null> {
    const r = this.db.prepare('SELECT * FROM privacy_requests WHERE id = ? AND tenant_id = ?')
      .get(id, this.tid()) as Row | undefined;
    return r ? this.privacyRequestFrom(r) : null;
  }
  async updatePrivacyRequest(r: PrivacyRequestRecord): Promise<boolean> {
    const res = this.db.prepare(
      'UPDATE privacy_requests SET status=?, assigned_to=?, resolution=?, updated_at=?, resolved_at=? WHERE id=? AND tenant_id=?',
    ).run(r.status, r.assignedTo, r.resolution, r.updatedAt, r.resolvedAt, r.id, this.tid());
    return Number(res.changes) > 0;
  }
  async addPrivacyRequestEvent(e: PrivacyRequestEventRecord): Promise<void> {
    this.db.prepare(
      'INSERT INTO privacy_request_events (id, tenant_id, request_id, actor_user_id, action, detail, created_at) VALUES (?,?,?,?,?,?,?)',
    ).run(e.id, this.tid(), e.requestId, e.actorUserId, e.action, e.detail, e.createdAt);
  }
  async listPrivacyRequestEvents(requestId: string): Promise<PrivacyRequestEventRecord[]> {
    return (this.db.prepare(
      'SELECT * FROM privacy_request_events WHERE request_id = ? AND tenant_id = ? ORDER BY created_at',
    ).all(requestId, this.tid()) as Row[]).map((r) => ({
      id: r.id as string, tenantId: r.tenant_id as string, requestId: r.request_id as string,
      actorUserId: (r.actor_user_id as string | null) ?? null, action: r.action as string,
      detail: r.detail as string, createdAt: r.created_at as string,
    }));
  }
  async recordCookieConsent(c: CookieConsentRecord): Promise<void> {
    this.db.prepare(
      'INSERT INTO cookie_consents (id, tenant_id, user_id, action, preferences, policy_version, created_at) VALUES (?,?,?,?,?,?,?)',
    ).run(c.id, this.tid(), c.userId, c.action, JSON.stringify(c.preferences), c.policyVersion, c.createdAt);
  }
  async latestCookieConsent(userId: string): Promise<CookieConsentRecord | null> {
    return (await this.listCookieConsents(userId))[0] ?? null;
  }
  async listCookieConsents(userId: string): Promise<CookieConsentRecord[]> {
    return (this.db.prepare(
      'SELECT * FROM cookie_consents WHERE user_id = ? AND tenant_id = ? ORDER BY created_at DESC, id DESC',
    ).all(userId, this.tid()) as Row[]).map((r) => ({
      id: r.id as string, tenantId: r.tenant_id as string, userId: r.user_id as string,
      action: r.action as CookieConsentRecord['action'],
      preferences: JSON.parse(r.preferences as string) as CookieConsentRecord['preferences'],
      policyVersion: r.policy_version as string, createdAt: r.created_at as string,
    }));
  }
  private incidentFrom(r: Row): SecurityIncidentRecord {
    return {
      id: r.id as string, tenantId: r.tenant_id as string, detectedAt: r.detected_at as string,
      type: r.type as string, description: r.description as string,
      dataCategories: r.data_categories as string, affectedUsersCount: Number(r.affected_users_count),
      riskLevel: r.risk_level as SecurityIncidentRecord['riskLevel'], measures: r.measures as string,
      status: r.status as SecurityIncidentRecord['status'],
      authorityNotificationDueAt: r.authority_notification_due_at as string,
      authorityNotifiedAt: (r.authority_notified_at as string | null) ?? null,
      usersNotifiedAt: (r.users_notified_at as string | null) ?? null,
      resolution: (r.resolution as string | null) ?? null,
      createdBy: (r.created_by as string | null) ?? null,
      createdAt: r.created_at as string, updatedAt: r.updated_at as string,
    };
  }
  async createSecurityIncident(i: SecurityIncidentRecord): Promise<void> {
    this.db.prepare(
      `INSERT INTO security_incidents (id, tenant_id, detected_at, type, description, data_categories,
         affected_users_count, risk_level, measures, status, authority_notification_due_at,
         authority_notified_at, users_notified_at, resolution, created_by, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(i.id, this.tid(), i.detectedAt, i.type, i.description, i.dataCategories, i.affectedUsersCount,
      i.riskLevel, i.measures, i.status, i.authorityNotificationDueAt, i.authorityNotifiedAt,
      i.usersNotifiedAt, i.resolution, i.createdBy, i.createdAt, i.updatedAt);
  }
  async listSecurityIncidents(): Promise<SecurityIncidentRecord[]> {
    return (this.db.prepare('SELECT * FROM security_incidents WHERE tenant_id = ? ORDER BY detected_at DESC')
      .all(this.tid()) as Row[]).map((r) => this.incidentFrom(r));
  }
  async getSecurityIncident(id: string): Promise<SecurityIncidentRecord | null> {
    const r = this.db.prepare('SELECT * FROM security_incidents WHERE id = ? AND tenant_id = ?')
      .get(id, this.tid()) as Row | undefined;
    return r ? this.incidentFrom(r) : null;
  }
  async updateSecurityIncident(i: SecurityIncidentRecord): Promise<boolean> {
    const res = this.db.prepare(
      `UPDATE security_incidents SET measures=?, status=?, authority_notified_at=?, users_notified_at=?,
         resolution=?, updated_at=? WHERE id=? AND tenant_id=?`,
    ).run(i.measures, i.status, i.authorityNotifiedAt, i.usersNotifiedAt, i.resolution, i.updatedAt, i.id, this.tid());
    return Number(res.changes) > 0;
  }

  // ───── Beta privada (S8): feedback por empresa ─────
  private feedbackFrom(r: Row): FeedbackRecord {
    return {
      id: r.id as string, tenantId: r.tenant_id as string, authorUserId: r.author_user_id as string,
      kind: r.kind as FeedbackRecord['kind'], severity: r.severity as FeedbackRecord['severity'],
      module: r.module as FeedbackRecord['module'], status: r.status as FeedbackRecord['status'],
      title: r.title as string, details: r.details as string,
      satisfaction: r.satisfaction === null ? null : Number(r.satisfaction),
      resolution: (r.resolution as string | null) ?? null,
      createdAt: r.created_at as string, updatedAt: r.updated_at as string,
      resolvedAt: (r.resolved_at as string | null) ?? null,
    };
  }
  async createFeedback(f: FeedbackRecord): Promise<void> {
    this.db.prepare(
      `INSERT INTO beta_feedback (id, tenant_id, author_user_id, kind, severity, module, status, title, details, satisfaction, resolution, created_at, updated_at, resolved_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(f.id, this.tid(), f.authorUserId, f.kind, f.severity, f.module, f.status, f.title, f.details,
      f.satisfaction, f.resolution, f.createdAt, f.updatedAt, f.resolvedAt);
  }
  async listFeedback(): Promise<FeedbackRecord[]> {
    return (this.db.prepare('SELECT * FROM beta_feedback WHERE tenant_id = ? ORDER BY created_at DESC, id DESC')
      .all(this.tid()) as Row[]).map((r) => this.feedbackFrom(r));
  }
  async getFeedback(id: string): Promise<FeedbackRecord | null> {
    const r = this.db.prepare('SELECT * FROM beta_feedback WHERE id = ? AND tenant_id = ?')
      .get(id, this.tid()) as Row | undefined;
    return r ? this.feedbackFrom(r) : null;
  }
  async updateFeedback(f: FeedbackRecord): Promise<boolean> {
    const res = this.db.prepare(
      'UPDATE beta_feedback SET severity=?, status=?, resolution=?, updated_at=?, resolved_at=? WHERE id=? AND tenant_id=?',
    ).run(f.severity, f.status, f.resolution, f.updatedAt, f.resolvedAt, f.id, this.tid());
    return Number(res.changes) > 0;
  }

  // ───── Informes programados: programaciones e historial por empresa ─────
  private scheduleFrom(r: Row): ReportScheduleRecord {
    return {
      id: r.id as string, tenantId: r.tenant_id as string,
      reportId: r.report_id as ReportScheduleRecord['reportId'],
      format: r.format as ReportScheduleRecord['format'],
      frequency: r.frequency as ReportScheduleRecord['frequency'],
      dayOfWeek: r.day_of_week === null ? null : Number(r.day_of_week),
      dayOfMonth: r.day_of_month === null ? null : Number(r.day_of_month),
      timeOfDay: r.time_of_day as string, timezone: r.timezone as string,
      recipients: JSON.parse(r.recipients_json as string) as string[],
      locationId: (r.location_id as string | null) ?? null,
      active: r.active === 1,
      lastRunAt: (r.last_run_at as string | null) ?? null,
      nextRunAt: (r.next_run_at as string | null) ?? null,
      createdBy: (r.created_by as string | null) ?? null,
      createdAt: r.created_at as string, updatedAt: r.updated_at as string,
    };
  }
  async createSchedule(r: ReportScheduleRecord): Promise<void> {
    this.db.prepare(
      `INSERT INTO report_schedules (id, tenant_id, report_id, format, frequency, day_of_week, day_of_month,
         time_of_day, timezone, recipients_json, location_id, active, last_run_at, next_run_at, created_by, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(r.id, this.tid(), r.reportId, r.format, r.frequency, r.dayOfWeek, r.dayOfMonth,
      r.timeOfDay, r.timezone, JSON.stringify(r.recipients), r.locationId, r.active ? 1 : 0,
      r.lastRunAt, r.nextRunAt, r.createdBy, r.createdAt, r.updatedAt);
  }
  async listSchedules(): Promise<ReportScheduleRecord[]> {
    return (this.db.prepare('SELECT * FROM report_schedules WHERE tenant_id = ? ORDER BY created_at, id')
      .all(this.tid()) as Row[]).map((r) => this.scheduleFrom(r));
  }
  async getSchedule(id: string): Promise<ReportScheduleRecord | null> {
    const r = this.db.prepare('SELECT * FROM report_schedules WHERE id = ? AND tenant_id = ?')
      .get(id, this.tid()) as Row | undefined;
    return r ? this.scheduleFrom(r) : null;
  }
  async updateSchedule(r: ReportScheduleRecord): Promise<boolean> {
    const res = this.db.prepare(
      `UPDATE report_schedules SET report_id=?, format=?, frequency=?, day_of_week=?, day_of_month=?,
         time_of_day=?, timezone=?, recipients_json=?, location_id=?, active=?, last_run_at=?, next_run_at=?, updated_at=?
       WHERE id=? AND tenant_id=?`,
    ).run(r.reportId, r.format, r.frequency, r.dayOfWeek, r.dayOfMonth, r.timeOfDay, r.timezone,
      JSON.stringify(r.recipients), r.locationId, r.active ? 1 : 0, r.lastRunAt, r.nextRunAt, r.updatedAt, r.id, this.tid());
    return Number(res.changes) > 0;
  }
  async deleteSchedule(id: string): Promise<boolean> {
    const res = this.db.prepare('DELETE FROM report_schedules WHERE id = ? AND tenant_id = ?').run(id, this.tid());
    return Number(res.changes) > 0;
  }
  private runFrom(r: Row): ReportRunRecord {
    return {
      id: r.id as string, tenantId: r.tenant_id as string,
      scheduleId: (r.schedule_id as string | null) ?? null,
      reportId: r.report_id as ReportRunRecord['reportId'],
      format: r.format as ReportRunRecord['format'],
      status: r.status as ReportRunRecord['status'],
      deliveryStatus: r.delivery_status as ReportRunRecord['deliveryStatus'],
      recipients: JSON.parse(r.recipients_json as string) as string[],
      locationId: (r.location_id as string | null) ?? null,
      locationName: (r.location_name as string | null) ?? null,
      scheduledFor: r.scheduled_for as string, generatedAt: r.generated_at as string,
      report: r.report_json ? JSON.parse(r.report_json as string) : null,
      errorMessage: (r.error_message as string | null) ?? null,
      createdAt: r.created_at as string,
    };
  }
  async createRun(r: ReportRunRecord): Promise<void> {
    this.db.prepare(
      `INSERT INTO report_runs (id, tenant_id, schedule_id, report_id, format, status, delivery_status,
         recipients_json, location_id, location_name, scheduled_for, generated_at, report_json, error_message, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(r.id, this.tid(), r.scheduleId, r.reportId, r.format, r.status, r.deliveryStatus,
      JSON.stringify(r.recipients), r.locationId, r.locationName, r.scheduledFor, r.generatedAt,
      r.report ? JSON.stringify(r.report) : null, r.errorMessage, r.createdAt);
  }
  async listRuns(limit = 50): Promise<ReportRunRecord[]> {
    const n = Math.max(1, Math.min(200, Math.floor(limit) || 50));
    return (this.db.prepare('SELECT * FROM report_runs WHERE tenant_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?')
      .all(this.tid(), n) as Row[]).map((r) => this.runFrom(r));
  }
  async getRun(id: string): Promise<ReportRunRecord | null> {
    const r = this.db.prepare('SELECT * FROM report_runs WHERE id = ? AND tenant_id = ?')
      .get(id, this.tid()) as Row | undefined;
    return r ? this.runFrom(r) : null;
  }
  async listDueTenantIds(nowIso: string): Promise<string[]> {
    return (this.db.prepare(
      `SELECT DISTINCT s.tenant_id AS id FROM report_schedules s
         JOIN tenants t ON t.id = s.tenant_id AND t.status = 'active'
        WHERE s.active = 1 AND s.next_run_at IS NOT NULL AND s.next_run_at <= ?`,
    ).all(nowIso) as Row[]).map((r) => r.id as string);
  }

  // ───── Fianzas: depósitos por empresa (dinero inmovilizado, no gasto) ─────
  private depositFrom(r: Row): DepositRecord {
    return {
      id: r.id as string, tenantId: r.tenant_id as string,
      locationId: (r.location_id as string | null) ?? null,
      concept: r.concept as DepositRecord['concept'],
      supplierId: (r.supplier_id as string | null) ?? null,
      counterparty: r.counterparty as string,
      amount: r.amount as string,
      deliveredAt: r.delivered_at as string,
      dueAt: (r.due_at as string | null) ?? null,
      status: r.status as DepositRecord['status'],
      returnedAmount: r.returned_amount as string,
      retainedAmount: r.retained_amount as string,
      returnedAt: (r.returned_at as string | null) ?? null,
      notes: r.notes as string,
      events: JSON.parse(r.events_json as string) as DepositRecord['events'],
      createdBy: (r.created_by as string | null) ?? null,
      createdAt: r.created_at as string, updatedAt: r.updated_at as string,
    };
  }
  async createDeposit(r: DepositRecord): Promise<void> {
    this.db.prepare(
      `INSERT INTO deposits (id, tenant_id, location_id, concept, supplier_id, counterparty, amount, delivered_at, due_at,
         status, returned_amount, retained_amount, returned_at, notes, events_json, created_by,
         created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(r.id, this.tid(), this.locOrPrimary(r.locationId), r.concept, r.supplierId ?? null, r.counterparty, r.amount, r.deliveredAt, r.dueAt,
      r.status, r.returnedAmount, r.retainedAmount, r.returnedAt, r.notes,
      JSON.stringify(r.events), r.createdBy, r.createdAt, r.updatedAt);
  }
  async listDeposits(): Promise<DepositRecord[]> {
    return (this.db.prepare('SELECT * FROM deposits WHERE tenant_id = ? ORDER BY created_at, id')
      .all(this.tid()) as Row[]).map((r) => this.depositFrom(r));
  }
  async getDeposit(id: string): Promise<DepositRecord | null> {
    const r = this.db.prepare('SELECT * FROM deposits WHERE id = ? AND tenant_id = ?')
      .get(id, this.tid()) as Row | undefined;
    return r ? this.depositFrom(r) : null;
  }
  async updateDeposit(r: DepositRecord): Promise<boolean> {
    const res = this.db.prepare(
      `UPDATE deposits SET location_id=COALESCE(?, location_id), concept=?, supplier_id=?, counterparty=?, amount=?, delivered_at=?, due_at=?, status=?,
         returned_amount=?, retained_amount=?, returned_at=?, notes=?, events_json=?, updated_at=?
       WHERE id=? AND tenant_id=?`,
    ).run(r.locationId ?? null, r.concept, r.supplierId ?? null, r.counterparty, r.amount, r.deliveredAt, r.dueAt, r.status,
      r.returnedAmount, r.retainedAmount, r.returnedAt, r.notes,
      JSON.stringify(r.events), r.updatedAt, r.id, this.tid());
    return Number(res.changes) > 0;
  }
  async deleteDeposit(id: string): Promise<boolean> {
    const res = this.db.prepare('DELETE FROM deposits WHERE id = ? AND tenant_id = ?').run(id, this.tid());
    return Number(res.changes) > 0;
  }

  // ───── Directorio de proveedores (Descubrir, v19) ─────
  // Global sin tenant: la app solo lee verified (el servicio recorta la
  // vista pública); la escritura global es solo del CLI admin con acceso
  // al fichero. Propuestas por empresa, siempre acotadas por tenant_id.
  private directoryEntryFrom(r: Row): SupplierDirectoryEntryRecord {
    const cats = this.db.prepare(
      'SELECT category FROM supplier_directory_categories WHERE entry_id = ? ORDER BY category',
    ).all(r.id as string) as Row[];
    const provs = this.db.prepare(
      'SELECT province_code FROM supplier_directory_provinces WHERE entry_id = ? ORDER BY province_code',
    ).all(r.id as string) as Row[];
    return {
      id: r.id as string, slug: r.slug as string, name: r.name as string,
      description: r.description as string,
      contactName: (r.contact_name as string | null) ?? null,
      phone: (r.phone as string | null) ?? null,
      email: (r.email as string | null) ?? null,
      website: (r.website as string | null) ?? null,
      taxId: (r.tax_id as string | null) ?? null,
      minOrderAmount: (r.min_order_amount as string | null) ?? null,
      minOrderNote: (r.min_order_note as string | null) ?? null,
      deliveryDays: JSON.parse(r.delivery_days as string) as SupplierDirectoryEntryRecord['deliveryDays'],
      deliveryWindow: (r.delivery_window as string | null) ?? null,
      categories: cats.map((c) => c.category) as SupplierDirectoryEntryRecord['categories'],
      provinces: provs.map((c) => c.province_code) as SupplierDirectoryEntryRecord['provinces'],
      status: r.status as SupplierDirectoryEntryRecord['status'],
      consentAt: (r.consent_at as string | null) ?? null,
      consentNote: (r.consent_note as string | null) ?? null,
      verifiedAt: (r.verified_at as string | null) ?? null,
      verifiedBy: (r.verified_by as string | null) ?? null,
      featuredFrom: (r.featured_from as string | null) ?? null,
      featuredUntil: (r.featured_until as string | null) ?? null,
      isExample: r.is_example === 1,
      createdAt: r.created_at as string, updatedAt: r.updated_at as string,
    };
  }
  async listVerifiedDirectoryEntries(): Promise<SupplierDirectoryEntryRecord[]> {
    return (this.db.prepare(
      "SELECT * FROM supplier_directory_entries WHERE status = 'verified' ORDER BY name COLLATE NOCASE",
    ).all() as Row[]).map((r) => this.directoryEntryFrom(r));
  }
  async getVerifiedDirectoryEntry(id: string): Promise<SupplierDirectoryEntryRecord | null> {
    const r = this.db.prepare(
      "SELECT * FROM supplier_directory_entries WHERE id = ? AND status = 'verified'",
    ).get(id) as Row | undefined;
    return r ? this.directoryEntryFrom(r) : null;
  }
  private suggestionFrom(r: Row): SupplierDirectorySuggestionRecord {
    return {
      id: r.id as string, tenantId: r.tenant_id as string, name: r.name as string,
      category: r.category as SupplierDirectorySuggestionRecord['category'],
      provinceCode: r.province_code as SupplierDirectorySuggestionRecord['provinceCode'],
      contact: (r.contact as string | null) ?? null,
      notes: r.notes as string,
      status: r.status as SupplierDirectorySuggestionRecord['status'],
      createdBy: (r.created_by as string | null) ?? null,
      createdAt: r.created_at as string, updatedAt: r.updated_at as string,
    };
  }
  async createDirectorySuggestion(r: SupplierDirectorySuggestionRecord): Promise<void> {
    this.db.prepare(
      `INSERT INTO supplier_directory_suggestions
         (id, tenant_id, name, category, province_code, contact, notes, status, created_by, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(r.id, this.tid(), r.name, r.category, r.provinceCode, r.contact, r.notes,
      r.status, r.createdBy, r.createdAt, r.updatedAt);
  }
  async listDirectorySuggestions(): Promise<SupplierDirectorySuggestionRecord[]> {
    return (this.db.prepare(
      'SELECT * FROM supplier_directory_suggestions WHERE tenant_id = ? ORDER BY created_at DESC, rowid DESC',
    ).all(this.tid()) as Row[]).map((r) => this.suggestionFrom(r));
  }
  // Administración interna (CLI con acceso al fichero; nunca la API).
  async listDirectoryEntriesAdmin(): Promise<SupplierDirectoryEntryRecord[]> {
    return (this.db.prepare(
      'SELECT * FROM supplier_directory_entries ORDER BY name COLLATE NOCASE',
    ).all() as Row[]).map((r) => this.directoryEntryFrom(r));
  }
  async getDirectoryEntryAdmin(id: string): Promise<SupplierDirectoryEntryRecord | null> {
    const r = this.db.prepare('SELECT * FROM supplier_directory_entries WHERE id = ?')
      .get(id) as Row | undefined;
    return r ? this.directoryEntryFrom(r) : null;
  }
  private writeDirectoryEntryLinks(r: SupplierDirectoryEntryRecord): void {
    this.db.prepare('DELETE FROM supplier_directory_categories WHERE entry_id = ?').run(r.id);
    this.db.prepare('DELETE FROM supplier_directory_provinces WHERE entry_id = ?').run(r.id);
    const cat = this.db.prepare(
      'INSERT INTO supplier_directory_categories (entry_id, category) VALUES (?,?)');
    for (const c of r.categories) cat.run(r.id, c);
    const prov = this.db.prepare(
      'INSERT INTO supplier_directory_provinces (entry_id, province_code) VALUES (?,?)');
    for (const p of r.provinces) prov.run(r.id, p);
  }
  async createDirectoryEntryAdmin(r: SupplierDirectoryEntryRecord): Promise<void> {
    this.db.exec('BEGIN');
    try {
      this.db.prepare(
        `INSERT INTO supplier_directory_entries
           (id, slug, name, description, contact_name, phone, email, website, tax_id,
            min_order_amount, min_order_note, delivery_days, delivery_window, status,
            consent_at, consent_note, verified_at, verified_by, featured_from,
            featured_until, is_example, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(r.id, r.slug, r.name, r.description, r.contactName, r.phone, r.email,
        r.website, r.taxId, r.minOrderAmount, r.minOrderNote,
        JSON.stringify(r.deliveryDays), r.deliveryWindow, r.status, r.consentAt,
        r.consentNote, r.verifiedAt, r.verifiedBy, r.featuredFrom, r.featuredUntil,
        r.isExample ? 1 : 0, r.createdAt, r.updatedAt);
      this.writeDirectoryEntryLinks(r);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }
  async updateDirectoryEntryAdmin(r: SupplierDirectoryEntryRecord): Promise<boolean> {
    this.db.exec('BEGIN');
    try {
      const res = this.db.prepare(
        `UPDATE supplier_directory_entries SET slug=?, name=?, description=?,
           contact_name=?, phone=?, email=?, website=?, tax_id=?, min_order_amount=?,
           min_order_note=?, delivery_days=?, delivery_window=?, status=?, consent_at=?,
           consent_note=?, verified_at=?, verified_by=?, featured_from=?,
           featured_until=?, is_example=?, updated_at=?
         WHERE id=?`,
      ).run(r.slug, r.name, r.description, r.contactName, r.phone, r.email, r.website,
        r.taxId, r.minOrderAmount, r.minOrderNote, JSON.stringify(r.deliveryDays),
        r.deliveryWindow, r.status, r.consentAt, r.consentNote, r.verifiedAt,
        r.verifiedBy, r.featuredFrom, r.featuredUntil, r.isExample ? 1 : 0,
        r.updatedAt, r.id);
      if (Number(res.changes) === 0) {
        this.db.exec('ROLLBACK');
        return false;
      }
      this.writeDirectoryEntryLinks(r);
      this.db.exec('COMMIT');
      return true;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }
  async listDirectorySuggestionsAdmin(): Promise<SupplierDirectorySuggestionRecord[]> {
    return (this.db.prepare(
      'SELECT * FROM supplier_directory_suggestions ORDER BY created_at DESC, rowid DESC',
    ).all() as Row[]).map((r) => this.suggestionFrom(r));
  }
  async updateDirectorySuggestionStatusAdmin(
    id: string, status: SupplierSuggestionStatus, updatedAt: string,
  ): Promise<boolean> {
    const res = this.db.prepare(
      'UPDATE supplier_directory_suggestions SET status=?, updated_at=? WHERE id=?',
    ).run(status, updatedAt, id);
    return Number(res.changes) > 0;
  }

  // ───── Brandium Sales: ventas, correspondencias e historial por empresa ─────
  private saleFrom(r: Row): SaleRecord {
    return {
      id: r.id as string, tenantId: r.tenant_id as string,
      locationId: (r.location_id as string | null) ?? null, date: r.date as string,
      recipeId: (r.recipe_id as string | null) ?? null,
      productName: r.product_name as string,
      externalId: (r.external_id as string | null) ?? null,
      source: r.source as SaleRecord['source'], kind: r.kind as SaleRecord['kind'],
      quantity: r.quantity as string, unitPriceGross: r.unit_price_gross as string,
      vatRatePct: r.vat_rate_pct as string, discountPct: r.discount_pct as string,
      costPerServingSnapshot: (r.cost_per_serving_snapshot as string | null) ?? null,
      notes: r.notes as string, createdBy: (r.created_by as string | null) ?? null,
      createdAt: r.created_at as string, updatedAt: r.updated_at as string,
      deletedAt: (r.deleted_at as string | null) ?? null,
    };
  }
  async createSale(r: SaleRecord): Promise<void> {
    this.db.prepare(
      `INSERT INTO sales_records (id, tenant_id, location_id, date, recipe_id, product_name, external_id, source, kind,
         quantity, unit_price_gross, vat_rate_pct, discount_pct, cost_per_serving_snapshot, notes,
         created_by, created_at, updated_at, deleted_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(r.id, this.tid(), this.locOrPrimary(r.locationId), r.date, r.recipeId, r.productName, r.externalId, r.source, r.kind,
      r.quantity, r.unitPriceGross, r.vatRatePct, r.discountPct, r.costPerServingSnapshot, r.notes,
      r.createdBy, r.createdAt, r.updatedAt, r.deletedAt);
  }
  async getSale(id: string, includeDeleted = false): Promise<SaleRecord | null> {
    const r = this.db.prepare(
      `SELECT * FROM sales_records WHERE id = ? AND tenant_id = ?${includeDeleted ? '' : ' AND deleted_at IS NULL'}`,
    ).get(id, this.tid()) as Row | undefined;
    return r ? this.saleFrom(r) : null;
  }
  async listSales(filter: SaleListFilter = {}): Promise<SaleRecord[]> {
    const where: string[] = ['tenant_id = ?'];
    const args: string[] = [this.tid()];
    if (!filter.includeDeleted) where.push('deleted_at IS NULL');
    if (filter.from) { where.push('date >= ?'); args.push(filter.from); }
    if (filter.to) { where.push('date <= ?'); args.push(filter.to); }
    if (filter.recipeId) { where.push('recipe_id = ?'); args.push(filter.recipeId); }
    if (filter.pendingOnly) where.push('recipe_id IS NULL');
    if (filter.kind) { where.push('kind = ?'); args.push(filter.kind); }
    if (filter.source) { where.push('source = ?'); args.push(filter.source); }
    if (filter.locationId) { where.push('location_id = ?'); args.push(filter.locationId); }
    return (this.db.prepare(
      `SELECT * FROM sales_records WHERE ${where.join(' AND ')} ORDER BY date DESC, created_at DESC, rowid DESC`,
    ).all(...args) as Row[]).map((r) => this.saleFrom(r));
  }
  async updateSale(r: SaleRecord): Promise<boolean> {
    const res = this.db.prepare(
      `UPDATE sales_records SET location_id=COALESCE(?, location_id), date=?, recipe_id=?, product_name=?, external_id=?, source=?, kind=?,
         quantity=?, unit_price_gross=?, vat_rate_pct=?, discount_pct=?, cost_per_serving_snapshot=?,
         notes=?, updated_at=?, deleted_at=? WHERE id=? AND tenant_id=?`,
    ).run(r.locationId ?? null, r.date, r.recipeId, r.productName, r.externalId, r.source, r.kind, r.quantity,
      r.unitPriceGross, r.vatRatePct, r.discountPct, r.costPerServingSnapshot, r.notes,
      r.updatedAt, r.deletedAt, r.id, this.tid());
    return Number(res.changes) > 0;
  }
  private mappingFrom(r: Row): SaleProductMapping {
    return {
      id: r.id as string, tenantId: r.tenant_id as string,
      externalName: r.external_name as string, normalizedName: r.normalized_name as string,
      recipeId: r.recipe_id as string, createdAt: r.created_at as string, updatedAt: r.updated_at as string,
    };
  }
  async listMappings(): Promise<SaleProductMapping[]> {
    return (this.db.prepare(
      'SELECT * FROM sales_product_mappings WHERE tenant_id = ? ORDER BY external_name COLLATE NOCASE',
    ).all(this.tid()) as Row[]).map((r) => this.mappingFrom(r));
  }
  async upsertMapping(m: SaleProductMapping): Promise<void> {
    this.db.prepare(
      `INSERT INTO sales_product_mappings (id, tenant_id, external_name, normalized_name, recipe_id, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?)
       ON CONFLICT(tenant_id, normalized_name) DO UPDATE SET
         external_name = excluded.external_name, recipe_id = excluded.recipe_id, updated_at = excluded.updated_at`,
    ).run(m.id, this.tid(), m.externalName, m.normalizedName, m.recipeId, m.createdAt, m.updatedAt);
  }
  async deleteMapping(normalizedName: string): Promise<boolean> {
    const res = this.db.prepare(
      'DELETE FROM sales_product_mappings WHERE tenant_id = ? AND normalized_name = ?',
    ).run(this.tid(), normalizedName);
    return Number(res.changes) > 0;
  }
  async createHistory(e: SaleHistoryEntry): Promise<void> {
    this.db.prepare(
      `INSERT INTO sales_history (id, tenant_id, sale_id, action, before_json, after_json, user_id, created_at)
       VALUES (?,?,?,?,?,?,?,?)`,
    ).run(e.id, this.tid(), e.saleId, e.action,
      e.before ? JSON.stringify(e.before) : null,
      e.after ? JSON.stringify(e.after) : null,
      e.userId, e.createdAt);
  }
  async listHistory(saleId?: string): Promise<SaleHistoryEntry[]> {
    const rows = (saleId
      ? this.db.prepare('SELECT * FROM sales_history WHERE tenant_id = ? AND sale_id = ? ORDER BY created_at, rowid').all(this.tid(), saleId)
      : this.db.prepare('SELECT * FROM sales_history WHERE tenant_id = ? ORDER BY created_at, rowid').all(this.tid())) as Row[];
    return rows.map((r) => ({
      id: r.id as string, tenantId: r.tenant_id as string, saleId: r.sale_id as string,
      action: r.action as SaleHistoryEntry['action'],
      before: r.before_json ? JSON.parse(r.before_json as string) as SaleRecord : null,
      after: r.after_json ? JSON.parse(r.after_json as string) as SaleRecord : null,
      userId: (r.user_id as string | null) ?? null, createdAt: r.created_at as string,
    }));
  }

  // ───── Importación Inteligente: trabajos, productos, columnas y facturas ─────
  private importJobFrom(r: Row): ImportJobRecord {
    return {
      id: r.id as string, tenantId: r.tenant_id as string,
      kind: r.kind as ImportJobRecord['kind'], status: r.status as ImportJobRecord['status'],
      filename: r.filename as string, format: r.format as ImportJobRecord['format'],
      fileSha256: (r.file_sha256 as string | null) ?? null,
      totalRows: Number(r.total_rows), importedRows: Number(r.imported_rows),
      skippedRows: Number(r.skipped_rows), errorRows: Number(r.error_rows),
      duplicateRows: Number(r.duplicate_rows), warningCount: Number(r.warning_count),
      summary: JSON.parse((r.summary_json as string) || '{}') as Record<string, unknown>,
      errorMessage: (r.error_message as string | null) ?? null,
      createdBy: (r.created_by as string | null) ?? null, createdAt: r.created_at as string,
      completedAt: (r.completed_at as string | null) ?? null,
      revertedAt: (r.reverted_at as string | null) ?? null,
      revertedBy: (r.reverted_by as string | null) ?? null,
    };
  }
  async createImportJob(j: ImportJobRecord): Promise<void> {
    this.db.prepare(
      `INSERT INTO import_jobs (id, tenant_id, kind, status, filename, format, file_sha256,
         total_rows, imported_rows, skipped_rows, error_rows, duplicate_rows, warning_count,
         summary_json, error_message, created_by, created_at, completed_at, reverted_at, reverted_by)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(j.id, this.tid(), j.kind, j.status, j.filename, j.format, j.fileSha256,
      j.totalRows, j.importedRows, j.skippedRows, j.errorRows, j.duplicateRows, j.warningCount,
      JSON.stringify(j.summary), j.errorMessage, j.createdBy, j.createdAt, j.completedAt,
      j.revertedAt, j.revertedBy);
  }
  async updateImportJob(j: ImportJobRecord): Promise<boolean> {
    const res = this.db.prepare(
      `UPDATE import_jobs SET kind=?, status=?, filename=?, format=?, file_sha256=?, total_rows=?,
         imported_rows=?, skipped_rows=?, error_rows=?, duplicate_rows=?, warning_count=?,
         summary_json=?, error_message=?, completed_at=?, reverted_at=?, reverted_by=?
       WHERE id=? AND tenant_id=?`,
    ).run(j.kind, j.status, j.filename, j.format, j.fileSha256, j.totalRows, j.importedRows,
      j.skippedRows, j.errorRows, j.duplicateRows, j.warningCount, JSON.stringify(j.summary),
      j.errorMessage, j.completedAt, j.revertedAt, j.revertedBy, j.id, this.tid());
    return Number(res.changes) > 0;
  }
  async getImportJob(id: string): Promise<ImportJobRecord | null> {
    const r = this.db.prepare('SELECT * FROM import_jobs WHERE id = ? AND tenant_id = ?')
      .get(id, this.tid()) as Row | undefined;
    return r ? this.importJobFrom(r) : null;
  }
  async listImportJobs(limit = 50): Promise<ImportJobRecord[]> {
    const n = Math.max(1, Math.min(200, Math.floor(limit) || 50));
    return (this.db.prepare(
      'SELECT * FROM import_jobs WHERE tenant_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?',
    ).all(this.tid(), n) as Row[]).map((r) => this.importJobFrom(r));
  }
  async createImportJobItem(i: ImportJobItemRecord): Promise<void> {
    this.db.prepare(
      `INSERT INTO import_job_items (id, tenant_id, job_id, row_number, entity_type, entity_id,
         action, before_json, after_json, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
    ).run(i.id, this.tid(), i.jobId, i.rowNumber, i.entityType, i.entityId, i.action,
      i.before ? JSON.stringify(i.before) : null,
      i.after ? JSON.stringify(i.after) : null, i.createdAt);
  }
  async listImportJobItems(jobId: string): Promise<ImportJobItemRecord[]> {
    return (this.db.prepare(
      'SELECT * FROM import_job_items WHERE tenant_id = ? AND job_id = ? ORDER BY rowid',
    ).all(this.tid(), jobId) as Row[]).map((r) => ({
      id: r.id as string, tenantId: r.tenant_id as string, jobId: r.job_id as string,
      rowNumber: r.row_number === null ? null : Number(r.row_number),
      entityType: r.entity_type as string, entityId: r.entity_id as string,
      action: r.action as ImportJobItemRecord['action'],
      before: r.before_json ? JSON.parse(r.before_json as string) as Record<string, unknown> : null,
      after: r.after_json ? JSON.parse(r.after_json as string) as Record<string, unknown> : null,
      createdAt: r.created_at as string,
    }));
  }
  private productFrom(r: Row): ProductCatalogRecord {
    return {
      id: r.id as string, tenantId: r.tenant_id as string, name: r.name as string,
      normalizedName: r.normalized_name as string, category: r.category as string,
      sellingPriceGross: (r.selling_price_gross as string | null) ?? null,
      vatRatePct: (r.vat_rate_pct as string | null) ?? null,
      recipeId: (r.recipe_id as string | null) ?? null, active: r.active === 1,
      notes: r.notes as string, createdAt: r.created_at as string, updatedAt: r.updated_at as string,
    };
  }
  async listProducts(): Promise<ProductCatalogRecord[]> {
    return (this.db.prepare(
      'SELECT * FROM product_catalog WHERE tenant_id = ? ORDER BY name COLLATE NOCASE',
    ).all(this.tid()) as Row[]).map((r) => this.productFrom(r));
  }
  async getProduct(id: string): Promise<ProductCatalogRecord | null> {
    const r = this.db.prepare('SELECT * FROM product_catalog WHERE id = ? AND tenant_id = ?')
      .get(id, this.tid()) as Row | undefined;
    return r ? this.productFrom(r) : null;
  }
  async createProduct(p: ProductCatalogRecord): Promise<void> {
    this.db.prepare(
      `INSERT INTO product_catalog (id, tenant_id, name, normalized_name, category,
         selling_price_gross, vat_rate_pct, recipe_id, active, notes, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(p.id, this.tid(), p.name, p.normalizedName, p.category, p.sellingPriceGross,
      p.vatRatePct, p.recipeId, p.active ? 1 : 0, p.notes, p.createdAt, p.updatedAt);
  }
  async updateProduct(p: ProductCatalogRecord): Promise<boolean> {
    const res = this.db.prepare(
      `UPDATE product_catalog SET name=?, normalized_name=?, category=?, selling_price_gross=?,
         vat_rate_pct=?, recipe_id=?, active=?, notes=?, updated_at=?
       WHERE id=? AND tenant_id=?`,
    ).run(p.name, p.normalizedName, p.category, p.sellingPriceGross, p.vatRatePct,
      p.recipeId, p.active ? 1 : 0, p.notes, p.updatedAt, p.id, this.tid());
    return Number(res.changes) > 0;
  }
  async deleteProduct(id: string): Promise<boolean> {
    const res = this.db.prepare('DELETE FROM product_catalog WHERE id = ? AND tenant_id = ?')
      .run(id, this.tid());
    return Number(res.changes) > 0;
  }
  async listColumnMappings(kind: SmartImportKind): Promise<ImportColumnMappingRecord[]> {
    return (this.db.prepare(
      'SELECT * FROM import_column_mappings WHERE tenant_id = ? AND kind = ? ORDER BY header COLLATE NOCASE',
    ).all(this.tid(), kind) as Row[]).map((r) => ({
      id: r.id as string, tenantId: r.tenant_id as string, kind: r.kind as SmartImportKind,
      header: r.header as string, normalizedHeader: r.normalized_header as string,
      fieldKey: r.field_key as string, createdAt: r.created_at as string,
      updatedAt: r.updated_at as string,
    }));
  }
  async upsertColumnMapping(m: ImportColumnMappingRecord): Promise<void> {
    this.db.prepare(
      `INSERT INTO import_column_mappings (id, tenant_id, kind, header, normalized_header,
         field_key, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)
       ON CONFLICT(tenant_id, kind, normalized_header) DO UPDATE SET
         header = excluded.header, field_key = excluded.field_key, updated_at = excluded.updated_at`,
    ).run(m.id, this.tid(), m.kind, m.header, m.normalizedHeader, m.fieldKey, m.createdAt, m.updatedAt);
  }
  private invoiceDraftFrom(r: Row): InvoiceDraftRecord {
    return {
      id: r.id as string, tenantId: r.tenant_id as string,
      status: r.status as InvoiceDraftRecord['status'],
      ocrProvider: (r.ocr_provider as string | null) ?? null,
      filename: r.filename as string, mimeType: r.mime_type as string,
      sizeBytes: Number(r.size_bytes), fileSha256: r.file_sha256 as string,
      extraction: r.extraction_json ? JSON.parse(r.extraction_json as string) as InvoiceDraftRecord['extraction'] : null,
      reviewed: r.reviewed_json ? JSON.parse(r.reviewed_json as string) as InvoiceDraftRecord['reviewed'] : null,
      errorMessage: (r.error_message as string | null) ?? null,
      createdBy: (r.created_by as string | null) ?? null, createdAt: r.created_at as string,
      updatedAt: r.updated_at as string, confirmedAt: (r.confirmed_at as string | null) ?? null,
    };
  }
  async createInvoiceDraft(d: InvoiceDraftRecord): Promise<void> {
    this.db.prepare(
      `INSERT INTO invoice_drafts (id, tenant_id, status, ocr_provider, filename, mime_type,
         size_bytes, file_sha256, extraction_json, reviewed_json, error_message, created_by,
         created_at, updated_at, confirmed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(d.id, this.tid(), d.status, d.ocrProvider, d.filename, d.mimeType, d.sizeBytes,
      d.fileSha256, d.extraction ? JSON.stringify(d.extraction) : null,
      d.reviewed ? JSON.stringify(d.reviewed) : null, d.errorMessage, d.createdBy,
      d.createdAt, d.updatedAt, d.confirmedAt);
  }
  async updateInvoiceDraft(d: InvoiceDraftRecord): Promise<boolean> {
    const res = this.db.prepare(
      `UPDATE invoice_drafts SET status=?, ocr_provider=?, filename=?, mime_type=?, size_bytes=?,
         file_sha256=?, extraction_json=?, reviewed_json=?, error_message=?, updated_at=?, confirmed_at=?
       WHERE id=? AND tenant_id=?`,
    ).run(d.status, d.ocrProvider, d.filename, d.mimeType, d.sizeBytes, d.fileSha256,
      d.extraction ? JSON.stringify(d.extraction) : null,
      d.reviewed ? JSON.stringify(d.reviewed) : null, d.errorMessage, d.updatedAt,
      d.confirmedAt, d.id, this.tid());
    return Number(res.changes) > 0;
  }
  async getInvoiceDraft(id: string): Promise<InvoiceDraftRecord | null> {
    const r = this.db.prepare('SELECT * FROM invoice_drafts WHERE id = ? AND tenant_id = ?')
      .get(id, this.tid()) as Row | undefined;
    return r ? this.invoiceDraftFrom(r) : null;
  }
  async listInvoiceDrafts(limit = 50): Promise<InvoiceDraftRecord[]> {
    const n = Math.max(1, Math.min(200, Math.floor(limit) || 50));
    return (this.db.prepare(
      'SELECT * FROM invoice_drafts WHERE tenant_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?',
    ).all(this.tid(), n) as Row[]).map((r) => this.invoiceDraftFrom(r));
  }

  async getSettings(): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const r of this.db.prepare('SELECT key, value FROM settings WHERE tenant_id = ?').all(this.tid()) as Row[]) out[r.key as string] = r.value as string;
    return out;
  }
  async setSettings(values: Record<string, string>, updatedAt: string): Promise<void> {
    const stmt = this.db.prepare('INSERT INTO settings (tenant_id, key, value, updated_at) VALUES (?,?,?,?) ON CONFLICT(tenant_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at');
    this.db.exec('SAVEPOINT settings_write');
    try {
      for (const [k, v] of Object.entries(values)) stmt.run(this.tid(), k, v, updatedAt);
      this.db.exec('RELEASE settings_write');
    } catch (err) {
      this.db.exec('ROLLBACK TO settings_write');
      this.db.exec('RELEASE settings_write');
      throw err;
    }
  }

  async addAudit(e: Omit<AuditEntry, 'id'>): Promise<void> {
    this.db.prepare('INSERT INTO audit_log (tenant_id, at, user_id, user_name, action, entity, entity_id, detail) VALUES (?,?,?,?,?,?,?,?)').run(this.tid(), e.at, e.userId, e.userName, e.action, e.entity, e.entityId, e.detail);
  }
  async listAudit(f: { limit: number; beforeId?: number; userId?: string; q?: string }): Promise<AuditEntry[]> {
    const where: string[] = ['tenant_id = ?'];
    const args: (string | number)[] = [this.tid()];
    if (f.beforeId !== undefined) { where.push('id < ?'); args.push(f.beforeId); }
    if (f.userId) { where.push('user_id = ?'); args.push(f.userId); }
    if (f.q) {
      const like = `%${f.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      where.push("(action LIKE ? ESCAPE '\\' OR detail LIKE ? ESCAPE '\\' OR user_name LIKE ? ESCAPE '\\')");
      args.push(like, like, like);
    }
    const sql = `SELECT * FROM audit_log ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`;
    return (this.db.prepare(sql).all(...args, f.limit) as Row[]).map((r) => ({
      id: Number(r.id), tenantId: (r.tenant_id as string | null) ?? null, at: r.at as string, userId: (r.user_id as string | null) ?? null, userName: r.user_name as string,
      action: r.action as string, entity: (r.entity as string | null) ?? null, entityId: (r.entity_id as string | null) ?? null, detail: r.detail as string,
    }));
  }


  // ───── Empresas, membresías e invitaciones (S2) ─────

  private tenantFrom(r: Row): Tenant {
    return {
      id: r.id as string, name: r.name as string, legalName: (r.legal_name as string | null) ?? null,
      status: r.status as Tenant['status'],
      config: JSON.parse((r.config as string) || '{}') as Record<string, string>,
      createdAt: r.created_at as string, updatedAt: r.updated_at as string,
    };
  }
  async createTenant(tenant: Tenant): Promise<void> {
    this.db.prepare('INSERT INTO tenants (id, name, legal_name, status, config, created_at, updated_at) VALUES (?,?,?,?,?,?,?)')
      .run(tenant.id, tenant.name, tenant.legalName, tenant.status, JSON.stringify(tenant.config), tenant.createdAt, tenant.updatedAt);
    // Multilocal: toda empresa nace con su local principal.
    this.db.prepare(
      `INSERT OR IGNORE INTO locations (id, tenant_id, name, address, is_primary, active, created_at, updated_at)
       VALUES (?,?,?,NULL,1,1,?,?)`)
      .run(randomUUID(), tenant.id, tenant.name || 'Local principal', tenant.createdAt, tenant.updatedAt);
  }

  // ───── Locales (multilocal) ─────
  private locationFrom(r: Row): LocationRecord {
    return {
      id: r.id as string, tenantId: r.tenant_id as string, name: r.name as string,
      address: (r.address as string | null) ?? null,
      provinceCode: (r.province_code as string | null) ?? null,
      isPrimary: r.is_primary === 1, active: r.active === 1,
      createdAt: r.created_at as string, updatedAt: r.updated_at as string,
    };
  }
  async createLocation(r: LocationRecord): Promise<void> {
    this.db.prepare(
      `INSERT INTO locations (id, tenant_id, name, address, province_code, is_primary, active, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(r.id, this.tid(), r.name, r.address, r.provinceCode ?? null, r.isPrimary ? 1 : 0, r.active ? 1 : 0, r.createdAt, r.updatedAt);
  }
  async listLocations(): Promise<LocationRecord[]> {
    return (this.db.prepare('SELECT * FROM locations WHERE tenant_id = ? ORDER BY is_primary DESC, active DESC, name COLLATE NOCASE')
      .all(this.tid()) as Row[]).map((r) => this.locationFrom(r));
  }
  async getLocation(id: string): Promise<LocationRecord | null> {
    const r = this.db.prepare('SELECT * FROM locations WHERE id = ? AND tenant_id = ?').get(id, this.tid()) as Row | undefined;
    return r ? this.locationFrom(r) : null;
  }
  async updateLocation(r: LocationRecord): Promise<boolean> {
    const res = this.db.prepare(
      `UPDATE locations SET name=?, address=?, province_code=?, is_primary=?, active=?, updated_at=? WHERE id=? AND tenant_id=?`)
      .run(r.name, r.address, r.provinceCode ?? null, r.isPrimary ? 1 : 0, r.active ? 1 : 0, r.updatedAt, r.id, this.tid());
    return Number(res.changes) > 0;
  }
  async countTenants(): Promise<number> {
    return (this.db.prepare('SELECT count(*) AS n FROM tenants').get() as { n: number }).n;
  }

  async getTenant(id: string): Promise<Tenant | null> {
    const r = this.db.prepare('SELECT * FROM tenants WHERE id = ?').get(id) as Row | undefined;
    return r ? this.tenantFrom(r) : null;
  }
  async updateTenant(tenant: Tenant): Promise<boolean> {
    const res = this.db.prepare('UPDATE tenants SET name=?, legal_name=?, status=?, config=?, updated_at=? WHERE id=?')
      .run(tenant.name, tenant.legalName, tenant.status, JSON.stringify(tenant.config), tenant.updatedAt, tenant.id);
    return Number(res.changes) > 0;
  }
  private membershipViews(where: string, args: (string | number)[]): MembershipView[] {
    const rows = this.db.prepare(
      `SELECT m.tenant_id, m.user_id, m.role, m.created_at AS m_created_at, u.email, u.name AS user_name, u.active AS user_active,
              t.id AS t_id, t.name AS t_name, t.legal_name AS t_legal_name, t.status AS t_status, t.config AS t_config,
              t.created_at AS t_created_at, t.updated_at AS t_updated_at
         FROM memberships m JOIN users u ON u.id = m.user_id JOIN tenants t ON t.id = m.tenant_id
        WHERE ${where} ORDER BY t.name COLLATE NOCASE, u.active DESC, u.name COLLATE NOCASE`,
    ).all(...args) as Row[];
    return rows.map((r) => ({
      tenant: {
        id: r.t_id as string, name: r.t_name as string, legalName: (r.t_legal_name as string | null) ?? null,
        status: r.t_status as Tenant['status'], config: JSON.parse((r.t_config as string) || '{}') as Record<string, string>,
        createdAt: r.t_created_at as string, updatedAt: r.t_updated_at as string,
      },
      userId: r.user_id as string, email: r.email as string, name: r.user_name as string,
      role: r.role as TenantRole, active: r.user_active === 1, createdAt: r.m_created_at as string,
    }));
  }
  async listMembershipsForUser(userId: string): Promise<MembershipView[]> {
    return this.membershipViews('m.user_id = ?', [userId]);
  }
  async listMembers(tenantId: string): Promise<MembershipView[]> {
    return this.membershipViews('m.tenant_id = ?', [tenantId]);
  }
  async getMembership(tenantId: string, userId: string): Promise<Membership | null> {
    const r = this.db.prepare('SELECT * FROM memberships WHERE tenant_id = ? AND user_id = ?').get(tenantId, userId) as Row | undefined;
    return r ? { tenantId: r.tenant_id as string, userId: r.user_id as string, role: r.role as TenantRole, createdAt: r.created_at as string, updatedAt: r.updated_at as string } : null;
  }
  async upsertMembership(m: Membership): Promise<void> {
    this.db.prepare(
      `INSERT INTO memberships (tenant_id, user_id, role, created_at, updated_at) VALUES (?,?,?,?,?)
       ON CONFLICT(tenant_id, user_id) DO UPDATE SET role = excluded.role, updated_at = excluded.updated_at`,
    ).run(m.tenantId, m.userId, m.role, m.createdAt, m.updatedAt);
  }
  async deleteMembership(tenantId: string, userId: string): Promise<boolean> {
    return Number(this.db.prepare('DELETE FROM memberships WHERE tenant_id = ? AND user_id = ?').run(tenantId, userId).changes) > 0;
  }
  async countTenantOwners(tenantId: string): Promise<number> {
    return Number((this.db.prepare(
      `SELECT COUNT(*) AS n FROM memberships m JOIN users u ON u.id = m.user_id
        WHERE m.tenant_id = ? AND m.role = 'owner' AND u.active = 1`,
    ).get(tenantId) as Row).n);
  }
  private invitationFrom(r: Row): Invitation {
    return {
      id: r.id as string, tenantId: r.tenant_id as string, email: r.email as string, role: r.role as TenantRole,
      tokenHash: r.token_hash as string, status: r.status as Invitation['status'],
      invitedBy: (r.invited_by as string | null) ?? null, expiresAt: r.expires_at as string,
      acceptedAt: (r.accepted_at as string | null) ?? null, createdAt: r.created_at as string, updatedAt: r.updated_at as string,
    };
  }
  async createInvitation(inv: Invitation): Promise<void> {
    this.db.prepare(
      `INSERT INTO invitations (id, tenant_id, email, role, token_hash, status, invited_by, expires_at, accepted_at, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(inv.id, inv.tenantId, inv.email, inv.role, inv.tokenHash, inv.status, inv.invitedBy, inv.expiresAt, inv.acceptedAt, inv.createdAt, inv.updatedAt);
  }
  async getInvitationByTokenHash(tokenHash: string): Promise<Invitation | null> {
    const r = this.db.prepare('SELECT * FROM invitations WHERE token_hash = ?').get(tokenHash) as Row | undefined;
    return r ? this.invitationFrom(r) : null;
  }
  async listInvitations(tenantId: string): Promise<Invitation[]> {
    return (this.db.prepare('SELECT * FROM invitations WHERE tenant_id = ? ORDER BY created_at DESC').all(tenantId) as Row[])
      .map((r) => this.invitationFrom(r));
  }
  async updateInvitation(inv: Invitation): Promise<boolean> {
    const res = this.db.prepare(
      'UPDATE invitations SET email=?, role=?, status=?, expires_at=?, accepted_at=?, updated_at=? WHERE id=? AND tenant_id=?',
    ).run(inv.email, inv.role, inv.status, inv.expiresAt, inv.acceptedAt, inv.updatedAt, inv.id, inv.tenantId);
    return Number(res.changes) > 0;
  }

  // ───── Facturación (S4): representación sincronizada de Stripe ─────
  // Todas las consultas de empresa se acotan por tenant_id del contexto validado.

  private billingCustomerFrom(r: Row): BillingCustomerRecord {
    return {
      tenantId: r.tenant_id as string, stripeCustomerId: r.stripe_customer_id as string,
      email: (r.email as string | null) ?? null, name: (r.name as string | null) ?? null,
      createdAt: r.created_at as string, updatedAt: r.updated_at as string,
    };
  }
  async getBillingCustomer(): Promise<BillingCustomerRecord | null> {
    const r = this.db.prepare('SELECT * FROM billing_customers WHERE tenant_id = ?').get(this.tid()) as Row | undefined;
    return r ? this.billingCustomerFrom(r) : null;
  }
  async upsertBillingCustomer(c: BillingCustomerRecord): Promise<void> {
    this.db.prepare(
      `INSERT INTO billing_customers (tenant_id, stripe_customer_id, email, name, created_at, updated_at)
       VALUES (?,?,?,?,?,?)
       ON CONFLICT(tenant_id) DO UPDATE SET stripe_customer_id=excluded.stripe_customer_id,
         email=excluded.email, name=excluded.name, updated_at=excluded.updated_at`,
    ).run(this.tid(), c.stripeCustomerId, c.email, c.name, c.createdAt, c.updatedAt);
  }
  async findTenantByStripeCustomer(stripeCustomerId: string): Promise<string | null> {
    const r = this.db.prepare('SELECT tenant_id FROM billing_customers WHERE stripe_customer_id = ?')
      .get(stripeCustomerId) as Row | undefined;
    return r ? (r.tenant_id as string) : null;
  }

  private subscriptionFrom(r: Row): SubscriptionRecord {
    return {
      id: r.id as string, tenantId: r.tenant_id as string,
      stripeSubscriptionId: r.stripe_subscription_id as string,
      stripeCustomerId: r.stripe_customer_id as string,
      stripePriceId: (r.stripe_price_id as string | null) ?? null,
      planId: (r.plan_id as PlanId | null) ?? null,
      interval: (r.interval as BillingInterval | null) ?? null,
      status: r.status as SubscriptionStatus,
      currentPeriodStart: (r.current_period_start as string | null) ?? null,
      currentPeriodEnd: (r.current_period_end as string | null) ?? null,
      trialStart: (r.trial_start as string | null) ?? null,
      trialEnd: (r.trial_end as string | null) ?? null,
      cancelAtPeriodEnd: r.cancel_at_period_end === 1,
      cancelAt: (r.cancel_at as string | null) ?? null,
      canceledAt: (r.canceled_at as string | null) ?? null,
      paymentFailedAt: (r.payment_failed_at as string | null) ?? null,
      lastEventAt: (r.last_event_at as string | null) ?? null,
      createdAt: r.created_at as string, updatedAt: r.updated_at as string,
    };
  }
  async getCurrentSubscription(): Promise<SubscriptionRecord | null> {
    // La vigente: primero las no terminales, luego la más reciente.
    const r = this.db.prepare(
      `SELECT * FROM subscriptions WHERE tenant_id = ?
        ORDER BY CASE WHEN status IN ('canceled','incomplete_expired') THEN 1 ELSE 0 END,
                 created_at DESC, rowid DESC LIMIT 1`,
    ).get(this.tid()) as Row | undefined;
    return r ? this.subscriptionFrom(r) : null;
  }
  async getSubscriptionByStripeId(stripeSubscriptionId: string): Promise<SubscriptionRecord | null> {
    const r = this.db.prepare(
      'SELECT * FROM subscriptions WHERE stripe_subscription_id = ? AND tenant_id = ?',
    ).get(stripeSubscriptionId, this.tid()) as Row | undefined;
    return r ? this.subscriptionFrom(r) : null;
  }
  async upsertSubscription(s: SubscriptionRecord): Promise<void> {
    this.db.prepare(
      `INSERT INTO subscriptions (id, tenant_id, stripe_subscription_id, stripe_customer_id, stripe_price_id,
         plan_id, interval, status, current_period_start, current_period_end, trial_start, trial_end,
         cancel_at_period_end, cancel_at, canceled_at, payment_failed_at, last_event_at, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(stripe_subscription_id) DO UPDATE SET
         stripe_customer_id=excluded.stripe_customer_id, stripe_price_id=excluded.stripe_price_id,
         plan_id=excluded.plan_id, interval=excluded.interval, status=excluded.status,
         current_period_start=excluded.current_period_start, current_period_end=excluded.current_period_end,
         trial_start=excluded.trial_start, trial_end=excluded.trial_end,
         cancel_at_period_end=excluded.cancel_at_period_end, cancel_at=excluded.cancel_at,
         canceled_at=excluded.canceled_at, payment_failed_at=excluded.payment_failed_at,
         last_event_at=excluded.last_event_at, updated_at=excluded.updated_at
       WHERE subscriptions.tenant_id = excluded.tenant_id`,
    ).run(
      s.id, this.tid(), s.stripeSubscriptionId, s.stripeCustomerId, s.stripePriceId, s.planId, s.interval,
      s.status, s.currentPeriodStart, s.currentPeriodEnd, s.trialStart, s.trialEnd,
      s.cancelAtPeriodEnd ? 1 : 0, s.cancelAt, s.canceledAt, s.paymentFailedAt, s.lastEventAt,
      s.createdAt, s.updatedAt,
    );
  }

  private paymentFrom(r: Row): PaymentRecord {
    return {
      id: r.id as string, tenantId: r.tenant_id as string,
      stripeInvoiceId: r.stripe_invoice_id as string,
      stripeSubscriptionId: (r.stripe_subscription_id as string | null) ?? null,
      stripeCustomerId: (r.stripe_customer_id as string | null) ?? null,
      number: (r.number as string | null) ?? null,
      status: (r.status as string | null) ?? null,
      amountDueCents: Number(r.amount_due_cents), amountPaidCents: Number(r.amount_paid_cents),
      currency: r.currency as string,
      periodStart: (r.period_start as string | null) ?? null,
      periodEnd: (r.period_end as string | null) ?? null,
      hostedInvoiceUrl: (r.hosted_invoice_url as string | null) ?? null,
      invoicePdfUrl: (r.invoice_pdf_url as string | null) ?? null,
      paidAt: (r.paid_at as string | null) ?? null,
      lastEventAt: (r.last_event_at as string | null) ?? null,
      createdAt: r.created_at as string, updatedAt: r.updated_at as string,
    };
  }
  async listPaymentRecords(limit = 24): Promise<PaymentRecord[]> {
    return (this.db.prepare(
      'SELECT * FROM payment_records WHERE tenant_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?',
    ).all(this.tid(), limit) as Row[]).map((r) => this.paymentFrom(r));
  }
  async upsertPaymentRecord(p: PaymentRecord): Promise<void> {
    this.db.prepare(
      `INSERT INTO payment_records (id, tenant_id, stripe_invoice_id, stripe_subscription_id, stripe_customer_id,
         number, status, amount_due_cents, amount_paid_cents, currency, period_start, period_end,
         hosted_invoice_url, invoice_pdf_url, paid_at, last_event_at, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(stripe_invoice_id) DO UPDATE SET
         stripe_subscription_id=excluded.stripe_subscription_id, stripe_customer_id=excluded.stripe_customer_id,
         number=excluded.number, status=excluded.status, amount_due_cents=excluded.amount_due_cents,
         amount_paid_cents=excluded.amount_paid_cents, currency=excluded.currency,
         period_start=excluded.period_start, period_end=excluded.period_end,
         hosted_invoice_url=excluded.hosted_invoice_url, invoice_pdf_url=excluded.invoice_pdf_url,
         paid_at=excluded.paid_at, last_event_at=excluded.last_event_at, updated_at=excluded.updated_at
       WHERE payment_records.tenant_id = excluded.tenant_id`,
    ).run(
      p.id, this.tid(), p.stripeInvoiceId, p.stripeSubscriptionId, p.stripeCustomerId, p.number, p.status,
      p.amountDueCents, p.amountPaidCents, p.currency, p.periodStart, p.periodEnd, p.hostedInvoiceUrl,
      p.invoicePdfUrl, p.paidAt, p.lastEventAt, p.createdAt, p.updatedAt,
    );
  }

  async recordBillingEvent(e: BillingEventRecord): Promise<boolean> {
    const res = this.db.prepare(
      `INSERT OR IGNORE INTO subscription_events
         (stripe_event_id, type, tenant_id, event_created_at, processed_at, outcome, detail)
       VALUES (?,?,?,?,?,?,?)`,
    ).run(e.stripeEventId, e.type, e.tenantId, e.eventCreatedAt, e.processedAt, e.outcome, e.detail);
    return Number(res.changes) > 0;
  }
  async updateBillingEventOutcome(
    stripeEventId: string, outcome: BillingEventRecord['outcome'], detail: string, tenantId: string | null,
  ): Promise<void> {
    this.db.prepare(
      'UPDATE subscription_events SET outcome = ?, detail = ?, tenant_id = COALESCE(?, tenant_id) WHERE stripe_event_id = ?',
    ).run(outcome, detail, tenantId, stripeEventId);
  }
  async listBillingEvents(limit = 50): Promise<BillingEventRecord[]> {
    return (this.db.prepare(
      'SELECT * FROM subscription_events ORDER BY processed_at DESC, rowid DESC LIMIT ?',
    ).all(limit) as Row[]).map((r) => ({
      stripeEventId: r.stripe_event_id as string, type: r.type as string,
      tenantId: (r.tenant_id as string | null) ?? null,
      eventCreatedAt: r.event_created_at as string, processedAt: r.processed_at as string,
      outcome: r.outcome as BillingEventRecord['outcome'], detail: r.detail as string,
    }));
  }

  private trialFrom(r: Row): TrialRecord {
    return {
      tenantId: r.tenant_id as string, planId: r.plan_id as PlanId,
      startedAt: r.started_at as string, endsAt: r.ends_at as string,
      emailHash: r.email_hash as string,
      convertedAt: (r.converted_at as string | null) ?? null,
      createdAt: r.created_at as string, updatedAt: r.updated_at as string,
    };
  }
  async getTrial(): Promise<TrialRecord | null> {
    const r = this.db.prepare('SELECT * FROM billing_trials WHERE tenant_id = ?').get(this.tid()) as Row | undefined;
    return r ? this.trialFrom(r) : null;
  }
  async upsertTrial(t: TrialRecord): Promise<void> {
    this.db.prepare(
      `INSERT INTO billing_trials (tenant_id, plan_id, started_at, ends_at, email_hash, converted_at, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?)
       ON CONFLICT(tenant_id) DO UPDATE SET plan_id=excluded.plan_id, started_at=excluded.started_at,
         ends_at=excluded.ends_at, email_hash=excluded.email_hash, converted_at=excluded.converted_at,
         updated_at=excluded.updated_at`,
    ).run(this.tid(), t.planId, t.startedAt, t.endsAt, t.emailHash, t.convertedAt, t.createdAt, t.updatedAt);
  }
  async trialExistsForEmailHash(emailHash: string, exceptTenantId: string): Promise<boolean> {
    const r = this.db.prepare(
      'SELECT COUNT(*) AS n FROM billing_trials WHERE email_hash = ? AND tenant_id <> ?',
    ).get(emailHash, exceptTenantId) as Row;
    return Number(r.n) > 0;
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
    const rows = this.db.prepare('SELECT * FROM ingredients WHERE tenant_id = ? ORDER BY name COLLATE NOCASE').all(this.tid()) as Row[];
    return rows.map(toIngredient);
  }

  async getIngredient(id: string): Promise<Ingredient | null> {
    const row = this.db.prepare('SELECT * FROM ingredients WHERE id = ? AND tenant_id = ?').get(id, this.tid()) as Row | undefined;
    return row ? toIngredient(row) : null;
  }

  async createIngredient(i: Ingredient): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO ingredients (tenant_id, id, name, category, supplier, supplier_id, purchase_price, purchase_quantity,
           purchase_unit, consumption_unit, waste_pct, price_updated_at, stock_base, min_stock_base, is_demo,
           created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        this.tid(), i.id, i.name, i.category, i.supplier, i.supplierId, i.purchasePrice, i.purchaseQuantity, i.purchaseUnit,
        i.consumptionUnit, i.wastePct, i.priceUpdatedAt, i.stockBase, i.minStockBase, i.isDemo ? 1 : 0,
        i.createdAt, i.updatedAt,
      );
    // Stock por local: las existencias/mínimo de partida viven en el principal.
    const primary = this.ensurePrimaryLocationId(i.createdAt);
    if (primary) {
      this.db.prepare(
        `INSERT OR IGNORE INTO ingredient_location_stock
           (tenant_id, ingredient_id, location_id, stock_base, min_stock_base, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?)`,
      ).run(this.tid(), i.id, primary, i.stockBase, i.minStockBase, i.createdAt, i.updatedAt);
    }
  }

  async updateIngredient(i: Ingredient): Promise<boolean> {
    const res = this.db
      .prepare(
        `UPDATE ingredients SET name=?, category=?, supplier=?, supplier_id=?, purchase_price=?, purchase_quantity=?,
           purchase_unit=?, consumption_unit=?, waste_pct=?, price_updated_at=?, is_demo=?, updated_at=?
         WHERE id=? AND tenant_id=?`,
      )
      .run(
        i.name, i.category, i.supplier, i.supplierId, i.purchasePrice, i.purchaseQuantity, i.purchaseUnit,
        i.consumptionUnit, i.wastePct, i.priceUpdatedAt, i.isDemo ? 1 : 0, i.updatedAt, i.id, this.tid(),
      );
    return Number(res.changes) > 0;
  }

  async deleteIngredient(id: string): Promise<boolean> {
    const res = this.db.prepare('DELETE FROM ingredients WHERE id = ? AND tenant_id = ?').run(id, this.tid());
    return Number(res.changes) > 0;
  }

  // ───── Recetas ─────

  private linesFor(recipeId: string): RecipeLine[] {
    const rows = this.db
      .prepare('SELECT ingredient_id, quantity, unit FROM recipe_lines WHERE recipe_id = ? AND tenant_id = ? ORDER BY position')
      .all(recipeId, this.tid()) as Row[];
    return rows.map((r) => ({ ingredientId: r.ingredient_id as string, quantity: r.quantity as string, unit: r.unit as UnitCode }));
  }

  async listRecipes(): Promise<Recipe[]> {
    const rows = this.db.prepare('SELECT * FROM recipes WHERE tenant_id = ? ORDER BY name COLLATE NOCASE').all(this.tid()) as Row[];
    return rows.map((r) => toRecipe(r, this.linesFor(r.id as string)));
  }

  async getRecipe(id: string): Promise<Recipe | null> {
    const row = this.db.prepare('SELECT * FROM recipes WHERE id = ? AND tenant_id = ?').get(id, this.tid()) as Row | undefined;
    return row ? toRecipe(row, this.linesFor(id)) : null;
  }

  async recipesUsingIngredient(ingredientId: string): Promise<Recipe[]> {
    const rows = this.db
      .prepare(
        `SELECT r.* FROM recipes r WHERE r.tenant_id = ? AND r.id IN
           (SELECT recipe_id FROM recipe_lines WHERE ingredient_id = ? AND tenant_id = ?)
         ORDER BY r.name COLLATE NOCASE`,
      )
      .all(this.tid(), ingredientId, this.tid()) as Row[];
    return rows.map((r) => toRecipe(r, this.linesFor(r.id as string)));
  }

  private writeLines(recipe: Recipe): void {
    this.db.prepare('DELETE FROM recipe_lines WHERE recipe_id = ? AND tenant_id = ?').run(recipe.id, this.tid());
    const insert = this.db.prepare(
      'INSERT INTO recipe_lines (tenant_id, recipe_id, position, ingredient_id, quantity, unit) VALUES (?,?,?,?,?,?)',
    );
    recipe.lines.forEach((l, pos) => insert.run(this.tid(), recipe.id, pos, l.ingredientId, l.quantity, l.unit));
  }

  async createRecipe(r: Recipe): Promise<void> {
    await this.transaction(async () => {
      this.db
        .prepare(
          `INSERT INTO recipes (tenant_id, id, name, description, category, servings, vat_rate_pct, selling_price_gross,
             target_food_cost_pct, is_demo, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          this.tid(), r.id, r.name, r.description, r.category, r.servings, r.vatRatePct, r.sellingPriceGross,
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
             target_food_cost_pct=?, is_demo=?, updated_at=? WHERE id=? AND tenant_id=?`,
        )
        .run(
          r.name, r.description, r.category, r.servings, r.vatRatePct, r.sellingPriceGross,
          r.targetFoodCostPct, r.isDemo ? 1 : 0, r.updatedAt, r.id, this.tid(),
        );
      if (Number(res.changes) === 0) return false;
      this.writeLines(r);
      return true;
    });
  }

  async deleteRecipe(id: string): Promise<boolean> {
    const res = this.db.prepare('DELETE FROM recipes WHERE id = ? AND tenant_id = ?').run(id, this.tid());
    return Number(res.changes) > 0;
  }

  // ───── Datos de demostración ─────

  // ───── Finanzas ─────

  private static toFinanceEntry(r: Row): FinanceEntry {
    return {
      id: r.id as string,
      locationId: (r.location_id as string | null) ?? null,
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
    const rows = this.db.prepare('SELECT * FROM finance_entries WHERE tenant_id = ? ORDER BY date DESC, created_at DESC, rowid DESC').all(this.tid()) as Row[];
    return rows.map(SqliteRepository.toFinanceEntry);
  }

  async getFinanceEntry(id: string): Promise<FinanceEntry | null> {
    const row = this.db.prepare('SELECT * FROM finance_entries WHERE id = ? AND tenant_id = ?').get(id, this.tid()) as Row | undefined;
    return row ? SqliteRepository.toFinanceEntry(row) : null;
  }

  async createFinanceEntry(e: FinanceEntry): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO finance_entries (tenant_id, id, location_id, kind, date, category, description, net, vat_pct, payment_method, notes, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(this.tid(), e.id, this.locOrPrimary(e.locationId), e.kind, e.date, e.category, e.description, e.net, e.vatPct, e.paymentMethod, e.notes, e.createdAt, e.updatedAt);
  }

  async updateFinanceEntry(e: FinanceEntry): Promise<boolean> {
    const res = this.db
      .prepare(`UPDATE finance_entries SET location_id=COALESCE(?, location_id), kind=?, date=?, category=?, description=?, net=?, vat_pct=?, payment_method=?, notes=?, updated_at=? WHERE id=? AND tenant_id=?`)
      .run(e.locationId ?? null, e.kind, e.date, e.category, e.description, e.net, e.vatPct, e.paymentMethod, e.notes, e.updatedAt, e.id, this.tid());
    return Number(res.changes) > 0;
  }

  async deleteFinanceEntry(id: string): Promise<boolean> {
    const res = this.db.prepare('DELETE FROM finance_entries WHERE id = ? AND tenant_id = ?').run(id, this.tid());
    return Number(res.changes) > 0;
  }

  async hasDemoData(): Promise<boolean> {
    const a = this.db.prepare('SELECT 1 AS x FROM recipes WHERE is_demo = 1 AND tenant_id = ? LIMIT 1').get(this.tid());
    const b = this.db.prepare('SELECT 1 AS x FROM ingredients WHERE is_demo = 1 AND tenant_id = ? LIMIT 1').get(this.tid());
    return Boolean(a || b);
  }

  async deleteDemoData(): Promise<{ recipes: number; ingredients: number }> {
    return this.transaction(async () => {
      const recipes = Number(this.db.prepare('DELETE FROM recipes WHERE is_demo = 1 AND tenant_id = ?').run(this.tid()).changes);
      // Un ingrediente demo usado en una receta, compra o movimiento del usuario se conserva (historia).
      const ingredients = Number(
        this.db
          .prepare(
            `DELETE FROM ingredients WHERE is_demo = 1 AND tenant_id = ?
               AND id NOT IN (SELECT ingredient_id FROM recipe_lines WHERE tenant_id = ?)
               AND id NOT IN (SELECT ingredient_id FROM purchase_lines WHERE tenant_id = ?)
               AND id NOT IN (SELECT ingredient_id FROM inventory_movements WHERE tenant_id = ?)`,
          )
          .run(this.tid(), this.tid(), this.tid(), this.tid()).changes,
      );
      return { recipes, ingredients };
    });
  }

  // ───── Existencias por local ─────

  /** Principal de la empresa activa, creándolo si la empresa existe y aún no lo tiene. */
  private ensurePrimaryLocationId(stamp = new Date().toISOString()): string | null {
    const existing = this.primaryLocationId();
    if (existing) return existing;
    const tenant = this.db.prepare('SELECT id, name FROM tenants WHERE id = ?').get(this.tid()) as Row | undefined;
    if (!tenant) return null;
    const id = randomUUID();
    this.db.prepare(
      `INSERT OR IGNORE INTO locations (id, tenant_id, name, address, is_primary, active, created_at, updated_at)
       VALUES (?,?,?,NULL,1,1,?,?)`,
    ).run(id, this.tid(), (tenant.name as string) || 'Local principal', stamp, stamp);
    return this.primaryLocationId();
  }

  /** Totales exactos del ingrediente = suma por locales (Decimal, nunca REAL). */
  private syncIngredientTotals(ingredientId: string, updatedAt: string): void {
    const rows = this.db.prepare(
      'SELECT stock_base, min_stock_base FROM ingredient_location_stock WHERE tenant_id = ? AND ingredient_id = ?',
    ).all(this.tid(), ingredientId) as Row[];
    const stock = Decimal.sum(rows.map((r) => Decimal.parse(r.stock_base as string)));
    const min = Decimal.sum(rows.map((r) => Decimal.parse(r.min_stock_base as string)));
    this.db.prepare('UPDATE ingredients SET stock_base = ?, min_stock_base = ?, updated_at = ? WHERE id = ? AND tenant_id = ?')
      .run(stock.toString(), min.toString(), updatedAt, ingredientId, this.tid());
  }

  private static toLocationStock(r: Row): IngredientLocationStock {
    return {
      ingredientId: r.ingredient_id as string, locationId: r.location_id as string,
      stockBase: r.stock_base as string, minStockBase: r.min_stock_base as string,
      updatedAt: r.updated_at as string,
    };
  }

  async listLocationStock(filter: { ingredientId?: string; locationId?: string } = {}): Promise<IngredientLocationStock[]> {
    const where = ['tenant_id = ?'];
    const args: string[] = [this.tid()];
    if (filter.ingredientId) { where.push('ingredient_id = ?'); args.push(filter.ingredientId); }
    if (filter.locationId) { where.push('location_id = ?'); args.push(filter.locationId); }
    const rows = this.db.prepare(
      `SELECT * FROM ingredient_location_stock WHERE ${where.join(' AND ')} ORDER BY ingredient_id, location_id`,
    ).all(...args) as Row[];
    return rows.map(SqliteRepository.toLocationStock);
  }

  async getLocationStock(ingredientId: string, locationId: string | null): Promise<IngredientLocationStock | null> {
    const loc = locationId ?? this.primaryLocationId();
    if (!loc) return null;
    const r = this.db.prepare(
      'SELECT * FROM ingredient_location_stock WHERE tenant_id = ? AND ingredient_id = ? AND location_id = ?',
    ).get(this.tid(), ingredientId, loc) as Row | undefined;
    return r ? SqliteRepository.toLocationStock(r) : null;
  }

  private upsertLocationStock(
    ingredientId: string, locationId: string | null,
    patch: { stockBase?: string; minStockBase?: string }, updatedAt: string,
  ): boolean {
    const ing = this.db.prepare('SELECT id FROM ingredients WHERE id = ? AND tenant_id = ?').get(ingredientId, this.tid());
    if (!ing) return false;
    const loc = locationId ?? this.ensurePrimaryLocationId(updatedAt);
    if (!loc) return false;
    const locRow = this.db.prepare('SELECT id FROM locations WHERE id = ? AND tenant_id = ?').get(loc, this.tid());
    if (!locRow) return false;
    const current = this.db.prepare(
      'SELECT stock_base, min_stock_base FROM ingredient_location_stock WHERE tenant_id = ? AND ingredient_id = ? AND location_id = ?',
    ).get(this.tid(), ingredientId, loc) as Row | undefined;
    const stockBase = patch.stockBase ?? (current?.stock_base as string | undefined) ?? '0';
    const minStockBase = patch.minStockBase ?? (current?.min_stock_base as string | undefined) ?? '0';
    this.db.prepare(
      `INSERT INTO ingredient_location_stock (tenant_id, ingredient_id, location_id, stock_base, min_stock_base, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?)
       ON CONFLICT(tenant_id, ingredient_id, location_id)
       DO UPDATE SET stock_base = excluded.stock_base, min_stock_base = excluded.min_stock_base, updated_at = excluded.updated_at`,
    ).run(this.tid(), ingredientId, loc, stockBase, minStockBase, updatedAt, updatedAt);
    this.syncIngredientTotals(ingredientId, updatedAt);
    return true;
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
    const a = this.db.prepare('SELECT COUNT(*) AS n FROM purchase_lines WHERE ingredient_id = ? AND tenant_id = ?').get(id, this.tid()) as Row;
    const b = this.db.prepare('SELECT COUNT(*) AS n FROM inventory_movements WHERE ingredient_id = ? AND tenant_id = ?').get(id, this.tid()) as Row;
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
      directoryEntryId: (r.directory_entry_id as string | null) ?? null,
      createdAt: r.created_at as string,
      updatedAt: r.updated_at as string,
    };
  }

  async listSuppliers(): Promise<Supplier[]> {
    const rows = this.db.prepare('SELECT * FROM suppliers WHERE tenant_id = ? ORDER BY name COLLATE NOCASE').all(this.tid()) as Row[];
    return rows.map(SqliteRepository.toSupplier);
  }

  async getSupplier(id: string): Promise<Supplier | null> {
    const row = this.db.prepare('SELECT * FROM suppliers WHERE id = ? AND tenant_id = ?').get(id, this.tid()) as Row | undefined;
    return row ? SqliteRepository.toSupplier(row) : null;
  }

  async findSupplierByName(name: string): Promise<Supplier | null> {
    const row = this.db.prepare('SELECT * FROM suppliers WHERE name = ? COLLATE NOCASE AND tenant_id = ?').get(name, this.tid()) as Row | undefined;
    return row ? SqliteRepository.toSupplier(row) : null;
  }

  async createSupplier(s: Supplier): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO suppliers (tenant_id, id, name, tax_id, contact_name, phone, email, address, notes, active, directory_entry_id, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(this.tid(), s.id, s.name, s.taxId, s.contactName, s.phone, s.email, s.address, s.notes, s.active ? 1 : 0, s.directoryEntryId ?? null, s.createdAt, s.updatedAt);
  }

  async updateSupplier(s: Supplier): Promise<boolean> {
    const res = this.db
      .prepare(
        `UPDATE suppliers SET name=?, tax_id=?, contact_name=?, phone=?, email=?, address=?, notes=?, active=?, directory_entry_id=?, updated_at=?
         WHERE id=? AND tenant_id=?`,
      )
      .run(s.name, s.taxId, s.contactName, s.phone, s.email, s.address, s.notes, s.active ? 1 : 0, s.directoryEntryId ?? null, s.updatedAt, s.id, this.tid());
    return Number(res.changes) > 0;
  }

  async deleteSupplier(id: string): Promise<boolean> {
    const res = this.db.prepare('DELETE FROM suppliers WHERE id = ? AND tenant_id = ?').run(id, this.tid());
    return Number(res.changes) > 0;
  }

  async supplierDependencies(id: string): Promise<{ ingredients: number; purchases: number; deposits: number }> {
    const a = this.db.prepare('SELECT COUNT(*) AS n FROM ingredients WHERE supplier_id = ? AND tenant_id = ?').get(id, this.tid()) as Row;
    const b = this.db.prepare('SELECT COUNT(*) AS n FROM purchases WHERE supplier_id = ? AND tenant_id = ?').get(id, this.tid()) as Row;
    const c = this.db.prepare('SELECT COUNT(*) AS n FROM deposits WHERE supplier_id = ? AND tenant_id = ?').get(id, this.tid()) as Row;
    return { ingredients: Number(a.n), purchases: Number(b.n), deposits: Number(c.n) };
  }

  // ───── Movimientos ─────

  private static toMovement(r: Row): InventoryMovement {
    return {
      id: r.id as string,
      locationId: (r.location_id as string | null) ?? null,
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
        `INSERT INTO inventory_movements (tenant_id, id, location_id, ingredient_id, type, quantity_base, quantity, unit, stock_before_base,
           stock_after_base, reason, purchase_id, idempotency_key, negative_authorized, negative_reason, actor, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        this.tid(), m.id, this.locOrPrimary(m.locationId), m.ingredientId, m.type, m.quantityBase, m.quantity, m.unit, m.stockBeforeBase, m.stockAfterBase,
        m.reason, m.purchaseId, m.idempotencyKey, m.negativeAuthorized ? 1 : 0, m.negativeReason, m.actor, m.createdAt,
      );
  }

  async listMovements(filter: { ingredientId?: string; purchaseId?: string; locationId?: string; limit?: number } = {}): Promise<InventoryMovement[]> {
    const where: string[] = ['tenant_id = ?'];
    const args: (string | number)[] = [this.tid()];
    if (filter.ingredientId) { where.push('ingredient_id = ?'); args.push(filter.ingredientId); }
    if (filter.purchaseId) { where.push('purchase_id = ?'); args.push(filter.purchaseId); }
    if (filter.locationId) { where.push('location_id = ?'); args.push(filter.locationId); }
    let sql = 'SELECT * FROM inventory_movements';
    if (where.length) sql += ` WHERE ${where.join(' AND ')}`;
    sql += ' ORDER BY created_at DESC, rowid DESC';
    if (filter.limit) { sql += ' LIMIT ?'; args.push(filter.limit); }
    return (this.db.prepare(sql).all(...args) as Row[]).map(SqliteRepository.toMovement);
  }

  async findMovementByKey(key: string): Promise<InventoryMovement | null> {
    const row = this.db.prepare('SELECT * FROM inventory_movements WHERE idempotency_key = ? AND tenant_id = ?').get(key, this.tid()) as Row | undefined;
    return row ? SqliteRepository.toMovement(row) : null;
  }

  // ───── Compras ─────

  private purchaseLinesFor(purchaseId: string): PurchaseLineInput[] {
    const rows = this.db
      .prepare('SELECT * FROM purchase_lines WHERE purchase_id = ? AND tenant_id = ? ORDER BY position')
      .all(purchaseId, this.tid()) as Row[];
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
      locationId: (r.location_id as string | null) ?? null,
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
    const rows = this.db.prepare('SELECT * FROM purchases WHERE tenant_id = ? ORDER BY date DESC, created_at DESC, rowid DESC').all(this.tid()) as Row[];
    return rows.map((r) => this.toPurchase(r));
  }

  async getPurchase(id: string): Promise<Purchase | null> {
    const row = this.db.prepare('SELECT * FROM purchases WHERE id = ? AND tenant_id = ?').get(id, this.tid()) as Row | undefined;
    return row ? this.toPurchase(row) : null;
  }

  async findPurchaseByKey(key: string): Promise<Purchase | null> {
    const row = this.db.prepare('SELECT * FROM purchases WHERE idempotency_key = ? AND tenant_id = ?').get(key, this.tid()) as Row | undefined;
    return row ? this.toPurchase(row) : null;
  }

  async findPurchaseByDocument(supplierId: string, documentNumber: string, excludeId?: string): Promise<Purchase | null> {
    const row = this.db
      .prepare(
        `SELECT * FROM purchases WHERE tenant_id = ? AND supplier_id = ? AND document_number = ? COLLATE NOCASE
           AND status <> 'voided' AND id <> ?`,
      )
      .get(this.tid(), supplierId, documentNumber, excludeId ?? '') as Row | undefined;
    return row ? this.toPurchase(row) : null;
  }

  private writePurchaseLines(p: Purchase): void {
    this.db.prepare('DELETE FROM purchase_lines WHERE purchase_id = ? AND tenant_id = ?').run(p.id, this.tid());
    const insert = this.db.prepare(
      `INSERT INTO purchase_lines (tenant_id, purchase_id, position, ingredient_id, quantity, unit, unit_price, discount_pct, vat_pct)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    );
    p.lines.forEach((l, pos) => insert.run(this.tid(), p.id, pos, l.ingredientId, l.quantity, l.unit, l.unitPrice, l.discountPct, l.vatPct));
  }

  async createPurchase(p: Purchase): Promise<void> {
    await this.transaction(async () => {
      this.db
        .prepare(
          `INSERT INTO purchases (tenant_id, id, location_id, supplier_id, date, document_number, notes, status, received_at, voided_at,
             void_reason, idempotency_key, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          this.tid(), p.id, this.locOrPrimary(p.locationId), p.supplierId, p.date, p.documentNumber, p.notes, p.status, p.receivedAt, p.voidedAt, p.voidReason,
          p.idempotencyKey, p.createdAt, p.updatedAt,
        );
      this.writePurchaseLines(p);
    });
  }

  async updatePurchase(p: Purchase): Promise<boolean> {
    return this.transaction(async () => {
      const res = this.db
        .prepare(
          `UPDATE purchases SET location_id=COALESCE(?, location_id), supplier_id=?, date=?, document_number=?, notes=?, status=?, received_at=?, voided_at=?,
             void_reason=?, updated_at=? WHERE id=? AND tenant_id=?`,
        )
        .run(p.locationId ?? null, p.supplierId, p.date, p.documentNumber, p.notes, p.status, p.receivedAt, p.voidedAt, p.voidReason, p.updatedAt, p.id, this.tid());
      if (Number(res.changes) === 0) return false;
      this.writePurchaseLines(p);
      return true;
    });
  }

  async deletePurchase(id: string): Promise<boolean> {
    const res = this.db.prepare('DELETE FROM purchases WHERE id = ? AND tenant_id = ?').run(id, this.tid());
    return Number(res.changes) > 0;
  }
}
