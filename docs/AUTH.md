# Autenticación y seguridad de cuentas (S3)

Registro público con verificación de correo, recuperación de contraseña, sesiones
con rotación, CSRF y límites persistentes. Sin Stripe ni facturación (eso es otra
fase) y sin tocar Kitchen/finanzas.

## Flujo

1. **Registro** (`POST /api/auth/register`): nombre, correo, contraseña y una de
   estas dos opciones, y solo una:
   - `companyName`: crea una empresa nueva y la cuenta es su **propietaria**.
   - `invitationToken`: se une a la empresa de la invitación con **el rol invitado**
     (el correo debe coincidir; cualquier `role` enviado por el cliente se ignora).
   - Sin empresa ni invitación no hay acceso. Correo duplicado → `409`.
   - La cuenta nace **sin verificar** y **sin sesión** (`201 {verificationRequired}`).
2. **Verificación**: correo con enlace `/#/verify-email?token=…` (24 h, un solo uso).
   En la base solo vive el SHA-256 del token (`auth_tokens`). Pedir otro enlace
   (`POST /api/auth/resend-verification`) invalida el anterior.
3. **Login** (`POST /api/auth/login`): si la contraseña es correcta pero el correo
   no está verificado → `403 {code: "email_unverified"}` (solo tras la contraseña
   correcta; con contraseña incorrecta el error es el genérico `401`). Al entrar,
   la sesión que trajera la petición se invalida (**rotación**).
4. **Recuperación**: `POST /api/auth/forgot-password` responde siempre lo mismo,
   exista o no la cuenta. El enlace `/#/reset-password?token=…` caduca en 1 h, es de
   un solo uso, y al usarlo se cierran **todas** las sesiones y se invalidan los
   demás enlaces de recuperación/verificación. Usarlo también verifica el correo
   (demuestra su control). Nunca se envían contraseñas por correo.
5. **Sesiones**: token aleatorio de 32 bytes; en BD solo su SHA-256. Caducidad por
   inactividad 12 h, absoluta 7 días. `POST /api/auth/logout-all` cierra todas;
   `GET /api/auth/sessions` las lista y `DELETE /api/auth/sessions/:id` revoca una
   propia (el id es el hash, nunca el token). Cambiar la propia contraseña
   (`POST /api/auth/password`) **rota** la sesión actual y cierra las demás.
   Cambiar rol, desactivar o restablecer la contraseña de otro usuario también
   cierra sus sesiones.
6. **Primer propietario** (`/api/auth/setup`) y altas hechas por un administrador
   nacen verificados, igual que los usuarios anteriores a S3 (migración).

## Contraseñas

- **Argon2id** (`argon2`), parámetros OWASP: `m=65536` (64 MiB), `t=3`, `p=4`,
  formato PHC con sal aleatoria. Mínimo 10 caracteres, máximo 200, sin contener el
  correo ni ser repetitiva.
- Los hashes **scrypt heredados** siguen verificando y se re-hashean a Argon2id de
  forma transparente tras un login correcto. Los parámetros de un hash almacenado
  se acotan al verificar (un hash manipulado no puede pedir memoria absurda).
- Usuario inexistente verifica contra un hash Argon2id de relleno (timing).

## Cookies y CSRF

- `brandium_session`: `HttpOnly`, `SameSite=Strict`, `Path=/`, `Max-Age`.
  `Secure` **siempre en producción** (`NODE_ENV=production`), aunque el socket
  local no sea TLS: se asume un proxy con HTTPS delante. Fuera de producción,
  `Secure` si la petición llegó por HTTPS (directa o `X-Forwarded-Proto: https`).
- `brandium_csrf`: legible por JS a propósito (double-submit), `SameSite=Strict`,
  misma regla `Secure`. Se emite al login/setup, al cambiar la contraseña y en
  `GET /api/auth/status` autenticado. Toda mutación autenticada exige la cabecera
  `x-csrf-token` igual a la cookie (comparación en tiempo constante); se suma a
  `SameSite=Strict` y a la comprobación de `Origin`. Sin cabecera → `403 {code:"csrf"}`.
- Ningún token se guarda en `localStorage`/`sessionStorage`. Los tokens de los
  enlaces de correo se retiran de la URL tras capturarlos (`history.replaceState`).

## Límites (rate-limit persistente)

Viven en `auth_events` (clave hasheada con SHA-256: no se guardan correos ni IPs en
claro), sobreviven a reinicios y valen para todas las instancias que compartan BD:

| Acción | Límite |
|---|---|
| Login fallido | 5 por correo+IP y 20 por IP en 15 min → `429` |
| Registro | 5/hora por correo+IP y 10/hora por IP → `429` |
| Reenvío de verificación | 3/hora por correo+IP y 10/hora por IP (respuesta genérica igual) |
| Recuperación | 3/hora por correo+IP y 10/hora por IP (respuesta genérica igual) |

Un login correcto limpia los fallos de ese correo+IP. Los eventos de más de 24 h se
purgan al registrar/reenviar/recuperar.

## Correo

Proveedor por variables de entorno (selección en `src/server/main.ts`):

```bash
MAIL_PROVIDER=resend            # resend | postmark | dev (dev solo fuera de producción)
MAIL_FROM="Brandium <hola@tu-dominio.es>"
RESEND_API_KEY=…                # si MAIL_PROVIDER=resend
POSTMARK_SERVER_TOKEN=…         # si MAIL_PROVIDER=postmark
APP_BASE_URL=https://app.tu-dominio.es   # base de los enlaces de los correos
```

- Resend y Postmark son implementaciones reales por HTTP (sin SDK), con texto y
  HTML. **Sin credenciales no se envía nada**: hay que crear la cuenta del proveedor,
  verificar el dominio (SPF/DKIM) y poner la clave por la vía segura habitual.
- `MAIL_PROVIDER=dev` escribe el correo completo en el log para desarrollo local.
  En producción **no puede activarse** (el arranque falla).
- En producción sin proveedor, el envío **falla de forma explícita y registrada**
  (sin filtrar el token en logs): el registro se crea pero el correo no sale, y la
  respuesta lo indica con `mailSent: false`. Configura el proveedor y pide reenvío.
- Una configuración inválida (proveedor desconocido, falta la clave o `MAIL_FROM`)
  impide arrancar: mejor fallar al desplegar que en silencio.

## Modelo de datos

- `users.email_verified_at` (nullable). Existentes → verificados con su alta.
- `auth_tokens(id, user_id, purpose, token_hash único, expires_at, used_at, created_at)`.
- `auth_events(key, at)` con índices `(key, at)` y `(at)`.
- Migraciones: PostgreSQL `0003_auth.sql`, SQLite esquema **v5**, memoria/demo
  equivalente. La importación SQLite→PostgreSQL no copia sesiones ni tokens de auth
  (tras migrar, todo el mundo entra de nuevo y pide enlaces nuevos si los necesita).
- **Sin RLS** en `auth_tokens`/`auth_events`, igual que `users`/`sessions`: son
  identidad global (un usuario puede pertenecer a varias empresas) y la
  verificación/recuperación ocurren antes de elegir empresa, así que no hay
  `tenant_id` que filtrar. No contienen datos de negocio; el acceso es por hash de
  token o clave hasheada con consultas parametrizadas. La RLS de las tablas de
  empresa (S2) no se toca.

## Permisos

Públicos solo: `status`, `setup`, `login`, `register`, `verify-email`,
`resend-verification`, `forgot-password`, `reset-password`. El resto exige sesión
y el permiso por rol de empresa de `src/server/permissions.ts`
(owner/admin/manager/employee), validado en el servidor en cada petición.

## Riesgos y límites conocidos

- **Sin proveedor de correo configurado no hay verificación ni recuperación
  reales** (ver arriba). Es el paso pendiente de credenciales, no de código.
- La IP sale del socket: detrás de un proxy, todos comparten IP salvo que el proxy
  sea el único que puede conectar y se configure la confianza en `X-Forwarded-For`
  (no se acepta esa cabecera sin más: sería falsificable). El límite por correo+IP
  sigue frenando el ataque dirigido a una cuenta.
- `X-Forwarded-Proto: https` se cree para marcar `Secure` fuera de producción;
  en producción `Secure` va siempre. No expongas el puerto de la app sin proxy.
- El double-submit CSRF no protege si un subdominio comprometido puede escribir
  cookies del dominio padre (cookie tossing). `SameSite=Strict` + `Origin` lo
  mitigan; no compartas dominio con aplicaciones no fiables.
- Las respuestas genéricas de reenvío/recuperación igualan el cuerpo, pero el
  tiempo puede variar si hay envío real de correo (canal lateral menor; el límite
  por hora lo acota).
- Registro sin transacción entre empresa/usuario/membresía (la interfaz de
  persistencia no expone una transacción de cuentas): un fallo a mitad puede dejar
  una empresa vacía sin miembros (invisible) o una invitación aún pendiente.
- No hay 2FA, ni login con terceros, ni purga de cuentas sin verificar antiguas.
- Argon2id con estos parámetros cuesta ~0,1 s y 64 MiB por verificación: el
  límite de login también protege la CPU/memoria frente a inundaciones.
