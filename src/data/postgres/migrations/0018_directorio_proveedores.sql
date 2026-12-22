-- Brandium · migración 0018 · Directorio de proveedores (Descubrir).
--
--  · Primer dato GLOBAL de Brandium: supplier_directory_entries y sus
--    tablas de categorías/provincias no llevan tenant_id (una ficha es la
--    misma para todas las empresas). Se trata distinto sin debilitar el
--    aislamiento: RLS activada y FORZADA con política de SOLO LECTURA de
--    fichas verified para la app, sin políticas ni GRANT de
--    INSERT/UPDATE/DELETE para brandium_app (ojo: los privilegios por
--    defecto de 0002 conceden todo en tablas nuevas, por eso el REVOKE
--    explícito). La única escritura global es el rol separado
--    brandium_directory_admin (CLI interno, docs/SUPPLIER_DIRECTORY.md).
--  · consent_at es obligatorio para status='verified' (CHECK): sin
--    permiso registrado del proveedor no se publica ninguna ficha.
--  · is_example solo existe en la demo en memoria: aquí CHECK false, en
--    producción no hay fichas inventadas. Sin datos reales en esta
--    migración: el directorio nace vacío.
--  · suppliers.directory_entry_id + índice único parcial por empresa:
--    una empresa no puede añadir dos veces la misma ficha; ON DELETE
--    SET NULL conserva la copia del local si la ficha se borrara.
--  · locations.province_code: provincia del local (código INE 01-52),
--    provincia por defecto de Descubrir. Nullable: no se adivina.
--  · supplier_directory_suggestions: propuestas por empresa, con
--    tenant_id + RLS + FORCE como el resto; la administración interna
--    (brandium_directory_admin) puede revisarlas entre empresas.

CREATE TABLE supplier_directory_entries (
  id              UUID PRIMARY KEY,
  seq             BIGINT GENERATED ALWAYS AS IDENTITY,
  slug            TEXT NOT NULL UNIQUE CHECK (char_length(slug) BETWEEN 1 AND 80),
  name            TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 160),
  description     TEXT NOT NULL DEFAULT '' CHECK (char_length(description) <= 1000),
  contact_name    TEXT CHECK (contact_name IS NULL OR char_length(contact_name) BETWEEN 1 AND 160),
  phone           TEXT CHECK (phone IS NULL OR char_length(phone) BETWEEN 1 AND 40),
  email           TEXT CHECK (email IS NULL OR char_length(email) BETWEEN 3 AND 160),
  website         TEXT CHECK (website IS NULL OR char_length(website) BETWEEN 1 AND 240),
  -- CIF/NIF de verificación interna: nunca sale por la API ni se copia.
  tax_id          TEXT CHECK (tax_id IS NULL OR char_length(tax_id) BETWEEN 1 AND 40),
  min_order_amount NUMERIC CHECK (min_order_amount IS NULL OR min_order_amount >= 0),
  min_order_note  TEXT CHECK (min_order_note IS NULL OR char_length(min_order_note) BETWEEN 1 AND 160),
  delivery_days   JSONB NOT NULL DEFAULT '[]'::jsonb,
  delivery_window TEXT CHECK (delivery_window IS NULL OR char_length(delivery_window) BETWEEN 1 AND 160),
  status          TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending','verified','suspended','retired')),
  consent_at      TIMESTAMPTZ,
  consent_note    TEXT CHECK (consent_note IS NULL OR char_length(consent_note) BETWEEN 1 AND 500),
  verified_at     TIMESTAMPTZ,
  verified_by     UUID REFERENCES users(id) ON DELETE SET NULL,
  featured_from   DATE,
  featured_until  DATE,
  is_example      BOOLEAN NOT NULL DEFAULT FALSE CHECK (is_example = FALSE),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Sin permiso registrado no se publica: verified exige consentimiento.
  CHECK (status <> 'verified' OR (consent_at IS NOT NULL AND consent_note IS NOT NULL)),
  CHECK ((featured_from IS NULL) = (featured_until IS NULL)),
  CHECK (featured_from IS NULL OR featured_until >= featured_from)
);
CREATE INDEX idx_supplier_directory_status_name
  ON supplier_directory_entries (status, lower(name));

