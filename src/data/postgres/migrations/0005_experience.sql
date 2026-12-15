-- Brandium · migración 0005 · S5: experiencia SaaS (notificaciones persistentes).
--
--  · notifications: avisos por empresa nacidos de hechos reales (stock bajo, Food Cost
--    sobre objetivo, subidas de precio, pago fallido, prueba por terminar, invitaciones
--    pendientes, resultado negativo). Nunca se generan notificaciones falsas.
--  · dedupe_key única por empresa: el mismo hecho no se notifica dos veces aunque la
--    sincronización se ejecute en cada visita al centro de notificaciones.
--  · Tabla de empresa: tenant_id NOT NULL con FK, índices y RLS activada y FORZADA
--    con el mismo patrón que 0002/0004. Sin contexto de empresa no se ve nada.
--  · El progreso de onboarding y el perfil del establecimiento viven en `settings`
--    (clave-valor por empresa, ya con RLS desde 0002): no necesitan tabla nueva.

CREATE TABLE notifications (
  id          UUID PRIMARY KEY,
  tenant_id   UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  dedupe_key  TEXT NOT NULL CHECK (char_length(dedupe_key) BETWEEN 1 AND 200),
  kind        TEXT NOT NULL CHECK (kind IN ('finance', 'food_cost', 'inventory', 'subscription', 'invitation', 'admin')),
  severity    TEXT NOT NULL DEFAULT 'info' CHECK (severity IN ('info', 'warn', 'bad')),
  title       TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
  body        TEXT NOT NULL DEFAULT '' CHECK (char_length(body) <= 500),
  link        TEXT CHECK (link IS NULL OR char_length(link) <= 200),
  read_at     TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_notifications_tenant_dedupe UNIQUE (tenant_id, dedupe_key),
  CONSTRAINT uq_notifications_tenant_id UNIQUE (tenant_id, id)
);
CREATE INDEX idx_notifications_tenant_created ON notifications (tenant_id, created_at DESC);
CREATE INDEX idx_notifications_tenant_unread ON notifications (tenant_id) WHERE read_at IS NULL;

ALTER TABLE notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE notifications FORCE ROW LEVEL SECURITY;
CREATE POLICY notifications_tenant_select ON notifications FOR SELECT
  USING (tenant_id = brandium_current_tenant());
CREATE POLICY notifications_tenant_insert ON notifications FOR INSERT
  WITH CHECK (tenant_id = brandium_current_tenant());
CREATE POLICY notifications_tenant_update ON notifications FOR UPDATE
  USING (tenant_id = brandium_current_tenant())
  WITH CHECK (tenant_id = brandium_current_tenant());
CREATE POLICY notifications_tenant_delete ON notifications FOR DELETE
  USING (tenant_id = brandium_current_tenant());

GRANT SELECT, INSERT, UPDATE, DELETE ON notifications TO brandium_app;
