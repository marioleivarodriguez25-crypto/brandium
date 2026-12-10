-- Brandium · migración 0001 · esquema inicial PostgreSQL (equivale al esquema SQLite v3).
--
-- Decisiones de tipos (ver docs/POSTGRES.md):
--  · Importes, cantidades y porcentajes: NUMERIC SIN precisión ni escala fijas. El motor trabaja con hasta
--    12 decimales y el texto que entra es el que sale; NUMERIC(14,4) redondearía en silencio (comprobado).
--  · Identificadores: UUID (la aplicación los genera con randomUUID).
--  · Fechas de calendario (compras, finanzas): DATE. Instantes: TIMESTAMPTZ (se leen en UTC con milisegundos).
--  · `seq` (identidad) sustituye al rowid de SQLite para desempatar el orden de inserción.
--  · Sin tenant_id ni RLS: corresponde a S2. Todas las claves y restricciones se pueden ampliar con tenant_id.

CREATE TABLE suppliers (
  id           UUID PRIMARY KEY,
  name         TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  tax_id       TEXT,
  contact_name TEXT,
  phone        TEXT,
  email        TEXT,
  address      TEXT,
  notes        TEXT NOT NULL DEFAULT '',
  active       BOOLEAN NOT NULL DEFAULT TRUE,
  created_at   TIMESTAMPTZ NOT NULL,
  updated_at   TIMESTAMPTZ NOT NULL
);
CREATE UNIQUE INDEX idx_suppliers_name ON suppliers (lower(name));

CREATE TABLE ingredients (
  id                UUID PRIMARY KEY,
  name              TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  category          TEXT NOT NULL CHECK (char_length(category) BETWEEN 1 AND 60),
  supplier          TEXT,
  supplier_id       UUID REFERENCES suppliers(id) ON DELETE RESTRICT,
  purchase_price    NUMERIC NOT NULL CHECK (purchase_price >= 0),
  purchase_quantity NUMERIC NOT NULL CHECK (purchase_quantity > 0),
  purchase_unit     TEXT NOT NULL CHECK (purchase_unit IN ('kg','g','l','ml','ud','docena')),
  consumption_unit  TEXT NOT NULL CHECK (consumption_unit IN ('kg','g','l','ml','ud','docena')),
  waste_pct         NUMERIC NOT NULL CHECK (waste_pct >= 0 AND waste_pct < 100),
  price_updated_at  TIMESTAMPTZ NOT NULL,
  stock_base        NUMERIC NOT NULL DEFAULT 0,
  min_stock_base    NUMERIC NOT NULL DEFAULT 0 CHECK (min_stock_base >= 0),
  is_demo           BOOLEAN NOT NULL DEFAULT FALSE,
  created_at        TIMESTAMPTZ NOT NULL,
  updated_at        TIMESTAMPTZ NOT NULL
);
CREATE INDEX idx_ingredients_supplier ON ingredients(supplier_id);
CREATE INDEX idx_ingredients_name ON ingredients (lower(name));

CREATE TABLE recipes (
  id                   UUID PRIMARY KEY,
  name                 TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  description          TEXT NOT NULL DEFAULT '',
  category             TEXT NOT NULL CHECK (char_length(category) BETWEEN 1 AND 60),
  servings             INTEGER NOT NULL CHECK (servings >= 1),
  vat_rate_pct         NUMERIC NOT NULL CHECK (vat_rate_pct IN (0, 4, 10, 21)),
  selling_price_gross  NUMERIC CHECK (selling_price_gross >= 0),
  target_food_cost_pct NUMERIC NOT NULL CHECK (target_food_cost_pct > 0 AND target_food_cost_pct <= 100),
  is_demo              BOOLEAN NOT NULL DEFAULT FALSE,
  created_at           TIMESTAMPTZ NOT NULL,
  updated_at           TIMESTAMPTZ NOT NULL
);
CREATE INDEX idx_recipes_name ON recipes (lower(name));

