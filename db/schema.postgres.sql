-- OBSOLETO (S1): borrador anterior, sin uso. La fuente de verdad son src/data/postgres/migrations/ (ver docs/POSTGRES.md).
-- Aquí los importes eran NUMERIC(14,4)/(18,6), que redondean en silencio.
-- Brandium · esquema PostgreSQL (Fase 1: Kitchen)
-- Equivale al esquema SQLite de src/data/sqlite.ts, con tipos nativos:
--   · importes y cantidades en NUMERIC (exactos), nunca en REAL/DOUBLE;
--   · fechas en TIMESTAMPTZ;
--   · ids UUID.
-- Pendiente para Fase 8: columna business_id (multi-tenant) + políticas Row Level Security.

CREATE TABLE IF NOT EXISTS ingredients (
  id                UUID PRIMARY KEY,
  name              TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  category          TEXT NOT NULL CHECK (char_length(category) BETWEEN 1 AND 60),
  supplier          TEXT,
  purchase_price    NUMERIC(14, 4) NOT NULL CHECK (purchase_price >= 0),
  purchase_quantity NUMERIC(18, 6) NOT NULL CHECK (purchase_quantity > 0),
  purchase_unit     TEXT NOT NULL CHECK (purchase_unit IN ('kg', 'g', 'l', 'ml', 'ud', 'docena')),
  consumption_unit  TEXT NOT NULL CHECK (consumption_unit IN ('kg', 'g', 'l', 'ml', 'ud', 'docena')),
  waste_pct         NUMERIC(7, 4) NOT NULL CHECK (waste_pct >= 0 AND waste_pct < 100),
  price_updated_at  TIMESTAMPTZ NOT NULL,
  is_demo           BOOLEAN NOT NULL DEFAULT FALSE,
  created_at        TIMESTAMPTZ NOT NULL,
  updated_at        TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS recipes (
  id                   UUID PRIMARY KEY,
  name                 TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  description          TEXT NOT NULL DEFAULT '',
  category             TEXT NOT NULL CHECK (char_length(category) BETWEEN 1 AND 60),
  servings             INTEGER NOT NULL CHECK (servings >= 1),
  vat_rate_pct         NUMERIC(5, 2) NOT NULL CHECK (vat_rate_pct IN (0, 4, 10, 21)),
  selling_price_gross  NUMERIC(14, 4) CHECK (selling_price_gross >= 0),
  target_food_cost_pct NUMERIC(7, 4) NOT NULL CHECK (target_food_cost_pct > 0 AND target_food_cost_pct <= 100),
  is_demo              BOOLEAN NOT NULL DEFAULT FALSE,
  created_at           TIMESTAMPTZ NOT NULL,
  updated_at           TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS recipe_lines (
  recipe_id     UUID NOT NULL REFERENCES recipes(id) ON DELETE CASCADE,
  position      INTEGER NOT NULL,
  ingredient_id UUID NOT NULL REFERENCES ingredients(id) ON DELETE RESTRICT,
  quantity      NUMERIC(18, 6) NOT NULL CHECK (quantity > 0),
  unit          TEXT NOT NULL CHECK (unit IN ('kg', 'g', 'l', 'ml', 'ud', 'docena')),
  PRIMARY KEY (recipe_id, position),
  UNIQUE (recipe_id, ingredient_id)
);

CREATE INDEX IF NOT EXISTS idx_recipe_lines_ingredient ON recipe_lines(ingredient_id);

-- Histórico de condiciones de compra (Fase 2). Una fila por alta o cambio de precio/cantidad/unidad.
CREATE TABLE IF NOT EXISTS ingredient_price_history (
  id                UUID PRIMARY KEY,
  ingredient_id     UUID NOT NULL REFERENCES ingredients(id) ON DELETE CASCADE,
  purchase_price    NUMERIC(14, 4) NOT NULL CHECK (purchase_price >= 0),
  purchase_quantity NUMERIC(18, 6) NOT NULL CHECK (purchase_quantity > 0),
  purchase_unit     TEXT NOT NULL CHECK (purchase_unit IN ('kg', 'g', 'l', 'ml', 'ud', 'docena')),
  waste_pct         NUMERIC(7, 4) NOT NULL CHECK (waste_pct >= 0 AND waste_pct < 100),
  consumption_unit  TEXT NOT NULL CHECK (consumption_unit IN ('kg', 'g', 'l', 'ml', 'ud', 'docena')),
  recorded_at       TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_price_history_ingredient ON ingredient_price_history(ingredient_id, recorded_at);

-- ═══════════════════════════════════════════════════════════════════════════
-- Fase 3: inventario, compras y proveedores (equivale a la migración v1 de SQLite)
-- ═══════════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS suppliers (
  id           UUID PRIMARY KEY,
  name         TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  tax_id       TEXT,           -- CIF/NIF opcional; nunca se inventa
  contact_name TEXT,
  phone        TEXT,
  email        TEXT,
  address      TEXT,
  notes        TEXT NOT NULL DEFAULT '',
  active       BOOLEAN NOT NULL DEFAULT TRUE,
  created_at   TIMESTAMPTZ NOT NULL,
  updated_at   TIMESTAMPTZ NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_suppliers_name ON suppliers (lower(name));

CREATE TABLE IF NOT EXISTS purchases (
  id              UUID PRIMARY KEY,
  supplier_id     UUID NOT NULL REFERENCES suppliers(id) ON DELETE RESTRICT,
  date            DATE NOT NULL,
  document_number TEXT,
  notes           TEXT NOT NULL DEFAULT '',
  status          TEXT NOT NULL CHECK (status IN ('pending', 'received', 'voided')),
  received_at     TIMESTAMPTZ,
  voided_at       TIMESTAMPTZ,
  void_reason     TEXT,
  idempotency_key TEXT,
  created_at      TIMESTAMPTZ NOT NULL,
  updated_at      TIMESTAMPTZ NOT NULL,
  CHECK (status <> 'received' OR received_at IS NOT NULL),
  CHECK (status <> 'voided' OR (voided_at IS NOT NULL AND void_reason IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_purchases_supplier ON purchases(supplier_id, date);
CREATE UNIQUE INDEX IF NOT EXISTS idx_purchases_key ON purchases(idempotency_key) WHERE idempotency_key IS NOT NULL;
-- La misma factura/albarán de un proveedor no puede estar dos veces activa (una anulada sí puede rehacerse).
CREATE UNIQUE INDEX IF NOT EXISTS idx_purchases_document ON purchases(supplier_id, lower(document_number))
  WHERE document_number IS NOT NULL AND status <> 'voided';

CREATE TABLE IF NOT EXISTS purchase_lines (
  purchase_id   UUID NOT NULL REFERENCES purchases(id) ON DELETE CASCADE,
  position      INTEGER NOT NULL,
  ingredient_id UUID NOT NULL REFERENCES ingredients(id) ON DELETE RESTRICT,
  quantity      NUMERIC(18, 6) NOT NULL CHECK (quantity > 0),
  unit          TEXT NOT NULL CHECK (unit IN ('kg', 'g', 'l', 'ml', 'ud', 'docena')),
  unit_price    NUMERIC(14, 4) NOT NULL CHECK (unit_price >= 0),
  discount_pct  NUMERIC(7, 4) NOT NULL CHECK (discount_pct >= 0 AND discount_pct <= 100),
  vat_pct       NUMERIC(5, 2) NOT NULL CHECK (vat_pct IN (0, 4, 10, 21)),
  PRIMARY KEY (purchase_id, position),
  UNIQUE (purchase_id, ingredient_id)
);
CREATE INDEX IF NOT EXISTS idx_purchase_lines_ingredient ON purchase_lines(ingredient_id);

-- Existencias en unidad base (g, ml, ud). Pueden ser negativas SOLO con autorización registrada en el movimiento.
ALTER TABLE ingredients ADD COLUMN IF NOT EXISTS supplier_id    UUID REFERENCES suppliers(id) ON DELETE RESTRICT;
ALTER TABLE ingredients ADD COLUMN IF NOT EXISTS stock_base     NUMERIC(24, 6) NOT NULL DEFAULT 0;
ALTER TABLE ingredients ADD COLUMN IF NOT EXISTS min_stock_base NUMERIC(24, 6) NOT NULL DEFAULT 0 CHECK (min_stock_base >= 0);
CREATE INDEX IF NOT EXISTS idx_ingredients_supplier ON ingredients(supplier_id);

-- Origen de cada registro del histórico de precios.
ALTER TABLE ingredient_price_history ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'manual';
ALTER TABLE ingredient_price_history ADD COLUMN IF NOT EXISTS purchase_id UUID REFERENCES purchases(id) ON DELETE RESTRICT;
DO $$ BEGIN
  ALTER TABLE ingredient_price_history ADD CONSTRAINT ck_price_history_source CHECK (source IN ('manual', 'purchase', 'void'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Libro de movimientos: INMUTABLE. Las correcciones se hacen con movimientos nuevos.
CREATE TABLE IF NOT EXISTS inventory_movements (
  id                  UUID PRIMARY KEY,
  ingredient_id       UUID NOT NULL REFERENCES ingredients(id) ON DELETE RESTRICT,
  type                TEXT NOT NULL CHECK (type IN ('purchase_in', 'manual_out', 'waste', 'adjustment', 'correction', 'void_reversal')),
  quantity_base       NUMERIC(24, 6) NOT NULL,       -- variación con signo, en unidad base
  quantity            NUMERIC(18, 6) NOT NULL,       -- cantidad tal y como se introdujo
  unit                TEXT NOT NULL CHECK (unit IN ('kg', 'g', 'l', 'ml', 'ud', 'docena')),
  stock_before_base   NUMERIC(24, 6) NOT NULL,
  stock_after_base    NUMERIC(24, 6) NOT NULL,
  reason              TEXT,
  purchase_id         UUID REFERENCES purchases(id) ON DELETE RESTRICT,
  idempotency_key     TEXT,
  negative_authorized BOOLEAN NOT NULL DEFAULT FALSE,
  negative_reason     TEXT,
  actor               TEXT,                          -- usuario, cuando exista autenticación (Fase 8)
  created_at          TIMESTAMPTZ NOT NULL,
  CHECK (stock_after_base >= 0 OR (negative_authorized AND negative_reason IS NOT NULL)),
  CHECK (stock_after_base = stock_before_base + quantity_base)
);
CREATE INDEX IF NOT EXISTS idx_movements_ingredient ON inventory_movements(ingredient_id, created_at);
CREATE INDEX IF NOT EXISTS idx_movements_purchase ON inventory_movements(purchase_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_movements_key ON inventory_movements(idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE OR REPLACE FUNCTION inventory_movements_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'Los movimientos de inventario no se pueden modificar ni eliminar';
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_movements_immutable ON inventory_movements;
CREATE TRIGGER trg_movements_immutable BEFORE UPDATE OR DELETE ON inventory_movements
  FOR EACH ROW EXECUTE FUNCTION inventory_movements_immutable();

-- ───── Fase 4 · Finanzas ─────
CREATE TABLE IF NOT EXISTS finance_entries (
  id             UUID PRIMARY KEY,
  kind           TEXT NOT NULL CHECK (kind IN ('income', 'expense')),
  date           DATE NOT NULL,
  category       TEXT NOT NULL,
  description    TEXT NOT NULL DEFAULT '',
  net            NUMERIC(14, 2) NOT NULL CHECK (net > 0),   -- base imponible (sin IVA)
  vat_pct        NUMERIC(5, 2) NOT NULL CHECK (vat_pct IN (0, 4, 10, 21)),
  payment_method TEXT CHECK (payment_method IS NULL OR payment_method IN ('cash', 'card', 'transfer', 'other')),
  notes          TEXT NOT NULL DEFAULT '',
  created_at     TIMESTAMPTZ NOT NULL,
  updated_at     TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_finance_date ON finance_entries(date, kind);

-- ───── Fase 7 · Configuración: cuentas, sesiones, ajustes y registro ─────
CREATE TABLE IF NOT EXISTS users (
  id            UUID PRIMARY KEY,
  email         TEXT NOT NULL,
  name          TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('owner', 'manager', 'viewer')),
  password_hash TEXT NOT NULL,            -- scrypt$N$r$p$sal$hash
  active        BOOLEAN NOT NULL DEFAULT TRUE,
  created_at    TIMESTAMPTZ NOT NULL,
  updated_at    TIMESTAMPTZ NOT NULL,
  last_login_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users (lower(email));
CREATE TABLE IF NOT EXISTS sessions (
  id           TEXT PRIMARY KEY,          -- SHA-256 del token de la cookie
  user_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at   TIMESTAMPTZ NOT NULL,
  expires_at   TIMESTAMPTZ NOT NULL,
  last_seen_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE TABLE IF NOT EXISTS settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);
CREATE TABLE IF NOT EXISTS audit_log (
  id        BIGSERIAL PRIMARY KEY,
  at        TIMESTAMPTZ NOT NULL,
  user_id   UUID,
  user_name TEXT NOT NULL,
  action    TEXT NOT NULL,
  entity    TEXT,
  entity_id TEXT,
  detail    TEXT NOT NULL DEFAULT ''
);
CREATE OR REPLACE FUNCTION audit_log_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'El registro de actividad no se puede modificar ni eliminar';
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_audit_immutable ON audit_log;
CREATE TRIGGER trg_audit_immutable BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_immutable();