CREATE TABLE supplier_directory_categories (
  entry_id UUID NOT NULL REFERENCES supplier_directory_entries(id) ON DELETE CASCADE,
  category TEXT NOT NULL CHECK (category IN
    ('carne','pescado','fruta_verdura','bebidas','congelados','limpieza')),
  PRIMARY KEY (entry_id, category)
);
CREATE INDEX idx_supplier_directory_categories_category
  ON supplier_directory_categories (category, entry_id);

CREATE TABLE supplier_directory_provinces (
  entry_id      UUID NOT NULL REFERENCES supplier_directory_entries(id) ON DELETE CASCADE,
  province_code TEXT NOT NULL CHECK (province_code IN
    ('01','02','03','04','05','06','07','08','09','10','11','12','13','14','15','16','17','18','19','20','21','22','23','24','25','26','27','28','29','30','31','32','33','34','35','36','37','38','39','40','41','42','43','44','45','46','47','48','49','50','51','52')),
  PRIMARY KEY (entry_id, province_code)
);
CREATE INDEX idx_supplier_directory_provinces_province
  ON supplier_directory_provinces (province_code, entry_id);

CREATE TABLE supplier_directory_suggestions (
  id            UUID PRIMARY KEY,
  seq           BIGINT GENERATED ALWAYS AS IDENTITY,
  tenant_id     UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name          TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 160),
  category      TEXT NOT NULL CHECK (category IN
    ('carne','pescado','fruta_verdura','bebidas','congelados','limpieza')),
  province_code TEXT NOT NULL CHECK (province_code IN
    ('01','02','03','04','05','06','07','08','09','10','11','12','13','14','15','16','17','18','19','20','21','22','23','24','25','26','27','28','29','30','31','32','33','34','35','36','37','38','39','40','41','42','43','44','45','46','47','48','49','50','51','52')),
  contact       TEXT CHECK (contact IS NULL OR char_length(contact) BETWEEN 1 AND 200),
  notes         TEXT NOT NULL DEFAULT '' CHECK (char_length(notes) <= 500),
  status        TEXT NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending','reviewing','accepted','rejected')),
  created_by    UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_supplier_directory_suggestions_tenant
  ON supplier_directory_suggestions (tenant_id, created_at DESC, seq DESC);

ALTER TABLE suppliers
  ADD COLUMN directory_entry_id UUID
    REFERENCES supplier_directory_entries(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX idx_suppliers_tenant_directory_entry
  ON suppliers (tenant_id, directory_entry_id)
  WHERE directory_entry_id IS NOT NULL;

ALTER TABLE locations
  ADD COLUMN province_code TEXT CHECK (province_code IS NULL OR province_code IN
    ('01','02','03','04','05','06','07','08','09','10','11','12','13','14','15','16','17','18','19','20','21','22','23','24','25','26','27','28','29','30','31','32','33','34','35','36','37','38','39','40','41','42','43','44','45','46','47','48','49','50','51','52'));

-- Rol de administración interna del directorio: sin login propio; el CLI
-- interno se conecta con un login que herede de él (nunca el de la app).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'brandium_directory_admin') THEN
    CREATE ROLE brandium_directory_admin NOLOGIN NOBYPASSRLS;
  END IF;
END $$;

-- Directorio global: RLS + FORCE, solo lectura de verified para la app.
ALTER TABLE supplier_directory_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE supplier_directory_entries FORCE ROW LEVEL SECURITY;
CREATE POLICY supplier_directory_entries_public_select
  ON supplier_directory_entries FOR SELECT
  USING (status = 'verified');
