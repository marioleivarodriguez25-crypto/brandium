-- Reversión MANUAL de la migración 0002_multitenant (S2). NO se ejecuta automáticamente.
--
-- ADVERTENCIA: solo es segura con UNA sola empresa y sin datos multi-empresa que conservar.
-- Al eliminar tenant_id se pierde qué fila pertenecía a qué empresa; con varias empresas
-- los datos quedarían mezclados e indistinguibles. Haz una copia de seguridad antes
-- (pg_dump) y ejecútalo con el usuario propietario de la base.
--
-- Uso: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f docs/rollback/0002_multitenant_down.sql

BEGIN;

-- Políticas y RLS
DO $$
DECLARE t text; p record;
BEGIN
  FOREACH t IN ARRAY ARRAY['suppliers','ingredients','recipes','recipe_lines','purchases','purchase_lines',
    'ingredient_price_history','inventory_movements','finance_entries','settings','audit_log',
    'tenants','memberships','invitations']
  LOOP
    FOR p IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = t LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON %I', p.policyname, t);
    END LOOP;
    EXECUTE format('ALTER TABLE %I NO FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I DISABLE ROW LEVEL SECURITY', t);
  END LOOP;
END $$;

-- Ajustes: volver a clave primaria solo por key (conserva la fila de la empresa histórica)
DELETE FROM settings WHERE tenant_id <> '00000000-0000-4000-8000-000000000001';
ALTER TABLE settings DROP CONSTRAINT IF EXISTS settings_pkey;
ALTER TABLE settings DROP COLUMN IF EXISTS tenant_id;
ALTER TABLE settings ADD PRIMARY KEY (key);

-- tenant_id y restricciones asociadas en tablas de empresa.
-- CASCADE elimina FK compuestas, unicidades por empresa e índices dependientes.
ALTER TABLE suppliers               DROP COLUMN IF EXISTS tenant_id CASCADE;
ALTER TABLE ingredients             DROP COLUMN IF EXISTS tenant_id CASCADE;
ALTER TABLE recipes                 DROP COLUMN IF EXISTS tenant_id CASCADE;
ALTER TABLE recipe_lines            DROP COLUMN IF EXISTS tenant_id CASCADE;
ALTER TABLE purchases               DROP COLUMN IF EXISTS tenant_id CASCADE;
ALTER TABLE purchase_lines          DROP COLUMN IF EXISTS tenant_id CASCADE;
ALTER TABLE ingredient_price_history DROP COLUMN IF EXISTS tenant_id CASCADE;
ALTER TABLE inventory_movements     DROP COLUMN IF EXISTS tenant_id CASCADE;
ALTER TABLE finance_entries         DROP COLUMN IF EXISTS tenant_id CASCADE;
ALTER TABLE audit_log               DROP COLUMN IF EXISTS tenant_id CASCADE;

ALTER TABLE sessions DROP COLUMN IF EXISTS active_tenant_id;

DROP TABLE IF EXISTS invitations;
DROP TABLE IF EXISTS memberships;
DROP TABLE IF EXISTS tenants;

DROP FUNCTION IF EXISTS brandium_current_tenant();
DROP FUNCTION IF EXISTS brandium_current_user_id();

DELETE FROM schema_migrations WHERE version = 2;

COMMIT;
