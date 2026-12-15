-- Brandium · migración 0002 · S2: arquitectura multi-tenant (shared database / shared schema).
--
--  · Cada empresa es un tenant; todos los datos de empresa llevan tenant_id NOT NULL con FK a tenants.
--  · Los datos anteriores a S2 se asignan a la empresa histórica (DEFAULT_TENANT_ID) y los usuarios
--    existentes reciben su membresía en ella con el rol equivalente (viewer -> employee).
--  · Claves ajenas compuestas (tenant_id, id): una fila nunca puede referenciar datos de otra empresa,
--    ni siquiera manipulando identificadores.
--  · Row Level Security activada y FORZADA en todas las tablas de empresa: ni el propietario de las
--    tablas se salta las políticas. Solo un rol con BYPASSRLS o superusuario podría, y el usuario de
--    aplicación no debe serlo nunca (ver docs/MULTITENANT.md).
--  · El contexto viaja por transacción: set_config('app.tenant_id', $1, true) (y 'app.user_id').
--    Sin contexto, current_setting devuelve vacío -> NULL -> ninguna fila visible y ningún INSERT válido:
--    las consultas sin tenant fallan de forma segura.
--  · users y sessions son identidad global (un usuario puede pertenecer a varias empresas): sin RLS,
--    porque la autenticación ocurre antes de elegir empresa. No contienen datos de negocio.

-- ───── Contexto de la transacción ─────
CREATE FUNCTION brandium_current_tenant() RETURNS uuid AS $$
  SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid
$$ LANGUAGE sql STABLE;

CREATE FUNCTION brandium_current_user_id() RETURNS uuid AS $$
  SELECT NULLIF(current_setting('app.user_id', true), '')::uuid
$$ LANGUAGE sql STABLE;

-- ───── Empresas, membresías e invitaciones ─────
CREATE TABLE tenants (
  id         UUID PRIMARY KEY,
  name       TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  legal_name TEXT CHECK (legal_name IS NULL OR char_length(legal_name) BETWEEN 1 AND 160),
  status     TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  config     JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE memberships (
  tenant_id  UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role       TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'manager', 'employee')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id)
);
CREATE INDEX idx_memberships_user ON memberships(user_id);

CREATE TABLE invitations (
  id          UUID PRIMARY KEY,
  tenant_id   UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  email       TEXT NOT NULL CHECK (char_length(email) BETWEEN 3 AND 160),
  role        TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'manager', 'employee')),
  token_hash  TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'revoked', 'expired')),
  invited_by  UUID REFERENCES users(id) ON DELETE SET NULL,
  expires_at  TIMESTAMPTZ NOT NULL,
  accepted_at TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX idx_invitations_token ON invitations(token_hash);
CREATE INDEX idx_invitations_tenant ON invitations(tenant_id, status);
CREATE UNIQUE INDEX idx_invitations_pending_email ON invitations(tenant_id, lower(email)) WHERE status = 'pending';

-- Empresa histórica: recibe todos los datos anteriores a S2. El nombre sale de los ajustes
-- existentes si el negocio ya lo había escrito; si no, un nombre neutro (no se inventa marca).
INSERT INTO tenants (id, name, legal_name, status, config)
SELECT '00000000-0000-4000-8000-000000000001'::uuid,
       COALESCE(NULLIF((SELECT value FROM settings WHERE key = 'businessName'), ''), 'Empresa principal'),
       NULLIF((SELECT value FROM settings WHERE key = 'legalName'), ''),
       'active', '{}'::jsonb;

-- Membresías de los usuarios existentes en la empresa histórica.
INSERT INTO memberships (tenant_id, user_id, role, created_at, updated_at)
SELECT '00000000-0000-4000-8000-000000000001'::uuid, id,
       CASE role WHEN 'owner' THEN 'owner' WHEN 'manager' THEN 'manager' ELSE 'employee' END,
       created_at, updated_at
  FROM users;

-- Empresa activa por sesión (el servidor la revalida contra las membresías en cada petición).
ALTER TABLE sessions ADD COLUMN active_tenant_id UUID REFERENCES tenants(id) ON DELETE SET NULL;

-- ───── tenant_id en todas las tablas de empresa ─────
DO $$
DECLARE
  t TEXT;
  tables TEXT[] := ARRAY[
    'suppliers', 'ingredients', 'recipes', 'recipe_lines', 'purchases', 'purchase_lines',
    'ingredient_price_history', 'inventory_movements', 'finance_entries', 'settings', 'audit_log'
  ];
BEGIN
  FOREACH t IN ARRAY tables LOOP
    EXECUTE format('ALTER TABLE %I ADD COLUMN tenant_id UUID', t);
    EXECUTE format('UPDATE %I SET tenant_id = %L::uuid', t, '00000000-0000-4000-8000-000000000001');
    EXECUTE format('ALTER TABLE %I ALTER COLUMN tenant_id SET NOT NULL', t);
    EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE RESTRICT',
                   t, t || '_tenant_id_fkey');
    EXECUTE format('CREATE INDEX %I ON %I (tenant_id)', 'idx_' || t || '_tenant', t);
  END LOOP;
