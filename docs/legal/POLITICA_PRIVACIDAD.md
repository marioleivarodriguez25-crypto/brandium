# Política de privacidad de Brandium

> **BORRADOR pendiente de revisión y aprobación jurídica — no constituye cumplimiento legal definitivo.**
>
> Versión documental: `2026-12-15-borrador-1`. Este texto describe el funcionamiento real conocido de Brandium en la fecha de redacción y no debe publicarse como política definitiva hasta completar los marcadores `[PENDIENTE: ...]`, contratar y verificar a los proveedores de producción y obtener validación jurídica.

## 1. Quién es responsable de qué

Brandium es una aplicación SaaS de gestión financiera y de costes para negocios de hostelería. En materia de protección de datos interviene con dos papeles distintos, y conviene no confundirlos:

- **Responsable del tratamiento** respecto de los datos que necesita para crear y gestionar cuentas de usuario, prestar y facturar la suscripción, proteger el servicio y cumplir sus obligaciones legales.
- **Encargado del tratamiento** respecto de los datos que cada restaurante o empresa cliente introduce en su espacio de trabajo (por ejemplo, contactos de proveedores o datos de su personal que decida registrar). En ese caso, la empresa cliente es la responsable y Brandium solo trata esos datos siguiendo sus instrucciones, conforme al [Contrato de encargado del tratamiento](CONTRATO_ENCARGADO_TRATAMIENTO.md).

### Identidad del responsable

- Titular: [PENDIENTE: razón social o nombre y apellidos del titular de Brandium]
- NIF/CIF: [PENDIENTE: NIF/CIF]
- Domicilio: [PENDIENTE: domicilio a efectos de notificaciones]
- Correo de contacto general: [PENDIENTE: correo de contacto]
- Correo de privacidad: [PENDIENTE: correo específico de privacidad]
- Delegado de Protección de Datos (DPO): [PENDIENTE: confirmar si procede designar DPO conforme a los arts. 37-39 RGPD y 34-36 LOPDGDD; en su caso, identidad y datos de contacto]

Hasta que estos datos estén completos y validados, esta política no está lista para su publicación definitiva.

## 2. Qué datos tratamos como responsable, para qué y con qué base jurídica

| Datos | Finalidad | Base jurídica orientativa* |
|---|---|---|
| Nombre, correo electrónico y contraseña (guardada solo como hash Argon2id; nunca en claro) | Crear la cuenta, verificar el correo, iniciar sesión, recuperar la contraseña y gestionar el perfil | Ejecución del contrato (art. 6.1.b RGPD) y medidas precontractuales |
| Sesiones (en la base de datos solo el hash SHA-256 del token), empresa activa y rol (owner/admin/manager/employee) | Mantener la sesión, aplicar permisos por empresa y proteger la cuenta | Ejecución del contrato; interés legítimo en la seguridad (art. 6.1.f) |
| Tokens de verificación de correo (24 h) y de recuperación de contraseña (1 h), guardados solo como hash SHA-256 y de un solo uso | Verificar la titularidad del correo y restablecer la contraseña | Ejecución del contrato; seguridad de la cuenta |
| Invitaciones a empresas: correo invitado, rol ofrecido, caducidad (7 días) y hash del token | Permitir que una empresa invite a su personal o colaboradores | Ejecución del contrato con la empresa que invita; interés legítimo de esa empresa |
| Registros de seguridad: eventos de autenticación con claves hasheadas (sin correo ni IP en claro en `auth_events`), auditoría de actividad y dirección IP tratada en memoria para límites antiabuso; en el registro de auditoría de un intento de login fallido puede constar el correo introducido en el detalle del evento | Prevenir accesos no autorizados, aplicar límites de intentos (rate-limit), investigar incidentes y demostrar la actividad | Interés legítimo en la seguridad (art. 6.1.f); en su caso, obligación legal |
| Datos de la empresa cliente necesarios para la relación comercial: nombre comercial, razón social, NIF, dirección, teléfono y correo de contacto introducidos en los ajustes | Prestar el servicio, configurar el espacio de trabajo y emitir la facturación de la suscripción | Ejecución del contrato; obligación legal fiscal y contable |
| Datos de suscripción y facturación sincronizados desde el proveedor de pago: identificador de cliente, plan, estado, periodo, prueba gratuita, cancelación programada, facturas e importes, marca y últimos 4 dígitos del método de pago | Gestionar la suscripción, renovaciones, pagos fallidos, facturas y límites del plan | Ejecución del contrato; obligación legal fiscal y contable |
| Notificaciones internas del servicio (por ejemplo, prueba por terminar o pago fallido) y comunicaciones transaccionales (verificación, recuperación, avisos del servicio) | Informar de hechos relevantes para la cuenta y la suscripción | Ejecución del contrato; interés legítimo |
| Solicitudes de ejercicio de derechos y registros de aceptación de documentos legales (usuario, empresa, documento, versión, fecha y método) | Atender derechos y acreditar qué versión aceptó cada usuario | Obligación legal (arts. 12-23 RGPD); interés legítimo en acreditar la relación |
| Preferencias de cookies no esenciales, si en el futuro existieran (hoy no se usan cookies de analítica ni publicidad) | Recordar la elección del usuario | Consentimiento (art. 6.1.a), cuando proceda |

