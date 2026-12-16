-- Brandium · migración 0008 · Brandium Sales: ventas, devoluciones e importación CSV/Excel.
--
--  · sales_records: cada venta/devolución de la empresa, manual o importada del TPV
--    (CSV/XLSX). recipe_id NULL = pendiente de vinculación (cuenta en facturación,
--    no en coste/margen). cost_per_serving_snapshot congela el coste por ración
--    vigente al registrar/importar/vincular: cambios posteriores de ingredientes
--    o de la receta NO alteran registros pasados (coste histórico). Borrado suave
--    con deleted_at; el id_externo es único por empresa solo entre activos, para
--    poder reimportar tras borrar un registro erróneo.
--  · sales_product_mappings: nombre del TPV (normalizado, único por empresa) → receta.
--  · sales_history: trazabilidad create/update/delete/import/link con antes/después.
--  · Aislamiento: tenant_id NOT NULL con FK, índices y RLS activada y FORZADA con
--    el patrón de 0002/0004/0005/0006/0007. Sin contexto de empresa no se ve ni
--    se inserta nada. Importes/cantidades NUMERIC exactos, nunca float.

CREATE TABLE sales_records (
  id                        UUID PRIMARY KEY,
  seq                       BIGINT GENERATED ALWAYS AS IDENTITY,
  tenant_id                 UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  date                      DATE NOT NULL,
  recipe_id                 UUID REFERENCES recipes(id) ON DELETE SET NULL,
  product_name              TEXT NOT NULL CHECK (char_length(product_name) BETWEEN 1 AND 160),
  external_id               TEXT CHECK (external_id IS NULL OR char_length(external_id) BETWEEN 1 AND 120),
  source                    TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','csv','xlsx')),
  kind                      TEXT NOT NULL DEFAULT 'sale' CHECK (kind IN ('sale','return')),
  quantity                  NUMERIC NOT NULL CHECK (quantity > 0),
  unit_price_gross          NUMERIC NOT NULL CHECK (unit_price_gross >= 0),
  vat_rate_pct              NUMERIC NOT NULL CHECK (vat_rate_pct >= 0 AND vat_rate_pct <= 100),
  discount_pct              NUMERIC NOT NULL DEFAULT 0 CHECK (discount_pct >= 0 AND discount_pct <= 100),
  cost_per_serving_snapshot NUMERIC CHECK (cost_per_serving_snapshot IS NULL OR cost_per_serving_snapshot >= 0),
  notes                     TEXT NOT NULL DEFAULT '' CHECK (char_length(notes) <= 1000),
  created_by                UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at                TIMESTAMPTZ
);
CREATE INDEX idx_sales_records_tenant_date ON sales_records (tenant_id, date DESC, created_at DESC);
CREATE INDEX idx_sales_records_tenant_recipe ON sales_records (tenant_id, recipe_id, date DESC);
CREATE INDEX idx_sales_records_pending ON sales_records (tenant_id, date DESC) WHERE recipe_id IS NULL AND deleted_at IS NULL;
CREATE UNIQUE INDEX idx_sales_records_external ON sales_records (tenant_id, external_id)
  WHERE external_id IS NOT NULL AND deleted_at IS NULL;

CREATE TABLE sales_product_mappings (
  id              UUID PRIMARY KEY,
  tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  external_name   TEXT NOT NULL CHECK (char_length(external_name) BETWEEN 1 AND 160),
  normalized_name TEXT NOT NULL CHECK (char_length(normalized_name) BETWEEN 1 AND 160),
  recipe_id       UUID NOT NULL REFERENCES recipes(id) ON DELETE CASCADE,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, normalized_name)
);
CREATE INDEX idx_sales_mappings_recipe ON sales_product_mappings (tenant_id, recipe_id);

CREATE TABLE sales_history (
  id          UUID PRIMARY KEY,
  seq         BIGINT GENERATED ALWAYS AS IDENTITY,
  tenant_id   UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  sale_id     UUID NOT NULL REFERENCES sales_records(id) ON DELETE CASCADE,
  action      TEXT NOT NULL CHECK (action IN ('create','update','delete','import','link')),
  before_json JSONB,
  after_json  JSONB,
  user_id     UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_sales_history_sale ON sales_history (tenant_id, sale_id, created_at, seq);
CREATE INDEX idx_sales_history_tenant ON sales_history (tenant_id, created_at DESC);

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['sales_records','sales_product_mappings','sales_history'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR SELECT USING (tenant_id = brandium_current_tenant())', t || '_tenant_select', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR INSERT WITH CHECK (tenant_id = brandium_current_tenant())', t || '_tenant_insert', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR UPDATE USING (tenant_id = brandium_current_tenant()) WITH CHECK (tenant_id = brandium_current_tenant())', t || '_tenant_update', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR DELETE USING (tenant_id = brandium_current_tenant())', t || '_tenant_delete', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO brandium_app', t);
  END LOOP;
END $$;
