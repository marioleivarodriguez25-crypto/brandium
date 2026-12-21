# Brandium · Experiencia SaaS (S5)

Onboarding, dashboard financiero, centro de cuenta, ayuda y notificaciones
persistentes. Sin datos inventados: todo lo que se muestra sale de datos reales
de la empresa activa o se presenta como estado vacío con una acción para empezar.

## Onboarding (6 pasos)

1. **Bienvenida** — qué es Brandium y qué se va a configurar.
2. **Establecimiento** — nombre comercial, tipo, dirección, país, moneda y zona horaria.
3. **Negocio** — empleados, número de establecimientos, tipo de servicio y preferencias.
4. **Finanzas** — régimen fiscal, IVA por defecto, Food Cost objetivo, moneda de trabajo
   y objetivo mensual de ingresos.
5. **Kitchen** — primeros ingredientes y primera receta (enlaces a los flujos reales de
   creación), precios de venta y explicación del Food Cost con los conteos reales.
6. **Finalización** — resumen de lo configurado, recomendaciones según hechos reales
   (p. ej. «aún no tienes recetas con precio») y acceso al dashboard.

- **Pausable y reanudable**: el progreso (`onboarding.*`) vive en `settings`, la tabla
  clave-valor por empresa con RLS desde S2. Persiste en PostgreSQL y SQLite, aislado
  por `tenant_id`, y reanudar vuelve al paso guardado aunque se cierre el navegador.
- **Sin obligar a datos no imprescindibles**: todos los campos del perfil son opcionales;
  se puede saltar la configuración entera (`skipped`) o reiniciarla.
- Solo quien puede configurar la empresa (`settings:write`, propietario/administrador)
  guarda avance; un empleado recibe 403 y nunca es forzado al onboarding.
- API: `GET /api/onboarding`, `PUT /api/onboarding` con
  `{step, action: next|pause|skip|complete|restart, settings?}`. Los datos del perfil se
  validan con las mismas reglas que Configuración (`validateSettings`).

## Perfil del establecimiento

`BusinessSettings` gana campos opcionales persistentes por empresa:
`establishmentType`, `country` (ISO 2 letras, defecto `ES`), `currency` (ISO 3 letras,
defecto `EUR`), `timezone` (IANA, defecto `Europe/Madrid`), `employeesCount`,
`locationsCount`, `serviceType`, `fiscalRegime` y `costPreferences`. Se editan en
Configuración → Negocio y en el onboarding; los cambios respetan `tenant_id`.

## Dashboard financiero

`GET /api/dashboard?month=YYYY-MM&months=2..24` agrega Kitchen, inventario, compras y
—nuevo en S5— finanzas del periodo (`FinanceService.summary`, sin tocar fórmulas),
estado de onboarding, últimas notificaciones y actividad reciente (solo roles con
`audit:read`). La interfaz permite elegir mes y rango (3/6/12 meses), muestra ingresos,
gastos, resultado, margen y Food Cost del periodo con variación frente al mes anterior,
evolución mensual, alertas importantes y accesos rápidos. Sin datos, estados vacíos
honestos con acciones; nunca cifras de demostración presentadas como reales (la demo
sigue marcada como demo).

## Notificaciones persistentes

Tabla `notifications` (migración PostgreSQL `0005_experience.sql`, SQLite v7, memoria en
demo): `tenant_id` con FK, RLS activada y **forzada** con el patrón de S2/S4, índices
por empresa/fecha y no leídas, y `UNIQUE (tenant_id, dedupe_key)`.

- **Solo hechos reales**: platos con Food Cost sobre objetivo, subidas de precio
  (30 días), stock bajo/agotado **por local**, fianzas por vencer (≤30 días) o
  vencidas, compras pendientes de recibir, resultado del mes en negativo,
  invitaciones pendientes, pago de suscripción fallido, prueba por terminar
  (≤3 días) y cancelación programada. Ningún aviso nuevo sin fuente real.
