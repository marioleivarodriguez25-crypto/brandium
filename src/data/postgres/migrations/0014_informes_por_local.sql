-- Brandium · migración 0014 · Informes (programados) por local.
--
--  · report_schedules.location_id: local del informe programado; NULL =
--    todos los locales (las programaciones existentes quedan así, sin
--    cambio de comportamiento).
--  · report_runs.location_id + location_name: local con el que se generó
--    cada ejecución y su nombre en ese momento (foto para el historial:
--    sobrevive a renombres y a la desactivación del local).
--  · FK compuesta (tenant_id, location_id) -> locations(tenant_id, id):
--    una programación nunca puede apuntar al local de otra empresa.
--    ON DELETE RESTRICT como el resto de registros operativos (los locales
--    se desactivan, no se borran).
--  · RLS activada y FORZADA ya existe en ambas tablas (0010) y no se toca:
--    las políticas por tenant cubren también las columnas nuevas.

ALTER TABLE report_schedules ADD COLUMN location_id UUID;
ALTER TABLE report_schedules
  ADD CONSTRAINT report_schedules_location_tenant_fkey
  FOREIGN KEY (tenant_id, location_id) REFERENCES locations(tenant_id, id) ON DELETE RESTRICT;
CREATE INDEX idx_report_schedules_tenant_location
  ON report_schedules (tenant_id, location_id);

ALTER TABLE report_runs ADD COLUMN location_id UUID;
ALTER TABLE report_runs ADD COLUMN location_name TEXT
  CHECK (location_name IS NULL OR char_length(location_name) BETWEEN 1 AND 120);
ALTER TABLE report_runs
  ADD CONSTRAINT report_runs_location_tenant_fkey
  FOREIGN KEY (tenant_id, location_id) REFERENCES locations(tenant_id, id) ON DELETE RESTRICT;
CREATE INDEX idx_report_runs_tenant_location
  ON report_runs (tenant_id, location_id);

COMMENT ON COLUMN report_schedules.location_id IS
  'Local del informe programado; NULL = todos los locales.';
COMMENT ON COLUMN report_runs.location_id IS
  'Local con el que se generó la ejecución; NULL = todos los locales.';
COMMENT ON COLUMN report_runs.location_name IS
  'Nombre del local al generar (foto para el historial).';
