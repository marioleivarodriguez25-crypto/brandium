-- Brandium · migración 0006 · S6: privacidad, RGPD y cumplimiento legal (técnico).
--
--  · legal_acceptances: aceptación documental versionada por usuario y empresa.
--    Aceptación contractual, consentimiento y acuse de lectura son registros
--    separados (kind), nunca una casilla genérica que los agrupe.
--  · privacy_requests + privacy_request_events: solicitudes de derechos RGPD con
--    estado, responsable, plazo orientativo de un mes y registro de acciones.
--  · cookie_consents: registro append-only de decisiones de cookies. Hoy solo hay
--    cookies técnicas necesarias; ninguna categoría no esencial se activa sin
--    consentimiento válido previo.
--  · security_incidents: registro interno de brechas/incidentes por empresa, con
--    plazo de notificación a la autoridad (72 h) calculado al registrar.
--  · Todas son tablas de empresa: tenant_id NOT NULL con FK, índices y RLS
--    activada y FORZADA con el patrón de 0002/0004/0005. Sin contexto de empresa
--    no se ve ni se inserta nada.

CREATE TABLE legal_acceptances (
  id               UUID PRIMARY KEY,
  tenant_id        UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id          UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  document_id      TEXT NOT NULL CHECK (document_id IN ('privacy_policy','terms','dpa','cookie_policy')),
  document_version TEXT NOT NULL CHECK (char_length(document_version) BETWEEN 1 AND 80),
  kind             TEXT NOT NULL CHECK (kind IN ('contractual','consent','acknowledgement')),
  method           TEXT NOT NULL CHECK (char_length(method) BETWEEN 1 AND 80),
  evidence         JSONB NOT NULL DEFAULT '{}'::jsonb,
  accepted_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_legal_acceptances_once UNIQUE (tenant_id, user_id, document_id, document_version, kind)
);
CREATE INDEX idx_legal_acceptances_tenant ON legal_acceptances (tenant_id, accepted_at DESC);

CREATE TABLE privacy_requests (
  id                UUID PRIMARY KEY,
  tenant_id         UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  requester_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type              TEXT NOT NULL CHECK (type IN ('access','rectification','erasure','restriction','portability','objection','withdraw_consent')),
  status            TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','in_progress','resolved','rejected')),
  details           TEXT NOT NULL DEFAULT '' CHECK (char_length(details) <= 2000),
  assigned_to       TEXT CHECK (assigned_to IS NULL OR char_length(assigned_to) <= 200),
  resolution        TEXT CHECK (resolution IS NULL OR char_length(resolution) <= 2000),
  due_at            TIMESTAMPTZ NOT NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at       TIMESTAMPTZ
);
CREATE INDEX idx_privacy_requests_tenant ON privacy_requests (tenant_id, created_at DESC);
CREATE INDEX idx_privacy_requests_requester ON privacy_requests (tenant_id, requester_user_id, created_at DESC);

CREATE TABLE privacy_request_events (
  id            UUID PRIMARY KEY,
  tenant_id     UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  request_id    UUID NOT NULL REFERENCES privacy_requests(id) ON DELETE CASCADE,
  actor_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  action        TEXT NOT NULL CHECK (char_length(action) BETWEEN 1 AND 120),
  detail        TEXT NOT NULL DEFAULT '' CHECK (char_length(detail) <= 2000),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_privacy_request_events_request ON privacy_request_events (tenant_id, request_id, created_at);

CREATE TABLE cookie_consents (
  id             UUID PRIMARY KEY,
  tenant_id      UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id        UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  action         TEXT NOT NULL CHECK (action IN ('accept_all','reject_non_essential','configure','withdraw')),
  preferences    JSONB NOT NULL DEFAULT '{"preferences":false,"analytics":false,"advertising":false}'::jsonb,
  policy_version TEXT NOT NULL CHECK (char_length(policy_version) BETWEEN 1 AND 80),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_cookie_consents_user ON cookie_consents (tenant_id, user_id, created_at DESC);

CREATE TABLE security_incidents (
  id                            UUID PRIMARY KEY,
  tenant_id                     UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  detected_at                   TIMESTAMPTZ NOT NULL,
  type                          TEXT NOT NULL CHECK (char_length(type) BETWEEN 1 AND 120),
  description                   TEXT NOT NULL DEFAULT '' CHECK (char_length(description) <= 4000),
  data_categories               TEXT NOT NULL DEFAULT '' CHECK (char_length(data_categories) <= 1000),
  affected_users_count          INTEGER NOT NULL DEFAULT 0 CHECK (affected_users_count >= 0),
  risk_level                    TEXT NOT NULL DEFAULT 'medium' CHECK (risk_level IN ('low','medium','high','critical')),
  measures                      TEXT NOT NULL DEFAULT '' CHECK (char_length(measures) <= 4000),
  status                        TEXT NOT NULL DEFAULT 'detected' CHECK (status IN ('detected','investigating','contained','notified','resolved')),
  authority_notification_due_at TIMESTAMPTZ NOT NULL,
  authority_notified_at         TIMESTAMPTZ,
  users_notified_at             TIMESTAMPTZ,
  resolution                    TEXT CHECK (resolution IS NULL OR char_length(resolution) <= 4000),
  created_by                    UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at                    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_security_incidents_tenant ON security_incidents (tenant_id, detected_at DESC);

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['legal_acceptances','privacy_requests','privacy_request_events','cookie_consents','security_incidents'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR SELECT USING (tenant_id = brandium_current_tenant())', t || '_tenant_select', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR INSERT WITH CHECK (tenant_id = brandium_current_tenant())', t || '_tenant_insert', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR UPDATE USING (tenant_id = brandium_current_tenant()) WITH CHECK (tenant_id = brandium_current_tenant())', t || '_tenant_update', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR DELETE USING (tenant_id = brandium_current_tenant())', t || '_tenant_delete', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO brandium_app', t);
  END LOOP;
END $$;
