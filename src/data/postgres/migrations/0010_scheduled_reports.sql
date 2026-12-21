-- Brandium · migración 0010 · Informes programados.
--
--  · report_schedules: programación por empresa de uno de los 5 informes
--    (formato CSV/PDF, frecuencia diaria/semanal/mensual, hora y zona horaria,
--    destinatarios, activa/pausada, última y próxima ejecución).
--  · report_runs: historial de ejecuciones con snapshot completo del informe
--    generado con los datos reales de ese momento, estado de generación y de
--    envío por correo (sin proveedor: email_unavailable, nunca simulado).
--  · Aislamiento: tenant_id NOT NULL con FK, índices y RLS activada y FORZADA
--    con el patrón de 0002/0004/0005/0006/0007/0008/0009.

CREATE TABLE report_schedules (
  id            UUID PRIMARY KEY,
  seq           BIGINT GENERATED ALWAYS AS IDENTITY,
  tenant_id     UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  report_id     TEXT NOT NULL CHECK (report_id IN ('costs','inventory','purchases','movements','result')),
  format        TEXT NOT NULL CHECK (format IN ('csv','pdf')),
  frequency     TEXT NOT NULL CHECK (frequency IN ('daily','weekly','monthly')),
  day_of_week   INTEGER CHECK (day_of_week IS NULL OR day_of_week BETWEEN 1 AND 7),
  day_of_month  INTEGER CHECK (day_of_month IS NULL OR day_of_month BETWEEN 1 AND 28),
  time_of_day   TEXT NOT NULL CHECK (time_of_day ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  timezone      TEXT NOT NULL DEFAULT 'Europe/Madrid' CHECK (char_length(timezone) BETWEEN 1 AND 64),
  recipients    JSONB NOT NULL DEFAULT '[]'::jsonb,
  active        BOOLEAN NOT NULL DEFAULT TRUE,
  last_run_at   TIMESTAMPTZ,
  next_run_at   TIMESTAMPTZ,
  created_by    UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_report_schedules_tenant_due ON report_schedules (tenant_id, active, next_run_at);

CREATE TABLE report_runs (
  id              UUID PRIMARY KEY,
  seq             BIGINT GENERATED ALWAYS AS IDENTITY,
  tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  schedule_id     UUID REFERENCES report_schedules(id) ON DELETE SET NULL,
  report_id       TEXT NOT NULL CHECK (report_id IN ('costs','inventory','purchases','movements','result')),
  format          TEXT NOT NULL CHECK (format IN ('csv','pdf')),
  status          TEXT NOT NULL CHECK (status IN ('generated','sent','email_unavailable','failed')),
  delivery_status TEXT NOT NULL CHECK (delivery_status IN ('not_requested','sent','unavailable','failed')),
  recipients      JSONB NOT NULL DEFAULT '[]'::jsonb,
  scheduled_for   TIMESTAMPTZ NOT NULL,
  generated_at    TIMESTAMPTZ NOT NULL,
  report_json     JSONB,
  error_message   TEXT CHECK (error_message IS NULL OR char_length(error_message) <= 1000),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_report_runs_tenant_created ON report_runs (tenant_id, created_at DESC, seq DESC);
CREATE UNIQUE INDEX idx_report_runs_schedule_due ON report_runs (tenant_id, schedule_id, scheduled_for)
  WHERE schedule_id IS NOT NULL;

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['report_schedules','report_runs'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR SELECT USING (tenant_id = brandium_current_tenant())', t || '_tenant_select', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR INSERT WITH CHECK (tenant_id = brandium_current_tenant())', t || '_tenant_insert', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR UPDATE USING (tenant_id = brandium_current_tenant()) WITH CHECK (tenant_id = brandium_current_tenant())', t || '_tenant_update', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR DELETE USING (tenant_id = brandium_current_tenant())', t || '_tenant_delete', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO brandium_app', t);
  END LOOP;
END $$;

-- El temporizador del servidor necesita saber QUÉ empresas tienen vencimientos
-- sin ver datos de ninguna: función estrecha SECURITY DEFINER que solo
-- devuelve ids de empresas activas con programaciones vencidas. El resto de
-- operaciones sigue bajo RLS con el contexto de cada empresa.
CREATE FUNCTION brandium_due_report_tenants(p_now TIMESTAMPTZ)
RETURNS SETOF UUID
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT DISTINCT s.tenant_id
    FROM report_schedules s
    JOIN tenants t ON t.id = s.tenant_id AND t.status = 'active'
   WHERE s.active AND s.next_run_at IS NOT NULL AND s.next_run_at <= p_now
$$;
REVOKE ALL ON FUNCTION brandium_due_report_tenants(TIMESTAMPTZ) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION brandium_due_report_tenants(TIMESTAMPTZ) TO brandium_app;
