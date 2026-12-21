-- Brandium · migración 0011 · Fianzas (depósitos/garantías).
--
--  · deposits: registro por empresa de fianzas de alquiler, proveedor,
--    suministro u otro concepto. Una fianza NO es gasto ni ingreso: es
--    dinero inmovilizado y recuperable, por eso no vive en finance_entries
--    ni contamina el resultado mensual o el Food Cost.
--  · Al cerrarla, la parte no devuelta queda como ajuste explícito
--    (retained_amount) con su evento en events_json, sin asientos inventados.
--  · Importes NUMERIC sin escala (decimales exactos, se leen como texto).
--  · Aislamiento: tenant_id NOT NULL con FK, índices y RLS activada y FORZADA
--    con el patrón de 0002/0004/0005/0006/0007/0008/0009/0010.

CREATE TABLE deposits (
  id              UUID PRIMARY KEY,
  seq             BIGINT GENERATED ALWAYS AS IDENTITY,
  tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  concept         TEXT NOT NULL CHECK (concept IN ('rent','supplier','utility','other')),
  counterparty    TEXT NOT NULL DEFAULT '' CHECK (char_length(counterparty) <= 160),
  amount          NUMERIC NOT NULL CHECK (amount > 0),
  delivered_at    DATE NOT NULL,
  due_at          DATE CHECK (due_at IS NULL OR due_at >= delivered_at),
  status          TEXT NOT NULL DEFAULT 'active'
                    CHECK (status IN ('active','returned','partially_returned','retained')),
  returned_amount NUMERIC NOT NULL DEFAULT 0 CHECK (returned_amount >= 0 AND returned_amount <= amount),
  retained_amount NUMERIC NOT NULL DEFAULT 0 CHECK (retained_amount >= 0 AND retained_amount <= amount),
  returned_at     DATE CHECK (returned_at IS NULL OR returned_at >= delivered_at),
  notes           TEXT NOT NULL DEFAULT '' CHECK (char_length(notes) <= 500),
  events_json     JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_by      UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Coherencia de estado: activa sin devolución; cerrada con fecha y
  -- devuelto + retenido = entregado (ajuste explícito, sin huecos).
  CHECK (
    (status = 'active' AND returned_amount = 0 AND retained_amount = 0 AND returned_at IS NULL)
    OR (status <> 'active' AND returned_at IS NOT NULL AND returned_amount + retained_amount = amount)
  ),
  CHECK (status <> 'returned' OR retained_amount = 0),
  CHECK (status <> 'partially_returned' OR (returned_amount > 0 AND retained_amount > 0))
);
CREATE INDEX idx_deposits_tenant_status_due ON deposits (tenant_id, status, due_at);
CREATE INDEX idx_deposits_tenant_created ON deposits (tenant_id, created_at, seq);

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['deposits'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR SELECT USING (tenant_id = brandium_current_tenant())', t || '_tenant_select', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR INSERT WITH CHECK (tenant_id = brandium_current_tenant())', t || '_tenant_insert', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR UPDATE USING (tenant_id = brandium_current_tenant()) WITH CHECK (tenant_id = brandium_current_tenant())', t || '_tenant_update', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR DELETE USING (tenant_id = brandium_current_tenant())', t || '_tenant_delete', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO brandium_app', t);
  END LOOP;
END $$;