CREATE TABLE recipe_lines (
  recipe_id     UUID NOT NULL REFERENCES recipes(id) ON DELETE CASCADE,
  position      INTEGER NOT NULL CHECK (position >= 0),
  ingredient_id UUID NOT NULL REFERENCES ingredients(id) ON DELETE RESTRICT,
  quantity      NUMERIC NOT NULL CHECK (quantity > 0),
  unit          TEXT NOT NULL CHECK (unit IN ('kg','g','l','ml','ud','docena')),
  PRIMARY KEY (recipe_id, position),
  UNIQUE (recipe_id, ingredient_id)
);
CREATE INDEX idx_recipe_lines_ingredient ON recipe_lines(ingredient_id);

CREATE TABLE purchases (
  id              UUID PRIMARY KEY,
  seq             BIGINT GENERATED ALWAYS AS IDENTITY,
  supplier_id     UUID NOT NULL REFERENCES suppliers(id) ON DELETE RESTRICT,
  date            DATE NOT NULL,
  document_number TEXT,
  notes           TEXT NOT NULL DEFAULT '',
  status          TEXT NOT NULL CHECK (status IN ('pending','received','voided')),
  received_at     TIMESTAMPTZ,
  voided_at       TIMESTAMPTZ,
  void_reason     TEXT,
  idempotency_key TEXT,
  created_at      TIMESTAMPTZ NOT NULL,
  updated_at      TIMESTAMPTZ NOT NULL
);
CREATE INDEX idx_purchases_supplier ON purchases(supplier_id, date);
CREATE INDEX idx_purchases_date ON purchases(date DESC, created_at DESC, seq DESC);
CREATE UNIQUE INDEX idx_purchases_key ON purchases(idempotency_key) WHERE idempotency_key IS NOT NULL;
-- La misma factura/albarán de un proveedor no puede estar dos veces activa (una anulada sí puede rehacerse).
CREATE UNIQUE INDEX idx_purchases_document ON purchases(supplier_id, lower(document_number))
  WHERE document_number IS NOT NULL AND status <> 'voided';

CREATE TABLE purchase_lines (
  purchase_id   UUID NOT NULL REFERENCES purchases(id) ON DELETE CASCADE,
  position      INTEGER NOT NULL CHECK (position >= 0),
  ingredient_id UUID NOT NULL REFERENCES ingredients(id) ON DELETE RESTRICT,
  quantity      NUMERIC NOT NULL CHECK (quantity > 0),
  unit          TEXT NOT NULL CHECK (unit IN ('kg','g','l','ml','ud','docena')),
  unit_price    NUMERIC NOT NULL CHECK (unit_price >= 0),
  discount_pct  NUMERIC NOT NULL CHECK (discount_pct >= 0 AND discount_pct <= 100),
  vat_pct       NUMERIC NOT NULL CHECK (vat_pct IN (0, 4, 10, 21)),
  PRIMARY KEY (purchase_id, position),
  UNIQUE (purchase_id, ingredient_id)
);
CREATE INDEX idx_purchase_lines_ingredient ON purchase_lines(ingredient_id);

CREATE TABLE ingredient_price_history (
  id                UUID PRIMARY KEY,
  seq               BIGINT GENERATED ALWAYS AS IDENTITY,
  ingredient_id     UUID NOT NULL REFERENCES ingredients(id) ON DELETE CASCADE,
  purchase_price    NUMERIC NOT NULL CHECK (purchase_price >= 0),
  purchase_quantity NUMERIC NOT NULL CHECK (purchase_quantity > 0),
  purchase_unit     TEXT NOT NULL CHECK (purchase_unit IN ('kg','g','l','ml','ud','docena')),
  waste_pct         NUMERIC NOT NULL CHECK (waste_pct >= 0 AND waste_pct < 100),
  consumption_unit  TEXT NOT NULL CHECK (consumption_unit IN ('kg','g','l','ml','ud','docena')),
  recorded_at       TIMESTAMPTZ NOT NULL,
  source            TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','purchase','void')),
  purchase_id       UUID REFERENCES purchases(id) ON DELETE RESTRICT
);
CREATE INDEX idx_price_history_ingredient ON ingredient_price_history(ingredient_id, recorded_at, seq);

