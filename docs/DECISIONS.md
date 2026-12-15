# Decisiones técnicas (ADR)

Formato: contexto → decisión → consecuencias. Las decisiones SaaS de la auditoría (PostgreSQL, RLS, Fastify, Stripe…)
**no** están tomadas aquí: se registrarán en la fase que las implemente.

## ADR-001 · Servidor sin dependencias de ejecución (heredada)
**Contexto:** el entorno original no permitía instalar paquetes. **Decisión:** `node:http`, `node:sqlite`, TypeScript por
*type-stripping*. **Consecuencias:** arranque simple y superficie de dependencias mínima; `node:sqlite` es experimental.
Se mantiene en S0 y se revisará con PostgreSQL (S1) y Fastify (S5).

## ADR-002 · Rama `main` y copia original recuperable (S0)
**Decisión:** el proyecto no estaba bajo Git. Se hizo una copia `backups/brandium-original-2026-12-09.tar.gz` (fuera del
repositorio) y un primer commit idéntico al original en `main`, con la etiqueta `pre-saas-original`. S0 se desarrolla en
`feat/s0-ci-docs`. **Consecuencia:** se puede volver al estado original con `git checkout pre-saas-original`.

## ADR-003 · `web/shared` generado pero versionado (S0)
**Contexto:** el frontend importa JS compilado de `src/shared`; `npm start` lo regenera. **Decisión:** mantenerlo versionado
(no se elimina nada) y añadir `check:generated`, que compara ignorando comillas porque TypeScript 6 emite comillas dobles y
los archivos originales usan simples. **Consecuencias:** `npm run build` con TS 6 produce un diff solo de comillas.
Pendiente (S5): empaquetar el frontend con esbuild y dejar de versionar el generado.

## ADR-004 · Demo: esbuild como dependencia normal (S0, revisada)
**Contexto:** `demo/build.mjs` importaba esbuild desde `/opt/npm-tools/...`, una ruta del entorno de desarrollo original.
Primero se enlazó esa ruta desde la CI; después se sustituyó por `await import(process.env.ESBUILD_PATH ?? 'esbuild')`.
**Decisión:** esbuild se resuelve como paquete npm (devDependency) y `ESBUILD_PATH` permite otra ubicación.
**Consecuencias:** el único cambio en `demo/` es esa línea de herramientas de construcción; el resultado del build es
byte a byte idéntico al original (comprobado con `diff -r`). La CI ya no depende de rutas de la máquina.

## ADR-005 · Dependencias de desarrollo con versión exacta (S0)
**Decisión:** `typescript 6.0.3`, `@types/node 26.6.3`, `esbuild 0.28.2`, las versiones con las que se verificó el proyecto.
Nota: `@types/node` 26 describe una versión de Node más nueva que la mínima soportada (22.18); es lo que se ha verificado.
**Pendiente:** generar y versionar `package-lock.json` (la CI usa `npm ci`, que lo exige).

## ADR-006 · Escaneo de secretos propio y mínimo (S0)
**Decisión:** script sin dependencias que revisa `git ls-files`, más Dependabot y *dependency review*. **Consecuencias:** no
detecta secretos en el historial ni formatos no cubiertos; se sustituirá o complementará con un escáner dedicado en S7.

## ADR-007 · No hay reorganización en monorepo ni extracción de paquetes (S0)
Ninguna extracción es imprescindible para CI y documentación. Se pospone a las fases siguientes según la auditoría.

## ADR-008 · PostgreSQL con la misma interfaz Repository (S1)
**Decisión:** `PostgresRepository` implementa `Repository` + `AccountsStore` sin cambiar los servicios. El contrato pasa de
`close(): void` a `void | Promise<void>`. **Alternativas descartadas:** ORM (oculta el SQL y la precisión); reescribir servicios.

## ADR-009 · NUMERIC sin escala y lectura como texto (S1)
**Contexto:** `db/schema.postgres.sql` usaba NUMERIC(14,4)/(18,6), que redondea y rellena en silencio. **Decisión:** `NUMERIC` sin
escala + CHECKs, lectura `::text`. El motor de decimales no cambia. **Consecuencia:** el dato que sale es el que entró.

## ADR-010 · Migraciones propias, solo hacia delante (S1)
**Decisión:** ejecutor mínimo (SQL numerado, suma de control, candado asesor, una transacción por migración) en vez de una
herramienta externa; sin `down`. El servidor no migra al arrancar. **Motivo:** no añadir dependencias, control total del orden
y de la seguridad; revertir datos reales automáticamente es más peligroso que restaurar una copia.