\* La asignación definitiva de bases jurídicas debe confirmarla la revisión jurídica antes de publicar.

Brandium **no** trata categorías especiales de datos (art. 9 RGPD) por diseño y no debe usarse para registrarlas. Si una empresa cliente introduce por su cuenta datos personales en campos libres, lo hace como responsable de ese contenido.

## 3. Datos que tratamos por cuenta de cada restaurante

Cada empresa cliente puede introducir en su espacio: proveedores y personas de contacto, ingredientes, recetas, compras, inventario, movimientos y apuntes financieros, ajustes del negocio y notificaciones operativas. La mayor parte es información empresarial, pero puede contener datos personales (por ejemplo, nombre, teléfono o correo de un contacto de proveedor, o datos de empleados si la empresa los registra).

Sobre esos datos:

- La **empresa cliente es la responsable** y decide qué introduce, con qué finalidad y con qué base jurídica.
- Brandium actúa como **encargado**: solo los trata para prestar el servicio y siguiendo las instrucciones documentadas de la empresa, con aislamiento entre empresas (multi-tenant con RLS + FORCE en PostgreSQL) y permisos por rol.
- Quien quiera ejercer derechos sobre datos introducidos por un restaurante debe dirigirse en primer lugar a ese restaurante; Brandium le asistirá como encargado conforme al contrato de encargo.

## 4. De dónde proceden los datos

- De la propia persona usuaria al registrarse y usar la aplicación.
- De la empresa cliente que invita a una persona o introduce datos de contactos.
- Del proveedor de pago, que devuelve el estado de la suscripción y las facturas (los datos completos de tarjeta no pasan por Brandium: se introducen en la pasarela del proveedor).
- De la actividad técnica necesaria para la seguridad (sesiones, límites de intentos, auditoría).

## 5. Destinatarios y proveedores

A fecha de este borrador, el estado real de proveedores es el siguiente; no debe afirmarse ningún contrato que no exista:

| Proveedor / función | Estado real | Datos implicados |
|---|---|---|
| Stripe (Stripe Billing, Checkout y portal de cliente) | **Integración implementada solo en modo test, sin claves reales y sin cobros.** [PENDIENTE: activar cuenta real, firmar/aceptar sus condiciones y DPA, y confirmar su papel (encargado y/o responsable independiente para pagos) antes de cobrar] | Identificador de cliente, suscripción, facturas, método de pago (marca y últimos 4 dígitos en Brandium) |
| Proveedor de correo transaccional | **No configurado.** La aplicación está preparada para Resend o Postmark por variables de entorno, pero sin credenciales no se envía correo real. [PENDIENTE: elegir y contratar proveedor, verificar dominio SPF/DKIM y firmar DPA] | Correo y nombre del destinatario, enlaces de verificación/recuperación |
| Hosting de la aplicación y PostgreSQL gestionado | **Aún no contratados.** [PENDIENTE: proveedor, región/ubicación de los datos, DPA y medidas de seguridad] | Todos los datos del servicio |
| GitHub (repositorio de código) | Repositorio actualmente **público**; decisión sobre su visibilidad pendiente. No debe contener datos personales de producción ni secretos. [PENDIENTE: decidir visibilidad y revisar que no haya datos personales en el historial] | Código fuente; sin datos de clientes por diseño |

No se venden datos personales. No se usan datos para publicidad ni perfilado comercial. Solo se comunicarán datos a autoridades u otros terceros cuando exista obligación legal o sea necesario para prestar el servicio con los proveedores anteriores.

## 6. Transferencias internacionales

[PENDIENTE: confirmar, proveedor a proveedor, si habrá transferencias fuera del Espacio Económico Europeo y, en su caso, la garantía aplicable —decisión de adecuación, cláusulas contractuales tipo u otra del capítulo V RGPD— antes de contratar cada servicio. En particular debe revisarse Stripe y el proveedor de correo que finalmente se elija.]

## 7. Cuánto tiempo conservamos los datos

Criterios orientativos, pendientes de fijar plazos definitivos con validación jurídica y contable:

- **Cuenta y espacio de trabajo:** mientras la relación esté activa. Al cerrar la empresa, el acceso se suspende sin borrar los datos de inmediato, para permitir exportación y atender obligaciones pendientes. [PENDIENTE: plazo de conservación tras la cancelación antes de la eliminación definitiva y procedimiento de aviso previo]
- **Sesiones:** caducidad por inactividad de 12 horas y máxima de 7 días; se revocan al cerrar sesión, cambiar la contraseña o desactivar al usuario.
- **Tokens de correo:** verificación 24 horas; recuperación 1 hora; un solo uso.
- **Invitaciones:** caducan a los 7 días.
- **Eventos de autenticación para límites antiabuso:** se purgan los de más de 24 horas en los flujos previstos.
- **Auditoría y registros de seguridad:** [PENDIENTE: plazo de conservación definido y justificado]
- **Facturación y documentación fiscal/contable:** durante los plazos exigidos por la normativa fiscal y mercantil española aplicable. [PENDIENTE: confirmar plazos concretos con asesoría fiscal]
- **Copias de seguridad:** [PENDIENTE: proveedor, frecuencia, retención y plazo máximo de purga tras una eliminación]
- **Solicitudes de derechos y aceptaciones legales:** el tiempo necesario para acreditar su atención y la relación contractual. [PENDIENTE: plazo concreto]

Cuando un dato ya no sea necesario, se eliminará o anonimizará, salvo que una obligación legal exija conservarlo bloqueado.

## 8. Derechos de las personas

Toda persona puede ejercer, cuando proceda, los derechos de acceso, rectificación, supresión, limitación del tratamiento, portabilidad y oposición, así como retirar el consentimiento si el tratamiento se basara en él, sin que ello afecte a la licitud anterior.

- Canal: [PENDIENTE: correo de privacidad] y, cuando esté disponible, el centro de privacidad de la aplicación.
- Plazo de respuesta: un mes desde la recepción, ampliable conforme al art. 12.3 RGPD en casos complejos, informando de la ampliación.
- Puede pedirse información razonable para verificar la identidad, sin exigir datos desproporcionados.
- Si los datos fueron introducidos por un restaurante, la solicitud se dirigirá o trasladará a ese restaurante como responsable, asistiendo Brandium como encargado.
- La supresión puede no alcanzar datos que deban conservarse por obligación legal (por ejemplo, facturación), que quedarán bloqueados y solo accesibles para ese fin.

También existe el derecho a reclamar ante la Agencia Española de Protección de Datos (AEPD) si se considera que el tratamiento no se ajusta a la normativa.

## 9. Cookies y almacenamiento local

Brandium usa solo cookies técnicas necesarias (sesión y protección CSRF) y almacenamiento transitorio de avisos en `sessionStorage`. No usa cookies de analítica, publicidad ni seguimiento. El detalle está en la [Política de cookies](COOKIES.md).

## 10. Seguridad

Medidas aplicadas en el diseño actual, sin que ello suponga una garantía absoluta:

- Contraseñas con Argon2id y sal aleatoria; nunca en claro.
- Tokens de sesión y de correo guardados solo como hash SHA-256.
- Cookie de sesión `HttpOnly` y `SameSite=Strict` (`Secure` siempre en producción), cookie CSRF con double-submit, comprobación de `Origin` y cabeceras de seguridad (CSP restrictiva, `X-Frame-Options: DENY`, `nosniff`).
- Aislamiento entre empresas: contexto de tenant validado en servidor, consultas acotadas por `tenant_id`, RLS + FORCE en PostgreSQL con rol de aplicación sin `BYPASSRLS`, y claves foráneas compuestas.
- Roles por empresa (owner/admin/manager/employee) validados en servidor en cada petición.
- Límites de intentos persistentes con claves hasheadas, rotación de sesión al entrar y al cambiar la contraseña, y revocación de sesiones.
- Consultas SQL parametrizadas y secretos solo por variables de entorno, fuera del frontend y del repositorio.
- Webhooks de pago verificados por firma e idempotentes; el pago nunca se confirma por la URL de éxito.

[PENDIENTE: completar con las medidas del hosting y de la base de datos gestionada cuando se contraten —cifrado en tránsito y en reposo, copias, registro de accesos administrativos, etc.— sin afirmar medidas no verificadas.]

## 11. Menores

Brandium es un servicio profesional dirigido a negocios de hostelería y a las personas que estos autoricen. No está dirigido a menores. [PENDIENTE: confirmar edad mínima y tratamiento en los términos con validación jurídica.]

## 12. Cambios en esta política

Si esta política cambia de forma relevante, se publicará la nueva versión con su fecha y, cuando proceda, se avisará a las empresas clientes y se registrará la aceptación o el conocimiento de la nueva versión. La versión vigente será siempre la publicada en [PENDIENTE: URL pública de la política].

---

*Documento interno en borrador. Antes de publicarlo deben completarse los marcadores, verificarse los proveedores reales de producción y aprobarse jurídicamente.*