-- Libro de movimientos: INMUTABLE (las correcciones se hacen con movimientos nuevos).
CREATE TABLE inventory_movements (
  id                  UUID PRIMARY KEY,
  seq                 BIGINT GENERATED ALWAYS AS IDENTITY,
  ingredient_id       UUID NOT NULL REFERENCES ingredients(id) ON DELETE RESTRICT,
  type                TEXT NOT NULL CHECK (type IN ('purchase_in','manual_out','waste','adjustment','correction','void_reversal')),
  quantity_base       NUMERIC NOT NULL,
  quantity            NUMERIC NOT NULL,
  unit                TEXT NOT NULL CHECK (unit IN ('kg','g','l','ml','ud','docena')),
  stock_before_base   NUMERIC NOT NULL,
  stock_after_base    NUMERIC NOT NULL,
  reason              TEXT,
  purchase_id         UUID REFERENCES purchases(id) ON DELETE RESTRICT,
  idempotency_key     TEXT,
  negative_authorized BOOLEAN NOT NULL DEFAULT FALSE,
  negative_reason     TEXT,
  actor               TEXT,
  created_at          TIMESTAMPTZ NOT NULL
);
CREATE INDEX idx_movements_ingredient ON inventory_movements(ingredient_id, created_at);
CREATE INDEX idx_movements_purchase ON inventory_movements(purchase_id);
CREATE UNIQUE INDEX idx_movements_key ON inventory_movements(idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE FUNCTION brandium_forbid_change() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '%', TG_ARGV[0] USING ERRCODE = 'P0001';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_movements_no_update BEFORE UPDATE ON inventory_movements
  FOR EACH ROW EXECUTE FUNCTION brandium_forbid_change('Los movimientos de inventario no se pueden modificar');
CREATE TRIGGER trg_movements_no_delete BEFORE DELETE ON inventory_movements
  FOR EACH ROW EXECUTE FUNCTION brandium_forbid_change('Los movimientos de inventario no se pueden eliminar');

CREATE TABLE finance_entries (
  id             UUID PRIMARY KEY,
  seq            BIGINT GENERATED ALWAYS AS IDENTITY,
  kind           TEXT NOT NULL CHECK (kind IN ('income','expense')),
  date           DATE NOT NULL,
  category       TEXT NOT NULL,
  description    TEXT NOT NULL DEFAULT '',
  net            NUMERIC NOT NULL CHECK (net > 0),
  vat_pct        NUMERIC NOT NULL CHECK (vat_pct IN (0, 4, 10, 21)),
  payment_method TEXT CHECK (payment_method IS NULL OR payment_method IN ('cash','card','transfer','other')),
  notes          TEXT NOT NULL DEFAULT '',
  created_at     TIMESTAMPTZ NOT NULL,
  updated_at     TIMESTAMPTZ NOT NULL
);
CREATE INDEX idx_finance_date ON finance_entries(date DESC, kind);

CREATE TABLE users (
  id            UUID PRIMARY KEY,
  email         TEXT NOT NULL,
  name          TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('owner','manager','viewer')),
  password_hash TEXT NOT NULL,
  active        BOOLEAN NOT NULL DEFAULT TRUE,
  created_at    TIMESTAMPTZ NOT NULL,
  updated_at    TIMESTAMPTZ NOT NULL,
  last_login_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX idx_users_email ON users (lower(email));

-- El id de sesión es el SHA-256 (hex) del token, no un UUID.
CREATE TABLE sessions (
  id           TEXT PRIMARY KEY,
  user_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at   TIMESTAMPTZ NOT NULL,
  expires_at   TIMESTAMPTZ NOT NULL,
  last_seen_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX idx_sessions_user ON sessions(user_id);
CREATE INDEX idx_sessions_expires ON sessions(expires_at);

CREATE TABLE settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE audit_log (
  id        BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at        TIMESTAMPTZ NOT NULL,
  user_id   TEXT,
  user_name TEXT NOT NULL,
  action    TEXT NOT NULL,
  entity    TEXT,
  entity_id TEXT,
  detail    TEXT NOT NULL DEFAULT ''
);
CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION brandium_forbid_change('El registro de actividad no se puede modificar');
CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION brandium_forbid_change('El registro de actividad no se puede eliminar');