END $$;

-- Ajustes por empresa: la clave deja de ser única global.
ALTER TABLE settings DROP CONSTRAINT settings_pkey;
ALTER TABLE settings ADD PRIMARY KEY (tenant_id, key);

-- ───── Claves compuestas: imposible referenciar filas de otra empresa ─────
ALTER TABLE suppliers   ADD CONSTRAINT uq_suppliers_tenant_id   UNIQUE (tenant_id, id);
ALTER TABLE ingredients ADD CONSTRAINT uq_ingredients_tenant_id UNIQUE (tenant_id, id);
ALTER TABLE recipes     ADD CONSTRAINT uq_recipes_tenant_id     UNIQUE (tenant_id, id);
ALTER TABLE purchases   ADD CONSTRAINT uq_purchases_tenant_id   UNIQUE (tenant_id, id);

ALTER TABLE ingredients DROP CONSTRAINT ingredients_supplier_id_fkey;
ALTER TABLE ingredients ADD CONSTRAINT ingredients_supplier_tenant_fkey
  FOREIGN KEY (tenant_id, supplier_id) REFERENCES suppliers(tenant_id, id) ON DELETE RESTRICT;

ALTER TABLE recipe_lines DROP CONSTRAINT recipe_lines_pkey;
ALTER TABLE recipe_lines DROP CONSTRAINT recipe_lines_recipe_id_fkey;
ALTER TABLE recipe_lines DROP CONSTRAINT recipe_lines_ingredient_id_fkey;
ALTER TABLE recipe_lines ADD PRIMARY KEY (tenant_id, recipe_id, position);
ALTER TABLE recipe_lines ADD CONSTRAINT recipe_lines_recipe_tenant_fkey
  FOREIGN KEY (tenant_id, recipe_id) REFERENCES recipes(tenant_id, id) ON DELETE CASCADE;
ALTER TABLE recipe_lines ADD CONSTRAINT recipe_lines_ingredient_tenant_fkey
  FOREIGN KEY (tenant_id, ingredient_id) REFERENCES ingredients(tenant_id, id) ON DELETE RESTRICT;

ALTER TABLE purchases DROP CONSTRAINT purchases_supplier_id_fkey;
ALTER TABLE purchases ADD CONSTRAINT purchases_supplier_tenant_fkey
  FOREIGN KEY (tenant_id, supplier_id) REFERENCES suppliers(tenant_id, id) ON DELETE RESTRICT;

ALTER TABLE purchase_lines DROP CONSTRAINT purchase_lines_pkey;
ALTER TABLE purchase_lines DROP CONSTRAINT purchase_lines_purchase_id_fkey;
ALTER TABLE purchase_lines DROP CONSTRAINT purchase_lines_ingredient_id_fkey;
ALTER TABLE purchase_lines ADD PRIMARY KEY (tenant_id, purchase_id, position);
ALTER TABLE purchase_lines ADD CONSTRAINT purchase_lines_purchase_tenant_fkey
  FOREIGN KEY (tenant_id, purchase_id) REFERENCES purchases(tenant_id, id) ON DELETE CASCADE;
ALTER TABLE purchase_lines ADD CONSTRAINT purchase_lines_ingredient_tenant_fkey
  FOREIGN KEY (tenant_id, ingredient_id) REFERENCES ingredients(tenant_id, id) ON DELETE RESTRICT;

ALTER TABLE ingredient_price_history DROP CONSTRAINT ingredient_price_history_ingredient_id_fkey;
ALTER TABLE ingredient_price_history DROP CONSTRAINT ingredient_price_history_purchase_id_fkey;
ALTER TABLE ingredient_price_history ADD CONSTRAINT price_history_ingredient_tenant_fkey
  FOREIGN KEY (tenant_id, ingredient_id) REFERENCES ingredients(tenant_id, id) ON DELETE CASCADE;
ALTER TABLE ingredient_price_history ADD CONSTRAINT price_history_purchase_tenant_fkey
  FOREIGN KEY (tenant_id, purchase_id) REFERENCES purchases(tenant_id, id) ON DELETE RESTRICT;

ALTER TABLE inventory_movements DROP CONSTRAINT inventory_movements_ingredient_id_fkey;
ALTER TABLE inventory_movements DROP CONSTRAINT inventory_movements_purchase_id_fkey;
ALTER TABLE inventory_movements ADD CONSTRAINT movements_ingredient_tenant_fkey
  FOREIGN KEY (tenant_id, ingredient_id) REFERENCES ingredients(tenant_id, id) ON DELETE RESTRICT;
ALTER TABLE inventory_movements ADD CONSTRAINT movements_purchase_tenant_fkey
  FOREIGN KEY (tenant_id, purchase_id) REFERENCES purchases(tenant_id, id) ON DELETE RESTRICT;

