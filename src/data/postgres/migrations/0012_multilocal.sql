-- Brandium · migración 0012 · Multilocal (varios locales por empresa).
--
--  · locations: locales de cada empresa. Exactamente un principal activo
--    por empresa (índice parcial único + CHECK: el principal está activo).
--  · Cada empresa existente recibe su local principal (nombre de la
--    empresa) y todo el histórico operativo se asigna a él:
--    sales_records, purchases, inventory_movements, finance_entries y
--    deposits ganan location_id NOT NULL con FK compuesta
--    (tenant_id, location_id) -> locations(tenant_id, id): un registro
--    nunca puede apuntar al local de otra empresa.
--  · Ingredientes, recetas y proveedores siguen compartidos (sin local).
--  · Aislamiento: RLS activada y FORZADA en locations con el patrón de
--    0002/0008/0011. Para el backfill se levanta FORCE solo dentro de esta
--    transacción (el propietario que migra está sujeto a FORCE y sin
--    contexto de empresa no vería ninguna fila); se restaura al terminar.

CREATE TABLE locations (
  id         UUID PRIMARY KEY,
  seq        BIGINT GENERATED ALWAYS AS IDENTITY,
  tenant_id  UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name       TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  address    TEXT CHECK (address IS NULL OR char_length(address) BETWEEN 1 AND 240),
  is_primary BOOLEAN NOT NULL DEFAULT FALSE,
  active     BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (NOT is_primary OR active),
  CONSTRAINT uq_locations_tenant_id UNIQUE (tenant_id, id)
);
CREATE UNIQUE INDEX idx_locations_one_primary ON locations (tenant_id) WHERE is_primary;
CREATE INDEX idx_locations_tenant_active ON locations (tenant_id, active, is_primary);

-- Backfill: sin FORCE temporal el propietario no vería filas de ninguna
-- empresa (sin app.tenant_id). Solo dentro de esta transacción.
ALTER TABLE tenants             NO FORCE ROW LEVEL SECURITY;
ALTER TABLE sales_records       NO FORCE ROW LEVEL SECURITY;
ALTER TABLE purchases           NO FORCE ROW LEVEL SECURITY;
ALTER TABLE inventory_movements NO FORCE ROW LEVEL SECURITY;
ALTER TABLE finance_entries     NO FORCE ROW LEVEL SECURITY;
ALTER TABLE deposits            NO FORCE ROW LEVEL SECURITY;

INSERT INTO locations (id, tenant_id, name, address, is_primary, active)
SELECT gen_random_uuid(), t.id, t.name, NULL, TRUE, TRUE FROM tenants t;

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['sales_records','purchases','inventory_movements','finance_entries','deposits'] LOOP
    EXECUTE format('ALTER TABLE %I ADD COLUMN location_id UUID', t);
    EXECUTE format(
      'UPDATE %I x SET location_id = l.id FROM locations l WHERE l.tenant_id = x.tenant_id AND l.is_primary', t);
    EXECUTE format('ALTER TABLE %I ALTER COLUMN location_id SET NOT NULL', t);
    EXECUTE format(
      'ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY (tenant_id, location_id) REFERENCES locations(tenant_id, id) ON DELETE RESTRICT',
      t, t || '_location_tenant_fkey');
    EXECUTE format('CREATE INDEX %I ON %I (tenant_id, location_id)', 'idx_' || t || '_tenant_location', t);
  END LOOP;
END $$;

ALTER TABLE tenants             FORCE ROW LEVEL SECURITY;
ALTER TABLE sales_records       FORCE ROW LEVEL SECURITY;
ALTER TABLE purchases           FORCE ROW LEVEL SECURITY;
ALTER TABLE inventory_movements FORCE ROW LEVEL SECURITY;
ALTER TABLE finance_entries     FORCE ROW LEVEL SECURITY;
ALTER TABLE deposits            FORCE ROW LEVEL SECURITY;

ALTER TABLE locations ENABLE ROW LEVEL SECURITY;
ALTER TABLE locations FORCE ROW LEVEL SECURITY;
CREATE POLICY locations_tenant_select ON locations FOR SELECT USING (tenant_id = brandium_current_tenant());
CREATE POLICY locations_tenant_insert ON locations FOR INSERT WITH CHECK (tenant_id = brandium_current_tenant());
CREATE POLICY locations_tenant_update ON locations FOR UPDATE USING (tenant_id = brandium_current_tenant()) WITH CHECK (tenant_id = brandium_current_tenant());
CREATE POLICY locations_tenant_delete ON locations FOR DELETE USING (tenant_id = brandium_current_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON locations TO brandium_app;
