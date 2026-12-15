# Política de cookies de Brandium

> **BORRADOR pendiente de revisión y aprobación jurídica — no constituye cumplimiento legal definitivo.**
>
> Versión documental: `2026-12-15-borrador-1`. Describe las cookies y el almacenamiento local que usa hoy la aplicación. Debe revisarse de nuevo si se añade cualquier herramienta de analítica, publicidad, soporte o terceros, o si cambia el dominio o el proveedor de pagos.

## 1. Resumen en claro

Brandium usa **solo cookies técnicas necesarias** para que la sesión funcione y para protegerla frente a ataques CSRF. **No usa cookies de analítica, publicidad, redes sociales ni seguimiento**, y no elabora perfiles con cookies.

Por eso, con el diseño actual no se pide consentimiento para cookies no esenciales: no las hay. Si en el futuro se quisieran añadir, no se activarían antes de obtener un consentimiento válido y de actualizar esta política, con opción de rechazarlas tan fácil como aceptarlas.

## 2. Cookies que usa Brandium

| Nombre | Tipo | Finalidad | Duración | Atributos |
|---|---|---|---|---|
| `brandium_session` | Técnica necesaria, propia | Mantener la sesión iniciada. Contiene el token de sesión; en la base de datos solo se guarda su hash SHA-256. | Sesión con caducidad por inactividad de 12 horas y máxima de 7 días; se invalida al cerrar sesión, cambiar la contraseña o revocar la sesión | `HttpOnly` (no accesible desde JavaScript), `SameSite=Strict`, `Path=/`, `Secure` siempre en producción |
| `brandium_csrf` | Técnica necesaria, propia | Protección CSRF mediante double-submit: el navegador envía su valor en la cabecera `x-csrf-token` en las operaciones que modifican datos, y el servidor lo compara en tiempo constante. Es legible por JavaScript a propósito para poder enviar esa cabecera. | 12 horas; se reemite con la sesión (al iniciar sesión, al cambiar la contraseña y al consultar el estado autenticado) | `SameSite=Strict`, `Path=/`, `Secure` siempre en producción |

Sin estas cookies no es posible mantener la sesión ni proteger las operaciones autenticadas, por lo que no pueden desactivarse desde un panel de preferencias sin dejar de usar la aplicación. Sí pueden borrarse desde el navegador, lo que cerrará la sesión.

## 3. Almacenamiento local que no es cookie

| Mecanismo | Finalidad | Duración |
|---|---|---|
| `sessionStorage` (`brandium:notice` y avisos de sesión) | Avisos transitorios de interfaz en la pestaña, por ejemplo «tu sesión ha terminado» o no repetir un aviso ya mostrado en esa pestaña | Hasta cerrar la pestaña |

No se guardan tokens de sesión ni de correo en `localStorage` ni en `sessionStorage`. Este almacenamiento no sirve para seguimiento ni se comparte con terceros.

## 4. Cookies de terceros

La aplicación Brandium no carga scripts de analítica ni publicidad de terceros. Cuando el usuario accede a páginas externas enlazadas desde el servicio —por ejemplo, el Checkout o el portal de cliente del proveedor de pagos (Stripe) cuando los cobros reales estén activados—, esos sitios pueden usar sus propias cookies bajo sus propias políticas. A fecha de este borrador, Stripe está solo en modo test y sin cobros reales. [PENDIENTE: al activar pagos reales, enlazar la política de cookies/privacidad del proveedor y comprobar si alguna cookie de tercero se instala desde el dominio de Brandium.]

## 5. Preferencias y cómo gestionar las cookies

- Panel de preferencias: si la aplicación ofrece un panel de preferencias de cookies, las categorías no esenciales (preferencias, analítica y publicidad) estarán rechazadas por defecto y no tendrán efecto mientras no existan cookies de esas categorías. Registrar una preferencia no activa ninguna cookie no esencial por sí solo.
- Navegador: cada navegador permite ver, bloquear y borrar cookies y datos de sitios. Bloquear las cookies técnicas de Brandium impedirá iniciar o mantener la sesión.
- [PENDIENTE: enlaces a las instrucciones de los navegadores principales si se decide incluirlos en la versión pública.]

## 6. Responsable y contacto

Responsable: [PENDIENTE: razón social o nombre y apellidos del titular de Brandium], NIF/CIF [PENDIENTE: NIF/CIF], domicilio [PENDIENTE: domicilio]. Contacto de privacidad: [PENDIENTE: correo de privacidad].

El tratamiento de datos personales relacionado se describe en la [Política de privacidad](POLITICA_PRIVACIDAD.md).

## 7. Cambios en esta política

Si se añaden, retiran o modifican cookies o almacenamiento local, esta política se actualizará con nueva versión y fecha antes o en el momento del cambio. Ninguna cookie no esencial se instalará antes de que exista base jurídica válida para ello y, cuando se requiera consentimiento, antes de obtenerlo.

---

*Documento interno en borrador, alineado con la auditoría de cookies de `docs/PRIVACY.md`. Antes de publicarlo deben completarse los marcadores y validarse jurídicamente.*
