# Multi-tenant en Brandium (S2)

Estado: implementado en la rama `feat/s2-multitenant` y verificado con tests sobre SQLite, HTTP y
**PostgreSQL real** (incluido un usuario de aplicación sin privilegios, para que la RLS se ejercite
de verdad). Pendiente de revisión: no está fusionado a `main`.

## Modelo

- **Shared database / shared schema**: una sola base PostgreSQL; cada fila de empresa lleva
  `tenant_id`. No hay una base ni un esquema por empresa.
- Tablas nuevas (migración `0002_multitenant.sql`):
  - `tenants` — empresa: UUID, nombre comercial, razón social opcional, estado
    (`active`/`suspended`), configuración propia (JSONB), fechas.
  - `memberships` — qué usuario pertenece a qué empresa y con qué rol. Un usuario puede
    pertenecer a varias empresas.
  - `invitations` — invitación por correo con rol, caducidad de 7 días y solo el **hash**
    del token en la base; el token en claro se muestra una vez a quien invita.
  - `users` se reutiliza tal cual (identidad global); `sessions.active_tenant_id` guarda la
    empresa activa de la sesión.
- Los datos anteriores a S2 se asignan a la **empresa histórica**
  (`00000000-0000-4000-8000-000000000001`), con el nombre que hubiera en los ajustes
  (`businessName`) o «Empresa principal». Las membresías se crean desde los usuarios
  existentes: `viewer` → `employee`, `manager` → `manager`, `owner` → `owner`.

## Aislamiento (la parte importante)

Capas, de fuera hacia dentro; si una falla, las demás siguen protegiendo:

1. **Servidor**: en cada petición se revalida la empresa activa contra las membresías del
   usuario autenticado. El `tenant_id` del cliente nunca se acepta sin comprobar: cambiar de
   empresa exige membresía (`POST /api/tenants/switch`), y una empresa suspendida bloquea
   todo salvo consultar/cambiar de empresa y cerrar sesión.
2. **Contexto centralizado** `{ tenantId, userId, role }` (`src/tenancy/context.ts`,
   AsyncLocalStorage) acompaña a todas las operaciones de datos de empresa. Al servir
   peticiones con cuentas se activa el **modo estricto**: sin contexto explícito, el acceso
   a datos de empresa lanza error en vez de caer en una empresa por defecto.
3. **Repositorios**: todas las consultas de empresa filtran por `tenant_id` (SQLite, memoria
   y PostgreSQL). Un id de otra empresa devuelve «no encontrado», sin revelar que existe.
4. **PostgreSQL RLS + FORCE ROW LEVEL SECURITY** en todas las tablas de empresa
   (`suppliers`, `ingredients`, `recipes`, `recipe_lines`, `purchases`, `purchase_lines`,
   `ingredient_price_history`, `inventory_movements`, `finance_entries`, `settings`,
   `audit_log`) y en `tenants`, `memberships`, `invitations`, con políticas separadas de
   SELECT/INSERT/UPDATE/DELETE. El contexto se fija por transacción con
   `set_config('app.tenant_id', $1, true)` (local a la transacción: no se filtra a otra
   petición que reutilice la conexión). Sin contexto, no se ve ni se puede insertar nada.
5. **Integridad**: claves foráneas compuestas `(tenant_id, …)` — una línea de receta no
   puede apuntar a un ingrediente de otra empresa ni saltándose la aplicación —, índices
   por `tenant_id` y unicidades redefinidas por empresa (nombre de proveedor, claves de
   idempotencia, documento de compra).

`users`, `sessions` y `schema_migrations` no llevan RLS a propósito: son identidad y control
global, y la autenticación ocurre antes de elegir empresa. No contienen datos de negocio.

### Usuario de base de datos de la aplicación

La RLS **no protege** si la aplicación conecta como superusuario o con `BYPASSRLS`: ese rol
se salta las políticas aunque exista `FORCE`. Por eso:

- La migración crea el rol de grupo `brandium_app` (`NOLOGIN`, `NOBYPASSRLS`) con permisos
  DML sobre las tablas.
- Hay que crear un usuario de login propio que herede de él, por ejemplo:

  ```sql
  CREATE ROLE brandium_login LOGIN PASSWORD '<secreto>' NOBYPASSRLS INHERIT;
  GRANT brandium_app TO brandium_login;
  ```

  y conectar la aplicación con ese usuario. Las migraciones y la importación se ejecutan con
  el usuario propietario/administrador, no con el de aplicación.
- Al arrancar con PostgreSQL, Brandium comprueba el rol de conexión: en producción se niega
  a arrancar si es superusuario o tiene `BYPASSRLS`; en desarrollo avisa por consola.

## Roles y permisos por empresa