## ADR-011 · Transacciones serializadas con candado asesor (S1)
**Decisión:** `pg_advisory_xact_lock` al inicio de cada transacción de nivel superior, para conservar la semántica de SQLite
(`BEGIN IMMEDIATE`) que los servicios asumen. **Consecuencia:** menor concurrencia de escritura que el máximo posible en PostgreSQL;
en S2 la clave será por empresa. Optimizarlo exige revisar los servicios, no se hace en S1.

## ADR-012 · Selección explícita del almacenamiento y copias gestionadas (S1)
**Decisión:** `BRANDIUM_DB`, obligatorio en producción. Con PostgreSQL las copias son de infraestructura. La demo sigue con memoria.

## ADR-013 · Contrato común y equivalencia (S1)
**Decisión:** una batería (`tests/contract`) para Memoria, SQLite y PostgreSQL, y una prueba de equivalencia de servicios.
Las restricciones `CHECK` a nivel de base solo existen en PostgreSQL (SQLite/Memoria las dejan a la validación); se prueban aparte.
`MemoryRepository` (demo) se alineó con SQLite en claves ajenas (proveedor con ingredientes, líneas, histórico, movimientos, sesiones).

## ADR-014 · Node mínimo 22.18 (S1)
**Contexto:** los scripts ejecutan `.ts` directamente (type-stripping) sin `--experimental-strip-types`. En Node 22.13 ese flag es
obligatorio; solo desde la 22.18 viene activado por defecto. La CI con 22.13 habría fallado al ejecutar cualquier `.ts`.
**Decisión:** `engines.node >=22.18` y CI con 22.18; `node:sqlite` (sin flag desde 22.13) queda cubierto. **Consecuencia:** sube el mínimo
respecto al proyecto original (22.13); se prefirió a añadir el flag a cada script y comando.

## ADR-015 · Multi-tenant compartido con RLS (S2)
**Decisión:** shared database/shared schema con `tenant_id` en todas las tablas de empresa, `tenants`/`memberships`/`invitations`,
FK compuestas `(tenant_id, …)`, RLS + FORCE RLS con contexto por transacción (`set_config('app.tenant_id', …, true)`) y usuario de
aplicación sin `BYPASSRLS` (el arranque en producción lo exige). Roles por empresa: owner/admin/manager/employee con permisos
explícitos. Los datos previos viven en la empresa histórica. El candado asesor de ADR-011 pasa a ser por empresa.
**Consecuencia:** el aislamiento no depende solo del código: aunque una consulta olvide el filtro, la RLS y las FK compuestas
impiden leer o relacionar datos de otra empresa. SQLite y la demo aplican el mismo modelo sin RLS (consultas por `tenant_id`).
Detalle completo en `docs/MULTITENANT.md`.

## ADR-016 · Autenticación propia con Argon2id y correo transaccional (S3)
**Contexto:** había login del primer propietario con scrypt y bloqueo en memoria, pero no registro público,
verificación ni recuperación. **Decisión:** autenticación propia sin proveedor de identidad externo: Argon2id
(m=65536, t=3, p=4, OWASP) con verificación compatible de scrypt y re-hash transparente; tokens de correo de un
solo uso guardados como SHA-256 (verificación 24 h, recuperación 1 h); límites persistentes en `auth_events`
con claves hasheadas; CSRF double-submit además de SameSite=Strict y Origin; rotación de sesión al entrar y al
cambiar la contraseña; correo por HTTP con Resend o Postmark según entorno, modo `dev` prohibido en producción
y fallo explícito si en producción no hay proveedor. `auth_tokens`/`auth_events` sin RLS, como `users`/`sessions`
(identidad global previa a elegir empresa). **Consecuencia:** el registro solo da acceso creando empresa propia
o con invitación (rol invitado, sin escalada) y tras verificar el correo; enviar correo real exige credenciales
del proveedor y dominio verificado, pendientes de configurar. Detalle en `docs/AUTH.md`.

