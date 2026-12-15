# PostgreSQL en Brandium (S1 + S2)

Estado: implementado y verificado contra un **PostgreSQL 16 real** con un transporte de pruebas (`psql`). El controlador
`pg` está declarado pero **no se pudo instalar ni ejecutar en el entorno donde se desarrolló S1** (sin red): lo ejercita
por primera vez el job `postgres` de la CI. Ver «Qué está verificado y qué no».

## Dependencias
| Paquete | Versión | Uso |
|---|---|---|
| `pg` | 8.13.1 (exacta) | Controlador y pool de PostgreSQL. Es la única dependencia de ejecución. Se importa de forma dinámica, solo si `BRANDIUM_DB=postgres`: con SQLite no se carga. |

`package-lock.json` sigue pendiente (ver ADR-005); hasta generarlo, `npm ci` no es posible. El workflow «Generar package-lock» lo crea.

## Selección del almacenamiento
| Entorno | Almacenamiento | Cómo |
|---|---|---|
| Desarrollo | SQLite (fichero) | Por defecto fuera de producción; `DB_PATH` opcional |
| Pruebas | Memoria + SQLite + PostgreSQL | `tests/contract/*` (misma batería para los tres) |
| Demo | `MemoryRepository` | Bundle aparte (`demo/`), sin conexión a datos reales |
| Producción | PostgreSQL | `NODE_ENV=production` **exige** `BRANDIUM_DB` explícito |

`BRANDIUM_DB=sqlite|postgres` (`src/data/factory.ts`). Con valor no válido, o en producción sin indicarlo, el arranque falla.

## Variables de entorno (ninguna credencial en el código)
| Variable | Por defecto | Significado |
|---|---|---|
| `DATABASE_URL` | — | `postgresql://usuario@host:5432/base` (o `PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`, `PGDATABASE`) |
| `BRANDIUM_PG_POOL_MAX` | 10 | Máximo de conexiones del pool (1–200) |
| `BRANDIUM_PG_IDLE_MS` | 30000 | Cierre de conexiones inactivas |
| `BRANDIUM_PG_CONNECT_MS` | 5000 | Tiempo máximo para conectar |
| `BRANDIUM_PG_STATEMENT_MS` | 30000 | `statement_timeout` por sentencia |
| `BRANDIUM_PG_SSL` | disable | `disable`, `require` (cifra sin verificar el certificado) o `verify-full` (recomendado en producción) |

Recomendación: pasar la contraseña por `PGPASSWORD` (o el gestor de secretos del proveedor) en vez de dentro de la URL. Los
registros del arranque muestran la conexión con la contraseña oculta.

## Migraciones (`src/data/postgres/migrations/NNNN_nombre.sql`)
- Comandos: `npm run db:migrate` (aplica las pendientes) y `npm run db:status` (versión actual y pendientes).
- **El servidor nunca migra por su cuenta**: si faltan migraciones, no arranca y dice qué ejecutar. Así un despliegue no cambia el esquema sin que alguien lo decida.
- Tabla `schema_migrations(version, name, checksum, applied_at, execution_ms)`. Cada migración corre en **una transacción** junto con su registro: o se aplica entera o no deja rastro.
- `pg_advisory_lock` evita que dos procesos migren a la vez (probado con tres concurrentes).
- Se comprueba la **suma de control (sha256)** de las ya aplicadas: editar una migración aplicada falla. También falla una base con versiones que este código no conoce (aplicación más antigua) o con huecos.
- Los ficheros se numeran de forma consecutiva; el nombre mal formado o el hueco se rechazan.
- **Política de reversión:** solo hacia delante. No hay `down` automático porque deshacer una migración sobre datos reales puede destruirlos. Para corregir: nueva migración. Para volver atrás tras un despliegue fallido: restaurar la copia previa (`pg_dump`/copia del proveedor) hecha **antes** de migrar. Nunca se borran tablas ni datos en una migración sin que sea una decisión explícita y revisada.

## Esquema (0001_initial)
13 tablas: `suppliers`, `ingredients`, `recipes`, `recipe_lines`, `purchases`, `purchase_lines`, `ingredient_price_history`,
`inventory_movements`, `finance_entries`, `users`, `sessions`, `settings`, `audit_log` (+ `schema_migrations`).

Relaciones: `ingredients.supplier_id → suppliers` (RESTRICT) · `recipe_lines → recipes` (CASCADE) y `→ ingredients` (RESTRICT) ·
`purchases.supplier_id → suppliers` (RESTRICT) · `purchase_lines → purchases` (CASCADE) y `→ ingredients` (RESTRICT) ·
`ingredient_price_history → ingredients` (CASCADE) · `inventory_movements → ingredients` (RESTRICT), `→ purchases` ·
`sessions → users` (CASCADE).

Restricciones: únicos sin distinguir mayúsculas (`suppliers.name`, `users.email`); parciales para `idempotency_key` y para
`(supplier_id, document_number)` ignorando compras anuladas; `CHECK` para unidades, IVA (0/4/10/21), estados, merma, cantidades
positivas, longitudes (iguales a los límites de la validación). `inventory_movements` y `audit_log` son **inmutables** (trigger
que rechaza `UPDATE`/`DELETE`).

