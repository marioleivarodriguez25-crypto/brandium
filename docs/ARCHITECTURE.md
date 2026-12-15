# Arquitectura actual de Brandium (estado al inicio de S0)

Documento descriptivo: refleja el código tal como está, sin cambios de S0. La propuesta de arquitectura SaaS
(Stripe) está en la auditoría técnica y **todavía no está implementada**. PostgreSQL (S1) y multi-tenant (S2, ver `docs/MULTITENANT.md`) sí.

## Visión general

Monolito por capas, sin dependencias de ejecución: Node ≥ 22.18 con TypeScript ejecutado por *type-stripping*
(sin compilar el servidor), `node:sqlite` como base de datos y un frontend en JavaScript con módulos ES, sin bundler.

```
Navegador (web/)  ──HTTP/JSON──▶  src/server (rutas, permisos, auditoría)
                                       │
                                  src/services (casos de uso, ServiceResult)
                                       │            ╲
                          src/shared (motor, validación)   src/data (Repository, AccountsStore)
                                                                 │
                                                       SQLite (node:sqlite)
```

## Capas y ubicación

| Capa | Ubicación | Responsabilidad |
|---|---|---|
| Motor | `src/shared/engine/` | Decimal BigInt (12 decimales), unidades, costes de cocina, compras, finanzas, reglas del asesor. Funciones puras, compartidas por servidor, navegador y demo. |
| Validación | `src/shared/validation*.ts` | Valida y normaliza la entrada; autoritativa en el servidor. |
| Tipos de cuentas | `src/shared/accounts.ts` | Roles, usuarios, sesiones, ajustes, auditoría. |
| Datos | `src/data/` | Interfaz `Repository` (asíncrona) y `AccountsStore`; implementación SQLite (`sqlite.ts`, `SCHEMA_VERSION = 5`); restauración de copias (`restore.ts`). |
| Servicios | `src/services/` | Lógica de negocio; devuelven `ServiceResult` con estados 400/401/403/404/409/429. |
| HTTP | `src/server/http.ts` | Tabla de rutas `add(método, ruta, manejador)` (59 rutas). Cadena: autenticar → rol requerido → ruta → auditoría. |
| Permisos | `src/server/permissions.ts` | `requiredRole(método, ruta)`: owner / manager / viewer. |
| Frontend | `web/` | `h()` construye el DOM; enrutado por hash; CSP estricta. `web/shared/` es JS **generado** desde `src/shared`. |
| Demo | `demo/` | Bundle esbuild de los servicios reales con un repositorio en memoria y `fetch` sustituido. Ver `demo/build.mjs`. |
| Esquema PostgreSQL | `src/data/postgres/migrations/` | Migraciones versionadas (S1). `db/schema.postgres.sql` es el borrador antiguo, sin uso. |
| Repositorio PostgreSQL | `src/data/postgres/` | `PostgresRepository`, pool, migraciones y configuración. Ver `docs/POSTGRES.md` y `docs/MULTITENANT.md` (S2: `tenant_id`, RLS + FORCE, roles por empresa). |
| Selección de almacenamiento | `src/data/factory.ts` | `BRANDIUM_DB=sqlite\|postgres`; explícito en producción. |

## Seguridad existente

Argon2id para contraseñas (scrypt heredado verifica y se re-hashea); registro con verificación de correo y
recuperación con tokens de un solo uso; sesiones en base de datos (se guarda el SHA-256 del token) con rotación;
cookie `HttpOnly` + `SameSite=Strict` (`Secure` siempre en producción); CSRF double-submit en mutaciones
autenticadas; caducidad por inactividad (12 h) y absoluta (7 d); límites persistentes en BD tras 5 intentos
fallidos; comprobación de `Origin` en escrituras; CSP restrictiva, `X-Frame-Options: DENY`, `nosniff`; auditoría con
triggers de inmutabilidad. Detalle en `docs/AUTH.md` (S3).

## Limitaciones conocidas (resumen; detalle en la auditoría)

Varias empresas por instalación (S2, `docs/MULTITENANT.md`); sin suscripciones ni integraciones; el correo real exige proveedor configurado (Resend/Postmark, S3); copia de seguridad = archivo SQLite completo solo con una empresa (con varias, infraestructura); IVA fijado a 0/4/10/21 %; Brandium AI es un
asistente de reglas, sin LLM; la demo no está verificada contra la implementación SQLite mediante pruebas de contrato.

## Archivos generados

`web/shared/` se genera con `npm run build` y **está versionado** para que `npm start` funcione sin pasos previos.
`npm run check:generated` (y la CI) comprueba que coincide con `src/shared` ignorando el estilo de comillas.
