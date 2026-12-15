# Brandium — Operaciones e infraestructura (S7)

Estado a 15 dic 2026. **Nada está contratado ni desplegado en producción.**
Este documento distingue: **implementado** (en el repo y probado),
**configurado** (preparado, falta activarlo), **recomendado** (decisión
propuesta) y **pendiente de autorización** (requiere gasto o credenciales
de Mario).

## Auditoría S1–S6 (resumen)

PostgreSQL con migraciones 0001–0006, multi-tenant con RLS+FORCE y contexto
por transacción, auth Argon2id/sesiones HttpOnly/CSRF, Stripe solo test,
onboarding/dashboard/notificaciones, privacidad RGPD en borrador. CI con
5 trabajos en verde antes de S7. Sin hosting, correo ni Stripe reales.

## Arquitectura de producción recomendada

Monolito modular Node 22.18 detrás de proxy TLS, PostgreSQL gestionado en
la UE, sin Kubernetes ni microservicios hasta que la carga lo exija.

| Opción | Pros | Contras | Veredicto |
|---|---|---|---|
| Hetzner (VPS + PG autogestionado o gestionado asociado) | Coste bajo, datos en UE, simple | Operas tú backups/parches si es autogestionado | **Recomendado al inicio** si se acepta operar el servidor |
| Proveedor PaaS especializado (p. ej. Fly/Render/Railway + PG gestionado) | Despliegue y TLS incluidos, menos operación | Coste por unidad mayor, límites del plan | Alternativa si se prioriza cero operación |
| AWS | Todo gestionado, escala enorme | Complejidad y coste si se sobredimensiona | Para cuando haya equipo/ingresos que lo justifiquen |
| GCP / Azure | Similar a AWS | Similar | Sin ventaja clara hoy |
| Supabase/Neon (solo PG) | PG gestionado con PITR y ramas | Hay que vigilar pooling y límites de conexiones | Candidato para la BD |

**Precios: pendientes de cotización.** No se citan tarifas de proveedor sin
fuente verificada en la fecha de contratación; antes de contratar hay que
cotizar en la web oficial: instancia app, PostgreSQL (RAM/almacenamiento/
PITR), backups, correo transaccional, monitorización y tráfico.

Recomendación inicial: 1 instancia app (contenedor `Dockerfile` del repo)
+ PostgreSQL gestionado UE con PITR + proxy TLS (Caddy/Nginx o el del
proveedor) + correo Resend/Postmark + monitorización de errores (Sentry o
equivalente) recogiendo logs JSON de stdout. Escalar vertical primero;
horizontal (varias instancias) cuando CPU/latencia lo pidan: las sesiones
viven en BD (no en memoria), el rate-limit en memoria pasaría a ser por
instancia y el límite duro debe ir en el proxy.

## Entornos

`APP_ENV=development|staging|production` (`src/server/environment.ts`).
Ejemplos en `deploy/.env.*.example`. Staging/production exigen
`BRANDIUM_DB=postgres` con `DATABASE_URL` propio y `APP_BASE_URL` https;
production exige `APP_BASE_URL`. Nunca datos de producción en development:
staging se siembra con datos sintéticos.

## CI/CD

- CI (`.github/workflows/ci.yml`): instalación reproducible `npm ci`,
  typecheck, build, tests, PostgreSQL real, demo, secretos, auditoría de
  dependencias, revisión de dependencias y job **infra** (backup +
  restauración verificada + carga local). No hay lint configurado en el
  proyecto; no se inventa uno en S7.
- Despliegue (`.github/workflows/deploy.yml`): manual, con verificación
  previa y Environment de GitHub (producción con revisores requeridos).
  Sin secreto `DEPLOY_TARGET` ni autorización, falla explícitamente y no
  despliega nada. **Pendiente de autorización/contratación.**
- Rollback: redesplegar la imagen/commit anterior; las migraciones son
  solo hacia delante (ver `docs/POSTGRES.md`): antes de migrar en
  producción, copia previa; si la migración falla, restaurar la copia y
  volver al código anterior. Nunca `down` automático sobre datos reales.

## PostgreSQL y rendimiento

Pool `pg` configurable (`BRANDIUM_PG_POOL_MAX` defecto 10, timeouts de
conexión/statement), índices por `tenant_id` desde S2, contexto de tenant
por transacción con `set_config(..., true)` (no se filtra entre conexiones
reutilizadas). PgBouncer: evaluado, **no necesario** con 1 instancia y
pool 10; reconsiderar con varias instancias o >100 conexiones, en modo
transaction (compatible con `set_config` local a la transacción; verificar
antes de activarlo). Sin cachés compartidas entre empresas. Consultas
lentas: activar `log_min_duration_statement` en el proveedor y revisar
`pg_stat_statements` si está disponible.

## Backups y restauración

Objetivos: **RPO ≤ 15 min y RTO ≤ 4 h**, sujetos a que el proveedor
ofrezca PITR; con solo copias lógicas diarias el RPO real sería 24 h y
habría que decirlo así a los clientes. Estrategia: PITR del proveedor +
copia lógica `scripts/backup-postgres.sh` (formato custom + sha256) en
almacenamiento separado y cifrado, retención configurable (propuesta:
7 diarias, 4 semanales, 6 mensuales), alerta si la copia falla.

