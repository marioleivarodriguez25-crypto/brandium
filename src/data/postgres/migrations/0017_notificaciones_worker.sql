-- Brandium · migración 0017 · Notificaciones con worker en segundo plano.
--
--  · Sin tablas nuevas: las notificaciones ya existen desde 0005 con
--    UNIQUE (tenant_id, dedupe_key), que es lo que evita duplicados aunque
--    varias instancias del servidor sincronicen a la vez.
--  · El temporizador del servidor necesita saber QUÉ empresas están activas
--    sin ver datos de ninguna: función estrecha SECURITY DEFINER que solo
--    devuelve ids de empresas activas (mismo patrón que
--    brandium_due_report_tenants en 0010). La sincronización de cada empresa
--    sigue bajo RLS + FORCE con su contexto; nada se debilita.

CREATE FUNCTION brandium_active_tenants()
RETURNS SETOF UUID
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT id FROM tenants WHERE status = 'active' ORDER BY created_at, id
$$;
REVOKE ALL ON FUNCTION brandium_active_tenants() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION brandium_active_tenants() TO brandium_app;