CREATE POLICY supplier_directory_entries_admin_all
  ON supplier_directory_entries FOR ALL TO brandium_directory_admin
  USING (TRUE) WITH CHECK (TRUE);

ALTER TABLE supplier_directory_categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE supplier_directory_categories FORCE ROW LEVEL SECURITY;
CREATE POLICY supplier_directory_categories_public_select
  ON supplier_directory_categories FOR SELECT
  USING (EXISTS (SELECT 1 FROM supplier_directory_entries e
                  WHERE e.id = entry_id AND e.status = 'verified'));
CREATE POLICY supplier_directory_categories_admin_all
  ON supplier_directory_categories FOR ALL TO brandium_directory_admin
  USING (TRUE) WITH CHECK (TRUE);

ALTER TABLE supplier_directory_provinces ENABLE ROW LEVEL SECURITY;
ALTER TABLE supplier_directory_provinces FORCE ROW LEVEL SECURITY;
CREATE POLICY supplier_directory_provinces_public_select
  ON supplier_directory_provinces FOR SELECT
  USING (EXISTS (SELECT 1 FROM supplier_directory_entries e
                  WHERE e.id = entry_id AND e.status = 'verified'));
CREATE POLICY supplier_directory_provinces_admin_all
  ON supplier_directory_provinces FOR ALL TO brandium_directory_admin
  USING (TRUE) WITH CHECK (TRUE);

-- Propuestas: aislamiento por empresa como el resto de tablas de tenant;
-- la administración interna las revisa entre empresas con su rol.
ALTER TABLE supplier_directory_suggestions ENABLE ROW LEVEL SECURITY;
ALTER TABLE supplier_directory_suggestions FORCE ROW LEVEL SECURITY;
CREATE POLICY supplier_directory_suggestions_tenant_select
  ON supplier_directory_suggestions FOR SELECT
  USING (tenant_id = brandium_current_tenant());
CREATE POLICY supplier_directory_suggestions_tenant_insert
  ON supplier_directory_suggestions FOR INSERT
  WITH CHECK (tenant_id = brandium_current_tenant());
CREATE POLICY supplier_directory_suggestions_tenant_update
  ON supplier_directory_suggestions FOR UPDATE
  USING (tenant_id = brandium_current_tenant())
  WITH CHECK (tenant_id = brandium_current_tenant());
CREATE POLICY supplier_directory_suggestions_tenant_delete
  ON supplier_directory_suggestions FOR DELETE
  USING (tenant_id = brandium_current_tenant());
CREATE POLICY supplier_directory_suggestions_admin_all
  ON supplier_directory_suggestions FOR ALL TO brandium_directory_admin
  USING (TRUE) WITH CHECK (TRUE);

-- Privilegios: los por defecto de 0002 conceden todo a brandium_app en
-- tablas nuevas; en el directorio global se revoca la escritura y queda
-- solo SELECT (y la RLS limita a verified). Secuencias identity incluidas.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
  ON supplier_directory_entries, supplier_directory_categories,
     supplier_directory_provinces
  FROM brandium_app;
GRANT SELECT ON supplier_directory_entries, supplier_directory_categories,
  supplier_directory_provinces TO brandium_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON supplier_directory_suggestions TO brandium_app;

GRANT SELECT, INSERT, UPDATE, DELETE
  ON supplier_directory_entries, supplier_directory_categories,
     supplier_directory_provinces, supplier_directory_suggestions
  TO brandium_directory_admin;
DO $$
DECLARE seq_name TEXT;
BEGIN
  FOREACH seq_name IN ARRAY ARRAY[
    pg_get_serial_sequence('supplier_directory_entries', 'seq'),
    pg_get_serial_sequence('supplier_directory_suggestions', 'seq')
  ] LOOP
    IF seq_name IS NOT NULL THEN
      EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE %s TO brandium_directory_admin', seq_name);
    END IF;
  END LOOP;
END $$;