| Rol | Puede |
|---|---|
| `owner` (propietario) | Todo en su empresa: datos, ajustes, miembros e invitaciones, actividad, copias, renombrar/suspender la empresa |
| `admin` (administrador) | Datos, ajustes, actividad y miembros gestores/empleados; no copias, no propietarios ni otros administradores |
| `manager` (gestor) | Crear/editar/borrar datos de cocina, inventario, compras y finanzas |
| `employee` (empleado) | Solo lectura (incluye Brandium AI, comparador e informes) |

Permisos explícitos en `src/shared/tenancy.ts` (`business:read/write`, `settings:write`,
`members:read/write`, `audit:read`, `tenant:admin`) y tabla ruta→permiso en
`src/server/permissions.ts`: lo desconocido exige escritura si modifica y lectura si solo
lee, para que una ruta nueva no quede abierta por olvido. Siempre debe quedar al menos un
propietario activo por empresa.

## Interfaz

- La empresa activa se ve en la barra lateral, con selector si el usuario pertenece a varias.
- Configuración → **Empresa y miembros**: empresa activa, cambiar de empresa, crear otra
  empresa (quedas como propietario), miembros con su rol, invitar por correo (código de un
  solo uso, 7 días), revocar invitaciones y aceptar una invitación recibida.
- Usuarios y permisos muestra los cuatro roles de empresa. Diseño intacto
  (`#101820`, `#00D6A3`, Inter).

## Migraciones y reversión

- PostgreSQL: `0002_multitenant.sql` es aditiva y rellena la empresa histórica; se aplica en
  una transacción como el resto (`npm run db:migrate`). El servidor sigue sin migrar solo.
- SQLite: esquema v4 con la misma idea (tablas nuevas + `tenant_id` con la empresa histórica
  por defecto). SQLite no tiene RLS: el aislamiento lo dan las consultas del repositorio.
  La autoridad de aislamiento en producción es PostgreSQL.
- **Reversión**: `docs/rollback/0002_multitenant_down.sql` deshace la migración, pero solo es
  segura con **una sola empresa** y sin datos multi-empresa que conservar: al quitar
  `tenant_id` se pierde qué fila era de quién. No se ejecuta automáticamente; es una
  herramienta manual de emergencia con copia previa.

## Importación SQLite → PostgreSQL

```bash
npm run db:import-sqlite -- /ruta/a/brandium.db   # con la conexión PG de administración
```

- La base origen no se toca: se copia a un temporal y la copia se migra al esquema actual
  (los datos históricos quedan en la empresa histórica).
- Todo en **una transacción** con `pg_advisory_xact_lock` (solo la importación se serializa
  así; la operación normal no usa candados globales, solo uno por empresa al escribir).
- **Idempotente**: inserta conservando ids con `ON CONFLICT DO NOTHING`; repetirla no
  duplica. El historial de precios y el registro de actividad se deduplican por contenido.
- Las relaciones se conservan porque los ids no cambian; las FK compuestas las validan.
- Las **sesiones no se importan**: tras migrar, todo el mundo inicia sesión de nuevo.
- Imprime por tabla: leídas / insertadas / ya existían.

## Copias de seguridad con varias empresas

La copia SQLite es de la base entera: con más de una empresa, descargarla o restaurarla desde
una empresa expondría datos de las demás, así que se bloquea y pasa a ser tarea de
infraestructura (como ya ocurría con PostgreSQL: `pg_dump`/copias del proveedor).

## Tests

- `tests/multitenant.test.ts` — SQLite + HTTP: dos empresas no se leen/editan/borran entre
  sí (ids manipulados → 404), sin membresía no se cambia de empresa, empleado no hace
  operaciones de propietario, límites del administrador, invitación solo para el correo
  invitado, retirar un miembro corta el acceso, modo estricto sin contexto falla seguro,
  contextos concurrentes no se mezclan, copia bloqueada con varias empresas.
- `tests/multitenant.postgres.test.ts` — PostgreSQL real con usuario de aplicación sin
  privilegios: RLS+FORCE y políticas en todas las tablas, lectura cruzada imposible por
  repositorio y por SQL directo (sin contexto no se ve nada; insertar a nombre de otra
  empresa lo rechaza la RLS), FK compuestas, transacciones concurrentes e importación
  SQLite→PostgreSQL idempotente. Corre en el job `postgres` de la CI.

## Límites conocidos / fuera de S2

- Sin Stripe, sin facturación y sin sistema completo de autenticación (registro público,
  recuperación por correo): la invitación exige que la persona ya tenga cuenta con ese correo.
- La demo en el navegador usa un shim de `AsyncLocalStorage` de un solo usuario; el
  aislamiento concurrente real es el del servidor con Node.
- Suspender una empresa bloquea el acceso de sus miembros a esa empresa; no borra datos.