## Precisión financiera
- Importes, cantidades y porcentajes son `NUMERIC` **sin precisión ni escala**. El esquema antiguo (`NUMERIC(14,4)`) redondea a 4 decimales en silencio; el motor trabaja con 12. Se demuestra en `tests/postgres.test.ts`.
- Se leen siempre con `::text`: el texto que entra es el que sale (`'2.50'` sigue siendo `'2.50'`); nunca pasan por `number`.
- El motor (`Decimal`, reglas de IVA, merma, redondeo) **no se ha modificado**. `tests/equivalence.test.ts` ejecuta el mismo escenario completo (cocina, compras con IVA y descuentos, recepción, anulación, inventario, finanzas, 5 informes) con los tres repositorios y compara la salida: idéntica.
- Fechas: `DATE` para fechas de calendario; `TIMESTAMPTZ` para instantes, leídos en UTC con milisegundos.

## Seguridad y rendimiento
- Todas las consultas son **parametrizadas** (`$1…`); ningún valor se concatena en SQL. Los identificadores que no son UUID se tratan como «no existe» sin llegar a la base.
- Pool con límite, tiempo de conexión, inactividad y `statement_timeout`; `close()` espera a `pool.end()`; el servidor cierra el pool al parar.
- Transacciones con conexión dedicada (`AsyncLocalStorage`), re-entrantes, con `ROLLBACK` ante cualquier error; si el `ROLLBACK` falla la conexión se destruye en vez de devolverse al pool.
- Las transacciones de nivel superior se serializan con `pg_advisory_xact_lock` (igual que `BEGIN IMMEDIATE` en SQLite, también entre procesos).
- Índices: proveedor/fecha en compras, proveedor en ingredientes, claves de idempotencia, correo. Revisar con `EXPLAIN` cuando haya volumen real.
- Pendiente consciente: lecturas que cargan listas completas (`listIngredients`, `listPurchases`…), igual que en SQLite; paginarlas es trabajo de S5/S6, no de S1.

## Copias de seguridad
Con PostgreSQL la aplicación **no** genera ni restaura copias (`ManagedBackupService`): lo hace la infraestructura (`pg_dump` o copias gestionadas del proveedor). `GET /api/backup` responde 409 y la pantalla de ajustes indica que no está disponible. Restaurar una copia de SQLite en PostgreSQL no está implementado (no hay importador).

## Preparado para S2 (sin implementarlo)
Sin `tenant_id` ni RLS. Todas las claves, únicos e índices admiten añadir `tenant_id` como primera columna; el candado de transacción
(`TX_LOCK_KEY`) pasaría a ser por empresa; la capa de consultas está concentrada en `src/data/postgres/repository.ts`.

## Qué está verificado y qué no
| Elemento | Verificado contra |
|---|---|
| Esquema, migraciones (vacío, idempotencia, concurrencia, fallo, suma de control), restricciones, triggers, transacciones, SQL de todo el repositorio, persistencia tras reconectar, precisión | **PostgreSQL 16.15 real**, transporte `psql` (`tests/helpers/psqlPool.ts`) |
| Controlador `pg` (conversión de tipos, pool, `release(true)`, SSL, `statement_timeout`) y `package-lock.json` | **No verificado aquí**; lo ejecuta el job `postgres` de la CI (`BRANDIUM_TEST_TRANSPORT=pg`) |
| Arranque del servidor contra PostgreSQL (`main.ts`) con `pg` real | **No verificado aquí**; paso «Migrar y arrancar» del mismo job. La factoría sí se probó con el transporte `psql` |
| Rutas HTTP con PostgreSQL | Los servicios sí (equivalencia); la capa HTTP no se ejecutó con PostgreSQL |

El transporte `psql` aplica los parámetros con `PREPARE/EXECUTE`, y devuelve texto: no prueba las conversiones de `pg`. El código del repositorio lee todo como texto precisamente para no depender de ellas.

## Pruebas
```
# SQLite + Memoria (sin servidor)
npm test
# Con PostgreSQL real
BRANDIUM_TEST_DATABASE_URL=postgresql://usuario@host:5432/postgres REQUIRE_POSTGRES=1 npm test
```
Cada suite crea y borra su propia base `brandium_test_<hex>`; nunca toca otras. `BRANDIUM_TEST_TRANSPORT=pg|psql` fuerza el transporte
(por defecto `pg` si está instalado, si no `psql`). Con `REQUIRE_POSTGRES=1` la ausencia de la URL es un error, no una omisión.

`db/schema.postgres.sql` es el borrador antiguo (sin usar); la fuente de verdad son las migraciones.


## Multi-tenant (S2)

La migración `0002_multitenant.sql` añade empresas (`tenants`), membresías, invitaciones, `tenant_id` en todas
las tablas de negocio, FK compuestas y **RLS + FORCE RLS** con contexto por transacción. La aplicación debe
conectar con un usuario sin superusuario ni `BYPASSRLS` que herede del rol `brandium_app` creado por la
migración; en producción el arranque se niega si el rol puede saltarse la RLS. Importación desde SQLite:
`npm run db:import-sqlite -- /ruta/brandium.db` (idempotente, una transacción). Detalle en `docs/MULTITENANT.md`.