-- ───── Unicidades por empresa (antes globales) ─────
DROP INDEX idx_suppliers_name;
CREATE UNIQUE INDEX idx_suppliers_name ON suppliers (tenant_id, lower(name));
DROP INDEX idx_purchases_key;
CREATE UNIQUE INDEX idx_purchases_key ON purchases (tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
DROP INDEX idx_purchases_document;
CREATE UNIQUE INDEX idx_purchases_document ON purchases (tenant_id, supplier_id, lower(document_number))
  WHERE document_number IS NOT NULL AND status <> 'voided';
DROP INDEX idx_movements_key;
CREATE UNIQUE INDEX idx_movements_key ON inventory_movements (tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

-- Índices compuestos para las consultas frecuentes ya acotadas por empresa.
CREATE INDEX idx_ingredients_tenant_name ON ingredients (tenant_id, lower(name));
CREATE INDEX idx_recipes_tenant_name ON recipes (tenant_id, lower(name));
CREATE INDEX idx_purchases_tenant_date ON purchases (tenant_id, date DESC, created_at DESC, seq DESC);
CREATE INDEX idx_finance_tenant_date ON finance_entries (tenant_id, date DESC, kind);
CREATE INDEX idx_movements_tenant_ingredient ON inventory_movements (tenant_id, ingredient_id, created_at);
CREATE INDEX idx_audit_tenant ON audit_log (tenant_id, id DESC);

-- ───── Row Level Security ─────
DO $$
DECLARE
  t TEXT;
  tables TEXT[] := ARRAY[
    'suppliers', 'ingredients', 'recipes', 'recipe_lines', 'purchases', 'purchase_lines',
    'ingredient_price_history', 'inventory_movements', 'finance_entries', 'settings', 'audit_log'
  ];
BEGIN
  FOREACH t IN ARRAY tables LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR SELECT USING (tenant_id = brandium_current_tenant())', t || '_tenant_select', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR INSERT WITH CHECK (tenant_id = brandium_current_tenant())', t || '_tenant_insert', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR UPDATE USING (tenant_id = brandium_current_tenant()) WITH CHECK (tenant_id = brandium_current_tenant())', t || '_tenant_update', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR DELETE USING (tenant_id = brandium_current_tenant())', t || '_tenant_delete', t);
  END LOOP;
END $$;

-- Empresas: visible la activa o cualquiera donde el usuario del contexto sea miembro
-- (para listar «mis empresas» antes de elegir). Crear una exige fijar el contexto a su id.
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenants_select ON tenants FOR SELECT
  USING (id = brandium_current_tenant()
         OR EXISTS (SELECT 1 FROM memberships m WHERE m.tenant_id = tenants.id AND m.user_id = brandium_current_user_id()));
CREATE POLICY tenants_insert ON tenants FOR INSERT WITH CHECK (id = brandium_current_tenant());
CREATE POLICY tenants_update ON tenants FOR UPDATE
  USING (id = brandium_current_tenant()) WITH CHECK (id = brandium_current_tenant());
CREATE POLICY tenants_delete ON tenants FOR DELETE USING (id = brandium_current_tenant());

-- Membresías: las propias (para resolver el acceso) y las de la empresa activa (para gestionarlas).
ALTER TABLE memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE memberships FORCE ROW LEVEL SECURITY;
CREATE POLICY memberships_select ON memberships FOR SELECT
  USING (tenant_id = brandium_current_tenant() OR user_id = brandium_current_user_id());
CREATE POLICY memberships_insert ON memberships FOR INSERT WITH CHECK (tenant_id = brandium_current_tenant());
CREATE POLICY memberships_update ON memberships FOR UPDATE
  USING (tenant_id = brandium_current_tenant()) WITH CHECK (tenant_id = brandium_current_tenant());
CREATE POLICY memberships_delete ON memberships FOR DELETE USING (tenant_id = brandium_current_tenant());

-- Invitaciones: solo dentro de la empresa activa, salvo la lectura por token al aceptar
-- (la transacción fija app.invitation_token_hash; sin el token exacto no se ve ninguna).
ALTER TABLE invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE invitations FORCE ROW LEVEL SECURITY;
CREATE POLICY invitations_select ON invitations FOR SELECT
  USING (tenant_id = brandium_current_tenant()
         OR token_hash = NULLIF(current_setting('app.invitation_token_hash', true), ''));
CREATE POLICY invitations_insert ON invitations FOR INSERT WITH CHECK (tenant_id = brandium_current_tenant());
CREATE POLICY invitations_update ON invitations FOR UPDATE
  USING (tenant_id = brandium_current_tenant()
         OR token_hash = NULLIF(current_setting('app.invitation_token_hash', true), ''))
  WITH CHECK (tenant_id = brandium_current_tenant()
         OR token_hash = NULLIF(current_setting('app.invitation_token_hash', true), ''));
CREATE POLICY invitations_delete ON invitations FOR DELETE USING (tenant_id = brandium_current_tenant());

-- ───── Rol de aplicación sin privilegios ─────
-- La aplicación debe conectarse con un rol de login que herede de brandium_app (o equivalente),
-- nunca como superusuario ni con BYPASSRLS. Las migraciones sí usan el rol propietario.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'brandium_app') THEN
    CREATE ROLE brandium_app NOLOGIN NOBYPASSRLS;
  END IF;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO brandium_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO brandium_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO brandium_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO brandium_app;