**Restauración probada de verdad (S7, local desechable):** PostgreSQL 16
local, migraciones 0001–0006, alta sintética, `backup-postgres.sh`
(147 KB) y `restore-verify.sh` en base desechable: 31 tablas,
25 con RLS+FORCE, 1 tenant, 1 usuario, 0 FK huérfanas. El job infra de CI
repite esta prueba en cada PR. Un backup sin restauración probada no se
considera válido.

## Observabilidad y alertas

Implementado: logs JSON estructurados por petición (sin cuerpos, cookies,
tokens ni secretos; `src/server/observability.ts` redacta), `X-Request-Id`,
métricas en memoria (conteo por método/estado, latencia P50/P95/P99,
memoria) en `GET /api/metrics` solo con cabecera `x-metrics-token` igual a
`METRICS_TOKEN` (sin token, 404). Liveness `GET /api/health`, readiness
`GET /api/ready` (comprueba BD; 503 si no responde). Apagado controlado
con SIGINT/SIGTERM y salida forzada a los 10 s.

Herramientas: empezar con logs del proveedor + Sentry (errores) o
equivalente; OpenTelemetry/Prometheus/Grafana solo cuando haya varias
instancias o métricas de negocio que lo justifiquen. No se ha instalado
ninguna ni se inventan integraciones de notificación.

Alertas a configurar en el proveedor (severidad): crítica = servidor
caído, BD inaccesible, backup fallido, migración fallida; alta = 5xx
sostenidos, latencia P95 anormal, conexiones PG agotadas, errores Stripe
repetidos, fallos de correo; media = almacenamiento, certificados por
caducar. Umbrales a fijar con datos reales de staging, sin ruido.

## Seguridad de infraestructura

HTTPS obligatorio en staging/production (guarda de arranque), HSTS cuando
la petición es segura/producción, CSP existente sin debilitar, cookies
Secure en producción, rate-limit por IP (`RATE_LIMIT_PER_MINUTE`, defecto
600; webhook Stripe exento), secretos solo por entorno/gestor del
proveedor con rotación documentada al contratar, PostgreSQL nunca
expuesto a Internet (red privada o allowlist del proveedor), escaneo de
secretos y `npm audit` en CI, Dependabot activo en el repo.

## Escalabilidad y costes (modelo, no cotización)

Cuellos de botella esperados por orden: conexiones PostgreSQL, CPU de
Argon2id en login/registro, consultas de informes/dashboard sin paginar
si crecen los datos por empresa, y ancho de banda de la SPA. Sesiones en
BD: varias instancias son viables sin sticky sessions.

| Empresas | Instancias app | PostgreSQL | Notas |
|---|---|---|---|
| 10 | 1 pequeña | gestionado básico | Todo sobra; coste dominado por mínimos del proveedor |
| 100 | 1 | básico con PITR | Pool 10 suficiente |
| 500 | 1–2 | medio | Vigilar conexiones e índices; informes |
| 1.000 | 2 | medio/alto | PgBouncer a evaluar; alertas serias |
| 5.000 | 3+ | alto, posible réplica lectura | Revisar consultas y archivado |
| 10.000 | horizontal | alto + réplica | Equipo de operación necesario |

Coste mensual = fijos (app + PG + backups + monitorización) + variables
(correo por volumen, tráfico, almacenamiento). Coste por establecimiento
= coste mensual / empresas. Con referencia comercial de 49 €/mes por
establecimiento (plan Esencial; Profesional 79, Grupo 99), la
infraestructura debe mantenerse muy por debajo de ese ingreso por cliente;
**sin cotización de proveedor no se afirma ningún coste concreto ni
margen**. Pendiente: cotizar y rellenar esta tabla con precios fechados.

## Pruebas de carga (reales, locales)

Herramienta propia sin dependencias `scripts/load-test.mjs` (k6/autocannon
no instalados; no se instaló nada). Datos sintéticos, nunca producción.
Resultados S7 en esta VM: `/api/health` 1.000 peticiones, concurrencia 20,
0 errores, ~1.592 rps, P50 7,1 ms, P95 46 ms, P99 61,5 ms;
`/api/ready` (toca BD) 500 peticiones, 0 errores, ~1.085 rps, P50 8,9 ms,
P95 60,7 ms, P99 67,9 ms. Son límites de esta máquina de desarrollo, no
una promesa de producción. El job infra de CI repite una carga corta.

## Operación diaria

- Desplegar: PR con CI verde → workflow manual a staging → validar
  `/api/ready` y humo → producción con aprobación.
- Migraciones: copia previa, `npm run db:migrate`, verificar
  `db:status`; el servidor no migra solo y se niega a arrancar desfasado.
- Incidentes: ver procedimiento de brechas en `docs/PRIVACY.md`; para
  caída: readiness, logs JSON por `requestId`, estado del proveedor,
  rollback de imagen si el despliegue es la causa.
- Desastre: restaurar PITR/copia en entorno aislado, verificar con
  `restore-verify.sh`, apuntar `DATABASE_URL`, validar RLS y login.
- Dependencias: Dependabot + revisión semanal; Node fijado 22.18 en CI e
  imagen Docker.

## Pendiente de autorización de Mario

Contratar hosting/PG/correo/monitorización, dominio y TLS, secretos de
staging/producción en GitHub Environments, activar despliegue real,
cotizar costes con precios fechados, decidir visibilidad pública del repo.
