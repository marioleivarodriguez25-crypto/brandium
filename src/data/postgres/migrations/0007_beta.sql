-- Brandium · migración 0007 · S8: beta privada y lanzamiento comercial (preparación).
--
--  · beta_feedback: comentarios de clientes piloto dentro de su empresa,
--    clasificados por tipo, prioridad (crítica/alta/media/baja), módulo y estado,
--    con satisfacción declarada opcional (1-5). Un establecimiento nunca ve el
--    feedback privado de otro: tenant_id NOT NULL con FK, índices y RLS
--    activada y FORZADA con el patrón de 0002/0004/0005/0006. Sin contexto de
--    empresa no se ve ni se inserta nada.
--  · No hay tabla de prospectos comerciales ni métricas globales: exigirían un
--    rol de plataforma que hoy no existe (ver docs/BETA.md). No se guardan datos
--    personales innecesarios de locales que aún no son clientes.

CREATE TABLE beta_feedback (
  id              UUID PRIMARY KEY,
  tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  author_user_id  UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind            TEXT NOT NULL CHECK (kind IN ('problem','technical_error','feature_request','usability','improvement','rating')),
  severity        TEXT NOT NULL DEFAULT 'medium' CHECK (severity IN ('critical','high','medium','low')),
  module          TEXT NOT NULL DEFAULT 'other' CHECK (module IN ('dashboard','kitchen','inventory','purchases','finance','reports','ai','onboarding','notifications','settings','billing','privacy','help','other')),
  status          TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','in_progress','resolved','closed')),
  title           TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 160),
  details         TEXT NOT NULL DEFAULT '' CHECK (char_length(details) <= 4000),
  satisfaction    INTEGER CHECK (satisfaction IS NULL OR satisfaction BETWEEN 1 AND 5),
  resolution      TEXT CHECK (resolution IS NULL OR char_length(resolution) <= 2000),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at     TIMESTAMPTZ
);
CREATE INDEX idx_beta_feedback_tenant ON beta_feedback (tenant_id, created_at DESC);
CREATE INDEX idx_beta_feedback_author ON beta_feedback (tenant_id, author_user_id, created_at DESC);
CREATE INDEX idx_beta_feedback_open ON beta_feedback (tenant_id, status, severity, created_at DESC);

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['beta_feedback'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR SELECT USING (tenant_id = brandium_current_tenant())', t || '_tenant_select', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR INSERT WITH CHECK (tenant_id = brandium_current_tenant())', t || '_tenant_insert', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR UPDATE USING (tenant_id = brandium_current_tenant()) WITH CHECK (tenant_id = brandium_current_tenant())', t || '_tenant_update', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR DELETE USING (tenant_id = brandium_current_tenant())', t || '_tenant_delete', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO brandium_app', t);
  END LOOP;
END $$;
