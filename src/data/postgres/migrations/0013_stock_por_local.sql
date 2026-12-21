-- Brandium · migración 0013 · Existencias separadas por local.
--
--  · ingredient_location_stock: una fila por (empresa, ingrediente, local)
--    con existencias y mínimo EN UNIDAD BASE como NUMERIC exacto (sin
--    escala: nunca float). El mínimo es POR LOCAL: cada local alerta con
--    el suyo; un local sin fila tiene 0 existencias y sin mínimo.
--  · FK compuestas (tenant_id, ingredient_id) y (tenant_id, location_id):
--    una fila nunca puede mezclar el ingrediente o el local de otra
--    empresa. RLS activada y FORZADA como el resto de tablas de empresa.
--  · Migración de datos sin pérdida: las existencias y el mínimo que hoy
--    viven en ingredients pasan al local principal de cada empresa.
--    ingredients.stock_base / min_stock_base quedan como TOTALES exactos
--    (suma de locales) que el repositorio resincroniza en cada escritura;
--    la fuente de verdad por local es esta tabla.
--  · Para el backfill se levanta FORCE solo dentro de esta transacción
--    (patrón de 0012); se restaura al terminar.

CREATE TABLE ingredient_location_stock (
  tenant_id      UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  ingredient_id  UUID NOT NULL,
  location_id    UUID NOT NULL,
  stock_base     NUMERIC NOT NULL DEFAULT 0,
  min_stock_base NUMERIC NOT NULL DEFAULT 0 CHECK (min_stock_base >= 0),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, ingredient_id, location_id),
  CONSTRAINT ingredient_location_stock_ingredient_tenant_fkey
    FOREIGN KEY (tenant_id, ingredient_id) REFERENCES ingredients(tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT ingredient_location_stock_location_tenant_fkey
    FOREIGN KEY (tenant_id, location_id) REFERENCES locations(tenant_id, id) ON DELETE RESTRICT
);
CREATE INDEX idx_ingredient_location_stock_tenant_location
  ON ingredient_location_stock (tenant_id, location_id);

ALTER TABLE tenants     NO FORCE ROW LEVEL SECURITY;
ALTER TABLE ingredients NO FORCE ROW LEVEL SECURITY;
ALTER TABLE locations   NO FORCE ROW LEVEL SECURITY;

-- Por si alguna empresa se hubiera quedado sin principal (no debería tras
-- 0012): se crea antes de mover existencias, para no perder ninguna.
INSERT INTO locations (id, tenant_id, name, address, is_primary, active)
SELECT gen_random_uuid(), t.id, t.name, NULL, TRUE, TRUE
  FROM tenants t
 WHERE NOT EXISTS (SELECT 1 FROM locations l WHERE l.tenant_id = t.id AND l.is_primary);

INSERT INTO ingredient_location_stock
  (tenant_id, ingredient_id, location_id, stock_base, min_stock_base, created_at, updated_at)
SELECT i.tenant_id, i.id, l.id, i.stock_base, i.min_stock_base, i.created_at, i.updated_at
  FROM ingredients i
  JOIN locations l ON l.tenant_id = i.tenant_id AND l.is_primary;

ALTER TABLE tenants     FORCE ROW LEVEL SECURITY;
ALTER TABLE ingredients FORCE ROW LEVEL SECURITY;
ALTER TABLE locations   FORCE ROW LEVEL SECURITY;

ALTER TABLE ingredient_location_stock ENABLE ROW LEVEL SECURITY;
ALTER TABLE ingredient_location_stock FORCE ROW LEVEL SECURITY;
CREATE POLICY ingredient_location_stock_tenant_select ON ingredient_location_stock
  FOR SELECT USING (tenant_id = brandium_current_tenant());
CREATE POLICY ingredient_location_stock_tenant_insert ON ingredient_location_stock
  FOR INSERT WITH CHECK (tenant_id = brandium_current_tenant());
CREATE POLICY ingredient_location_stock_tenant_update ON ingredient_location_stock
  FOR UPDATE USING (tenant_id = brandium_current_tenant())
  WITH CHECK (tenant_id = brandium_current_tenant());
CREATE POLICY ingredient_location_stock_tenant_delete ON ingredient_location_stock
  FOR DELETE USING (tenant_id = brandium_current_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON ingredient_location_stock TO brandium_app;

COMMENT ON COLUMN ingredients.stock_base IS
  'Total exacto de existencias (suma de ingredient_location_stock). La fuente por local es ingredient_location_stock.';
COMMENT ON COLUMN ingredients.min_stock_base IS
  'Suma de mínimos por local. El mínimo que alerta es el de cada local en ingredient_location_stock.';
