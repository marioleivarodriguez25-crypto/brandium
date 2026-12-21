# Informes programados

Programación por empresa de los 5 informes existentes (costes/rentabilidad,
inventario valorado, compras, ingresos/gastos y resultado mensual), en CSV o
PDF, con historial descargable. Implementado el 21 dic 2026.

## Cómo funciona

- **Programación**: informe, formato (CSV/PDF), frecuencia diaria, semanal
  (día de la semana) o mensual (día 1–28), hora y zona horaria (por defecto
  Europe/Madrid), destinatarios opcionales (máx. 10), **local** (uno
  concreto o todos los locales) y activa/pausada, con última y próxima
  ejecución visibles en Informes → Informes programados. La generación usa
  el local guardado y el historial muestra id y nombre del local al generar
  (foto: sobrevive a renombres y a la desactivación; si el local se
  desactiva, se sigue generando su informe histórico). Un local de otra
  empresa no se puede programar (400; FK compuesta en PostgreSQL).
- **Generación**: al vencimiento se genera el informe con los datos reales de
  la empresa en ese momento y queda guardado como snapshot en el historial
  (fecha, estado y descarga). Compras e ingresos/gastos cubren el periodo
  completo anterior (ayer / últimos 7 días / mes anterior); resultado
  mensual, los 6 meses hasta el mes anterior; costes e inventario, el estado
  actual. Si el servidor estuvo parado y se perdieron varios vencimientos, se
  genera solo el más reciente.
- **Ejecución**: temporizador del servidor cada minuto (cada empresa en su
  contexto, con RLS) y también al consultar la pantalla. Sin worker externo.
- **Correo**: solo se envía si hay proveedor real configurado
  (`MAIL_PROVIDER=resend|postmark`, ver docs/AUTH.md), con el fichero adjunto
  (CSV o PDF). Sin proveedor —o en modo desarrollo— no se simula ningún
  envío: el historial marca `email_unavailable` y el informe queda para
  descargar. Hoy no hay proveedor configurado en producción.
- **PDF**: documento PDF real generado sin dependencias (texto seleccionable,
  A4 apaisado), con los mismos datos que la vista previa y el CSV.
- **Permisos**: propietario/admin crean, editan, pausan, eliminan y generan
  ahora; el resto de miembros consulta y descarga.
- **Planes**: entitlement `scheduledReports` incluido y disponible en
  **Profesional (79 €) y Grupo (99 €)**, no en Esencial. Decisión: los 5
  informes ya son de Profesional, así que programarlos es su extensión
  natural y diferencia frente a Esencial sin esperar a multilocal. Como el
  resto de módulos, no hay bloqueo duro nuevo en backend.

## Persistencia

- PostgreSQL: migración `0010_scheduled_reports.sql`
  (`report_schedules`, `report_runs`, tenant_id + RLS + FORCE) y
  `0014_informes_por_local.sql` (`location_id` en ambas tablas con FK
  compuesta `(tenant_id, location_id)`, `location_name` en el historial;
  NULL = todos los locales, las programaciones existentes no cambian). La
  función estrecha `brandium_due_report_tenants` (SECURITY DEFINER) solo
  devuelve ids de empresas activas con vencimientos para el temporizador;
  ningún dato de empresa sale por ahí.
- SQLite: v12 + v16 (local), aislamiento por `tenant_id` en consultas.
- Demo en memoria: equivalente, datos solo en la pestaña; sin correo real.

## Límites honestos

- Sin proveedor de correo no hay envío, solo descarga (dicho en la UI).
- El temporizador vive en el proceso del servidor: con varias instancias
  haría falta coordinar (el índice único por programación+vencimiento evita
  duplicados en el historial).
- El historial conserva el snapshot completo; no hay caducidad automática
  todavía.
