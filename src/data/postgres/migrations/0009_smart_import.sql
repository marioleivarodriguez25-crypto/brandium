-- Brandium · migración 0009 · Importación Inteligente.
--
--  · import_jobs / import_job_items: trazabilidad de cada importación
--    confirmada o fallida y referencias antes/después para revertirla.
--  · product_catalog: productos vendibles de carta/TPV (nombre normalizado
--    único por empresa), vinculados opcionalmente a una receta.
--  · import_column_mappings: correspondencias columna del usuario → campo
--    Brandium recordadas por empresa y tipo de importación.
--  · invoice_drafts: borradores de factura por foto. La imagen no se guarda;
--    solo metadatos/huella y la extracción estructurada si un proveedor OCR
--    real está configurado. Sin proveedor: estado ocr_not_configured.
--  · Aislamiento: tenant_id NOT NULL con FK, índices y RLS activada y FORZADA
--    con el patrón de 0002/0004/0005/0006/0007/0008.

CREATE TABLE import_jobs (
  id              UUID PRIMARY KEY,
  seq             BIGINT GENERATED ALWAYS AS IDENTITY,
  tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  kind            TEXT NOT NULL CHECK (kind IN ('ingredients','recipes','products','suppliers','purchase-prices','initial-stock','sales')),
  status          TEXT NOT NULL CHECK (status IN ('completed','failed','reverted')),
  filename        TEXT NOT NULL DEFAULT '' CHECK (char_length(filename) <= 240),
  format          TEXT NOT NULL CHECK (format IN ('csv','xlsx','manual')),
  file_sha256     TEXT CHECK (file_sha256 IS NULL OR file_sha256 ~ '^[0-9a-f]{64}$'),
  total_rows      INTEGER NOT NULL DEFAULT 0 CHECK (total_rows >= 0),
  imported_rows   INTEGER NOT NULL DEFAULT 0 CHECK (imported_rows >= 0),
  skipped_rows    INTEGER NOT NULL DEFAULT 0 CHECK (skipped_rows >= 0),
  error_rows      INTEGER NOT NULL DEFAULT 0 CHECK (error_rows >= 0),
  duplicate_rows  INTEGER NOT NULL DEFAULT 0 CHECK (duplicate_rows >= 0),
  warning_count   INTEGER NOT NULL DEFAULT 0 CHECK (warning_count >= 0),
  summary_json    JSONB NOT NULL DEFAULT '{}'::jsonb,
  error_message   TEXT CHECK (error_message IS NULL OR char_length(error_message) <= 1000),
  created_by      UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at    TIMESTAMPTZ,
  reverted_at     TIMESTAMPTZ,
  reverted_by     UUID REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX idx_import_jobs_tenant_created ON import_jobs (tenant_id, created_at DESC, seq DESC);
CREATE INDEX idx_import_jobs_tenant_kind ON import_jobs (tenant_id, kind, created_at DESC);

CREATE TABLE import_job_items (
  id          UUID PRIMARY KEY,
  seq         BIGINT GENERATED ALWAYS AS IDENTITY,
  tenant_id   UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  job_id      UUID NOT NULL REFERENCES import_jobs(id) ON DELETE CASCADE,
  row_number  INTEGER CHECK (row_number IS NULL OR row_number >= 1),
  entity_type TEXT NOT NULL CHECK (char_length(entity_type) BETWEEN 1 AND 60),
  entity_id   TEXT NOT NULL CHECK (char_length(entity_id) BETWEEN 1 AND 160),
  action      TEXT NOT NULL CHECK (action IN ('create','update','stock','price','sale','mapping')),
  before_json JSONB,
  after_json  JSONB,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_import_job_items_job ON import_job_items (tenant_id, job_id, seq);
CREATE INDEX idx_import_job_items_entity ON import_job_items (tenant_id, entity_type, entity_id);

CREATE TABLE product_catalog (
  id                  UUID PRIMARY KEY,
  tenant_id           UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name                TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 160),
  normalized_name     TEXT NOT NULL CHECK (char_length(normalized_name) BETWEEN 1 AND 160),
  category            TEXT NOT NULL DEFAULT '' CHECK (char_length(category) <= 60),
  selling_price_gross NUMERIC CHECK (selling_price_gross IS NULL OR selling_price_gross >= 0),
  vat_rate_pct        NUMERIC CHECK (vat_rate_pct IS NULL OR (vat_rate_pct >= 0 AND vat_rate_pct <= 100)),
  recipe_id           UUID REFERENCES recipes(id) ON DELETE SET NULL,
  active              BOOLEAN NOT NULL DEFAULT TRUE,
  notes               TEXT NOT NULL DEFAULT '' CHECK (char_length(notes) <= 1000),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, normalized_name)
);
CREATE INDEX idx_product_catalog_tenant_name ON product_catalog (tenant_id, lower(name));
CREATE INDEX idx_product_catalog_recipe ON product_catalog (tenant_id, recipe_id);

CREATE TABLE import_column_mappings (
  id                UUID PRIMARY KEY,
  tenant_id         UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  kind              TEXT NOT NULL CHECK (kind IN ('ingredients','recipes','products','suppliers','purchase-prices','initial-stock','sales')),
  header            TEXT NOT NULL CHECK (char_length(header) BETWEEN 1 AND 240),
  normalized_header TEXT NOT NULL CHECK (char_length(normalized_header) BETWEEN 1 AND 240),
  field_key         TEXT NOT NULL CHECK (char_length(field_key) BETWEEN 1 AND 80),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, kind, normalized_header)
);
CREATE INDEX idx_import_column_mappings_kind ON import_column_mappings (tenant_id, kind);

CREATE TABLE invoice_drafts (
  id              UUID PRIMARY KEY,
  seq             BIGINT GENERATED ALWAYS AS IDENTITY,
  tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  status          TEXT NOT NULL CHECK (status IN ('ocr_not_configured','extracted','reviewed','confirmed','failed')),
  ocr_provider    TEXT CHECK (ocr_provider IS NULL OR char_length(ocr_provider) <= 120),
  filename        TEXT NOT NULL DEFAULT '' CHECK (char_length(filename) <= 240),
  mime_type       TEXT NOT NULL CHECK (mime_type IN ('image/jpeg','image/png','image/webp','application/pdf')),
  size_bytes      INTEGER NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 10485760),
  file_sha256     TEXT NOT NULL CHECK (file_sha256 ~ '^[0-9a-f]{64}$'),
  extraction_json JSONB,
  reviewed_json   JSONB,
  error_message   TEXT CHECK (error_message IS NULL OR char_length(error_message) <= 1000),
  created_by      UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  confirmed_at    TIMESTAMPTZ
);
CREATE INDEX idx_invoice_drafts_tenant_created ON invoice_drafts (tenant_id, created_at DESC, seq DESC);
CREATE INDEX idx_invoice_drafts_tenant_status ON invoice_drafts (tenant_id, status, created_at DESC);

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['import_jobs','import_job_items','product_catalog','import_column_mappings','invoice_drafts'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR SELECT USING (tenant_id = brandium_current_tenant())', t || '_tenant_select', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR INSERT WITH CHECK (tenant_id = brandium_current_tenant())', t || '_tenant_insert', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR UPDATE USING (tenant_id = brandium_current_tenant()) WITH CHECK (tenant_id = brandium_current_tenant())', t || '_tenant_update', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR DELETE USING (tenant_id = brandium_current_tenant())', t || '_tenant_delete', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO brandium_app', t);
  END LOOP;
END $$;