## ADR-017 · Stripe Billing en modo test con entitlement centralizado (S4)
**Contexto:** S1-S3 dejaron PostgreSQL, multi-tenant con RLS y autenticación completa; faltaba cobrar
suscripciones sin tocar Kitchen ni el motor financiero. **Decisión:** Stripe Billing con el SDK oficial
de npm tras un puerto propio (`src/billing/stripeClient.ts`, import perezoso para no empaquetarlo en la
demo), configuración solo por entorno y **solo modo test** (clave de producción = no arranca; sin claves
no se cobra ni se bloquea nada). Planes 49/79/99 € sin IVA centralizados en `src/shared/billing.ts`
(Profesional a empujar; Grupo en lista de espera; funcionalidades inexistentes como entitlements
«próximamente»). Stripe es la fuente de verdad; la BD guarda la representación sincronizada por webhooks
firmados e idempotentes (migración 0004 con RLS + FORCE, SQLite v6, memoria para la demo). El pago nunca
se confirma por la URL de éxito. Entitlement centralizado por estado con gracia configurable y margen
anti-retraso de sincronización; límites de usuarios/locales en servidor solo con `BILLING_ENFORCE=1`.
**Consecuencia:** sin claves de Stripe (ni de test) en el entorno, la integración se probó con dobles y
firma real de la librería, no contra Stripe Test Mode; faltan cuenta, precios test y webhooks reales
(pasos en `docs/BILLING.md`). Activar cobros reales exige decisión expresa, claves de producción y
facturación legal con IVA, fuera de S4.

## ADR-018 · Centro de privacidad técnico y borradores legales (S6)
**Contexto:** S1-S5 dejaron datos personales de cuenta, empresa, proveedores/contactos y facturación
sin inventario formal, textos legales ni mecanismos de derechos/exportación/eliminación. **Decisión:**
implementar la parte técnica sin declarar cumplimiento legal: documentos versionados servidos desde
código y en `docs/legal/` como borradores con marcadores `[PENDIENTE:...]` (sin inventar identidad
legal, garantías ni contratos); aceptación registrada por usuario/empresa/documento/versión/fecha/
método/evidencia separando contractual/consentimiento/acuse e idempotente por versión; solicitudes de
derechos con plazo orientativo de un mes, responsable, resolución y eventos; cookies auditadas (solo
técnicas de sesión/CSRF: sin banner innecesario, preferencias registradas con lo no esencial rechazado
por defecto y nada no esencial activado sin consentimiento); incidentes internos con plazo de 72 h;
exportación JSON/ZIP/CSV de la empresa activa solo owner/admin y sin secretos; eliminación solo owner
con nombre exacto y contraseña que suspende y registra la supresión sin borrar registros con
retención legal ni prometer purga inmediata de copias. Persistencia con RLS + FORCE (migración 0006),
SQLite v8 y memoria de demo; permisos `privacy:manage`/`privacy:export`. **Consecuencia:** el
cumplimiento RGPD sigue pendiente de identidad legal completa, proveedores contratados con DPA,
plazos de conservación aprobados, decisión DPO/EIPD y revisión jurídica de los cuatro textos
(detalle y listas A-D en `docs/PRIVACY.md`).

## ADR-019 · Beta privada: feedback por empresa y activación medible (S8)
**Contexto:** antes de una beta con establecimientos reales hace falta recoger feedback clasificado
y saber si un piloto usa Brandium de verdad, sin analítica externa con datos financieros y sin
inventar un panel comercial global. **Decisión:** feedback persistente dentro del tenant
(migración 0007 con RLS + FORCE, SQLite v9, memoria de demo) con tipo/prioridad/módulo/estado/
satisfacción; cada miembro ve el suyo y propietario/admin (`beta:manage`) gestionan el de su
empresa; métricas internas por empresa calculadas de datos existentes y «establecimiento
activado» definido de forma medible (onboarding completo, ≥5 ingredientes, ≥3 recetas con precio,
≥1 proveedor o compra, ≥1 apunte financiero y actividad en ≥2 días en 14 días). El registro
comercial de prospectos y las métricas globales quedan fuera de la app hasta que exista un rol de
plataforma; programa, soporte, checklist y materiales comerciales viven en `docs/BETA.md` y
`docs/COMERCIAL.md`, preparados y sin enviar. **Consecuencia:** S8 recomienda NO LISTO PARA BETA
con establecimientos reales hasta hosting/dominio/HTTPS, correo real, Stripe test validado,
revisión legal, datos de empresa y decisión sobre el repositorio público; no se contacta con
locales ni se activan pagos sin autorización expresa.