- **Worker en segundo plano**: temporizador dentro del proceso del servidor
  (como el de informes programados, sin infraestructura externa) que sincroniza
  cada empresa **activa** en su contexto RLS sin depender de consultar la
  pantalla; la consulta sigue sincronizando igual. Intervalo con
  `BRANDIUM_NOTIFICATIONS_INTERVAL_MS` (defecto 5 min, `0` lo apaga, fuera de
  10 s–24 h impide arrancar), primera pasada al arrancar, empresas en serie,
  sin solaparse consigo mismo y con parada limpia al apagar. Cada pasada deja
  un log estructurado S7 (`notifications_worker_pass`: empresas, creadas,
  fallidas, duración; sin secretos ni datos de empresa). En PostgreSQL, la
  función estrecha `brandium_active_tenants` (migración `0017`, SECURITY
  DEFINER como la de 0010) solo devuelve ids de empresas activas; el resto
  sigue bajo RLS + FORCE. En la demo no corre (no hay servidor): los avisos
  nacen al consultar, como antes.
- **Idempotente**: el mismo hecho no se notifica dos veces (dedupeKey con
  `UNIQUE (tenant_id, dedupe_key)`), ni entre pasadas del worker, ni entre la
  pasada y la consulta, ni con varias instancias del servidor a la vez. Si el
  hecho cambia (otro stock, otro resultado), nace un aviso nuevo.
- **Leído/no leído** por empresa: `GET /api/notifications`,
  `POST /api/notifications/:id/read`, `POST /api/notifications/read-all`. Cualquier
  miembro puede leerlas y marcarlas; el aislamiento lo da el tenant (y la RLS).
- La feature `notifications` de los planes Profesional/Grupo pasa a `available: true`
  en `src/shared/billing.ts` (en Esencial sigue sin estar incluida).

## Centro de cuenta y ayuda

- **Mi cuenta**: editar nombre (`PUT /api/auth/profile`, solo el nombre: rol y estado
  nunca cambian desde el perfil), empresa activa y rol, enlaces a Empresa y miembros,
  Facturación (portal Stripe) y seguridad (contraseña y sesiones), cerrar todas las
  sesiones y **cierre de la empresa** solo para el propietario
  (`POST /api/account/close`): exige escribir el nombre exacto, suspende la empresa
  (sin borrar datos) y cierra todas las sesiones del propietario.
- **Ayuda**: guías por módulo, FAQ, explicación de indicadores financieros y de Kitchen.
  No se inventan canales de soporte: se indica el soporte por correo según el plan sin
  publicar una dirección que aún no existe. Estructura preparada para tutoriales futuros.

## Navegación y responsive

Barra lateral con los 8 módulos existentes (sin eliminar rutas), sección activa,
empresa activa y selector, perfil enlazable, accesos rápidos, Ayuda y Notificaciones
con contador de no leídas. Responsive ordenador/tablet/móvil con la identidad
`#101820` / `#00D6A3` / Inter; estados loading/empty/error/confirmación/éxito y
validación en formularios. Ningún botón decorativo: cada acción visible funciona.

## Límites honestos

- Sin proveedor de correo ni claves Stripe reales (pendientes de S3/S4): las
  notificaciones de suscripción nacen de los estados ya sincronizados en base de datos,
  no de correos ni de llamadas nuevas a Stripe.
- El cierre de empresa suspende el acceso; no borra datos ni cancela la suscripción de
  Stripe automáticamente (eso se hace en Facturación/portal).
- El worker vive en el proceso del servidor: si el servidor está parado no se
  genera nada hasta que vuelve (la primera pasada al arrancar pone al día los
  hechos vigentes; no se reconstruyen hechos ya resueltos mientras estaba
  parado). Con varias instancias cada una hace su pasada, pero el dedupe en
  base de datos evita avisos duplicados; el coste es trabajo repetido, no
  duplicados. No hay envío push ni por correo de notificaciones: quedan en el
  centro de notificaciones.
