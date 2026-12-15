# Contrato de encargado del tratamiento (art. 28 RGPD)

> **BORRADOR pendiente de revisión y aprobación jurídica — no constituye cumplimiento legal definitivo.**
>
> Versión documental: `2026-12-15-borrador-1`. Este texto es una propuesta de contrato de encargo entre cada empresa cliente (responsable) y Brandium (encargado). No debe presentarse como contrato firmado ni vigente hasta completar los marcadores `[PENDIENTE: ...]`, definir el mecanismo de aceptación y obtener validación jurídica.

## 1. Partes y objeto

- **Responsable del tratamiento:** la empresa cliente de Brandium (restaurante o negocio de hostelería) que introduce datos personales en su espacio de trabajo, identificada por los datos de su cuenta y ajustes de negocio.
- **Encargado del tratamiento:** [PENDIENTE: razón social o nombre y apellidos del titular de Brandium], NIF/CIF [PENDIENTE: NIF/CIF], domicilio [PENDIENTE: domicilio], correo de privacidad [PENDIENTE: correo de privacidad].
- **Objeto:** regular el tratamiento de datos personales que el encargado realiza por cuenta del responsable al prestar el servicio SaaS Brandium, conforme al art. 28 del Reglamento (UE) 2016/679 (RGPD) y a la Ley Orgánica 3/2018 (LOPDGDD).

Este contrato forma parte de los [Términos y condiciones](TERMINOS_CONDICIONES.md). Si hubiera conflicto entre ambos en materia de protección de datos, prevalecerá este contrato. [PENDIENTE: confirmar orden de prelación con validación jurídica.]

El encargado actúa además como responsable independiente para los datos de cuenta, suscripción y seguridad descritos en la [Política de privacidad](POLITICA_PRIVACIDAD.md); esos tratamientos no se rigen por este contrato de encargo.

## 2. Naturaleza, finalidad y duración del tratamiento

- **Naturaleza:** alojamiento, almacenamiento, organización, consulta, cálculo, generación de informes y notificaciones, exportación y supresión de los datos que el responsable introduce o genera en su espacio de trabajo, así como las operaciones técnicas necesarias para prestar, mantener y proteger el servicio.
- **Finalidad:** prestar el servicio Brandium contratado (gestión de costes de cocina/Food Cost, proveedores, compras, inventario, finanzas, informes y notificaciones operativas) exclusivamente según las instrucciones documentadas del responsable.
- **Duración:** mientras esté vigente la relación contractual y, tras su terminación, durante el plazo de exportación/conservación previsto en la cláusula 11.

## 3. Tipos de datos e interesados

### Categorías de interesados

- Personas de contacto de proveedores del responsable.
- Personal, colaboradores o representantes del responsable cuyos datos este decida registrar en campos del servicio.
- Cualquier otra persona cuyos datos el responsable introduzca en su espacio bajo su responsabilidad.

### Tipos de datos personales

- Datos identificativos y de contacto: nombre, teléfono, correo electrónico, dirección y datos fiscales (razón social, NIF) cuando el responsable los registre de proveedores o de su propio negocio.
- Datos económicos y comerciales vinculados a esas personas cuando consten en compras, apuntes financieros o documentos introducidos por el responsable.
- Datos de uso del espacio por los usuarios autorizados en la medida en que formen parte de la actividad de la empresa (auditoría interna, notificaciones).

El servicio no está diseñado para categorías especiales de datos (art. 9 RGPD) ni para datos de menores. El responsable se compromete a no introducirlos salvo que cuente con base jurídica válida y lo comunique previamente por escrito; el encargado podrá negarse a tratarlos si no puede aplicar las garantías exigidas. [PENDIENTE: confirmar redacción con validación jurídica.]

## 4. Instrucciones del responsable

1. El encargado tratará los datos únicamente siguiendo las instrucciones documentadas del responsable. Se consideran instrucciones documentadas: estos términos y este contrato, la configuración del espacio de trabajo y las acciones realizadas por los usuarios autorizados del responsable dentro del servicio, así como las instrucciones escritas adicionales aceptadas por el encargado.
2. El encargado no usará los datos para fines propios, ni los comunicará a terceros, salvo a los subencargados autorizados (cláusula 7) o cuando una norma de la Unión o de un Estado miembro le obligue a tratarlos; en ese caso informará al responsable antes del tratamiento, salvo que la norma lo prohíba por razones importantes de interés público.
3. Si el encargado considera que una instrucción infringe el RGPD u otra normativa de protección de datos, informará de ello al responsable sin demora indebida y podrá suspender la ejecución de esa instrucción hasta que el responsable la confirme, modifique o retire. [PENDIENTE: confirmar alcance de esta facultad.]

## 5. Confidencialidad

El encargado garantiza que las personas autorizadas para tratar los datos se han comprometido a respetar la confidencialidad o están sujetas a una obligación legal de confidencialidad, y que el acceso interno se limita a quien lo necesite para prestar y proteger el servicio. [PENDIENTE: describir el compromiso interno aplicable —contrato laboral, acuerdo de confidencialidad u otro— según la estructura real del titular.]

## 6. Medidas de seguridad (art. 32 RGPD)

El encargado aplicará medidas técnicas y organizativas apropiadas al riesgo. Las medidas implementadas o previstas en el diseño actual se resumen en el Anexo II. El encargado podrá actualizarlas siempre que no reduzcan el nivel global de seguridad; los cambios relevantes se comunicarán conforme a la cláusula 13.

## 7. Subencargados

1. El responsable autoriza al encargado a recurrir a subencargados para prestar el servicio en las categorías y con los proveedores que figuren en el Anexo III. [PENDIENTE: elegir autorización general o específica (art. 28.2 RGPD) y completar el Anexo III con los proveedores realmente contratados: hoy el hosting/PostgreSQL gestionado y el correo transaccional no están contratados, y Stripe está solo en modo test.]
2. Si se opta por autorización general, el encargado informará al responsable de cualquier incorporación o sustitución prevista con [PENDIENTE: plazo de preaviso, por ejemplo 30 días] de antelación, y el responsable podrá oponerse por motivos razonables relacionados con la protección de datos. [PENDIENTE: consecuencias de la oposición —resolución sin penalización, búsqueda de alternativa— con validación jurídica.]
3. El encargado impondrá a cada subencargado, mediante contrato, obligaciones de protección de datos equivalentes a las de este contrato, en particular garantías suficientes de medidas técnicas y organizativas apropiadas.
4. El encargado seguirá siendo plenamente responsable ante el responsable del cumplimiento de las obligaciones del subencargado cuando este incumpla.
5. Ningún subencargado tratará los datos para fines propios en virtud de este contrato; si un proveedor actúa además como responsable independiente para alguna finalidad (por ejemplo, pagos), se indicará en el Anexo III.

## 8. Asistencia al responsable

Teniendo en cuenta la naturaleza del tratamiento, el encargado asistirá al responsable, en la medida de lo posible y con medidas técnicas y organizativas apropiadas, para que este pueda cumplir su obligación de responder a las solicitudes de ejercicio de derechos (acceso, rectificación, supresión, limitación, portabilidad, oposición y demás derechos de los arts. 12-23 RGPD):

- Si el encargado recibe directamente una solicitud de un interesado sobre datos del responsable, la trasladará al responsable sin demora indebida y no responderá por su cuenta salvo instrucción documentada o obligación legal.
- El encargado pondrá a disposición las funciones del servicio que permitan al responsable consultar, rectificar, exportar y eliminar datos de su espacio, y prestará asistencia razonable adicional cuando esas funciones no basten.
- [PENDIENTE: plazos de asistencia, canal de solicitud y si la asistencia extraordinaria puede facturarse, con validación jurídica.]

El encargado asistirá también al responsable, teniendo en cuenta la naturaleza del tratamiento y la información a su disposición, en el cumplimiento de las obligaciones de los arts. 32 a 36 RGPD: seguridad, notificación de violaciones, evaluación de impacto y consulta previa.

## 9. Violaciones de seguridad de los datos personales

1. El encargado notificará al responsable **sin demora indebida** tras tener conocimiento de una violación de la seguridad de los datos personales que afecte a datos del responsable, a través de [PENDIENTE: canal de aviso —correo de la cuenta/empresa y/o aviso en la aplicación—] para que el responsable pueda cumplir, cuando proceda, su obligación de notificar a la autoridad de control en 72 horas (art. 33 RGPD) y comunicar a los interesados (art. 34 RGPD).
2. La notificación incluirá, en la medida en que se conozca en ese momento: naturaleza de la violación, categorías y número aproximado de interesados y registros afectados, consecuencias probables, medidas adoptadas o propuestas y datos de contacto para más información. Si no se dispone de todo a la vez, la información se facilitará por fases sin demora indebida.
3. El encargado documentará la violación, sus efectos y las medidas correctivas, y cooperará razonablemente con el responsable y, a través de este o cuando la ley lo exija, con la autoridad de control.
4. La notificación por el encargado no supone reconocimiento de culpa o responsabilidad. [PENDIENTE: confirmar esta frase con validación jurídica.]

## 10. Transferencias internacionales

El encargado no transferirá datos personales fuera del Espacio Económico Europeo ni permitirá el acceso desde terceros países salvo instrucción documentada del responsable o autorización en el Anexo III, y solo con las garantías del capítulo V RGPD (decisión de adecuación, cláusulas contractuales tipo u otra garantía válida) y la evaluación que corresponda. [PENDIENTE: completar proveedor a proveedor antes de contratar hosting, correo o activar pagos reales.]

## 11. Devolución y supresión al terminar

1. A elección del responsable, al finalizar la prestación el encargado suprimirá o devolverá todos los datos personales tratados por su cuenta, salvo que una norma le obligue a conservarlos.
2. El responsable podrá exportar sus datos mediante las funciones disponibles antes de la terminación y durante [PENDIENTE: plazo de gracia tras la cancelación/cierre]. Transcurrido ese plazo sin instrucción en contrario, el encargado eliminará o anonimizará los datos del espacio.
3. Los datos que deban conservarse por obligación legal (por ejemplo, facturación de la suscripción, donde el encargado actúa como responsable) quedarán bloqueados y solo se tratarán para ese fin.
4. La supresión alcanzará a las copias de seguridad en su ciclo ordinario de purga, con un plazo máximo de [PENDIENTE: plazo según proveedor de copias contratado]. Mientras tanto, las copias solo se usarán para restauración ante incidentes y con acceso restringido.
5. A petición del responsable, el encargado certificará la supresión realizada. [PENDIENTE: forma de la certificación.]

## 12. Auditoría y demostración del cumplimiento

El encargado pondrá a disposición del responsable la información necesaria para demostrar el cumplimiento de las obligaciones del art. 28 RGPD y permitirá y contribuirá a la realización de auditorías, incluidas inspecciones, por el responsable o por otro auditor autorizado por este, con las siguientes condiciones orientativas: [PENDIENTE: preaviso, frecuencia máxima, horario, confidencialidad del auditor, no interferencia con otros clientes, costes y uso prioritario de certificaciones o informes de terceros cuando existan.] Ninguna auditoría dará acceso a datos de otros clientes.

## 13. Cambios, comunicaciones y vigencia

- Los cambios relevantes de este contrato, de las medidas del Anexo II o de los subencargados del Anexo III se comunicarán conforme a lo previsto en los Términos y en la cláusula 7. [PENDIENTE: mecanismo de aceptación de nuevas versiones y registro de versión aceptada por empresa.]
- Comunicaciones de privacidad del encargado: [PENDIENTE: correo de privacidad]. Comunicaciones al responsable: correo de la cuenta/empresa registrado en el servicio.
- Este contrato se aplica desde su aceptación y mientras el encargado trate datos por cuenta del responsable.

## 14. Responsabilidad

[PENDIENTE DE VALIDACIÓN JURÍDICA: régimen de responsabilidad entre responsable y encargado, límites, indemnidades y coordinación con la cláusula de responsabilidad de los Términos. Este borrador no contiene ningún límite aprobado.]

## 15. Ley aplicable y jurisdicción

Este contrato se rige por la ley española y por el RGPD y la LOPDGDD. Para cualquier controversia, las partes se someten a [PENDIENTE: juzgados y tribunales competentes, en coherencia con los Términos].

---

## Anexo I. Descripción del tratamiento

| Elemento | Descripción |
|---|---|
| Objeto | Prestación del SaaS Brandium de gestión financiera y de costes para hostelería |
| Naturaleza | Alojamiento, almacenamiento, organización, consulta, cálculo, informes, notificaciones, exportación y supresión |
| Finalidad | Ejecutar las funciones contratadas según las instrucciones del responsable |
| Interesados | Contactos de proveedores; personal/colaboradores que el responsable registre; usuarios autorizados en su actividad de empresa |
| Tipos de datos | Identificativos y de contacto; datos fiscales de proveedores/negocio; datos económicos vinculados; actividad interna del espacio |
| Duración | Vigencia de la relación + plazo de exportación/conservación de la cláusula 11 |

## Anexo II. Medidas técnicas y organizativas (resumen)

Implementadas en el diseño actual de la aplicación:

- Aislamiento multi-tenant: contexto de empresa validado en servidor en cada petición; consultas acotadas por `tenant_id`; en PostgreSQL, RLS + FORCE en las tablas de empresa con rol de aplicación sin `BYPASSRLS` (el arranque en producción lo exige); claves foráneas compuestas `(tenant_id, …)`.
- Control de acceso por roles (owner/admin/manager/employee) validado en servidor; siempre al menos un propietario activo; retirar un miembro o cambiar su rol cierra sus sesiones.
- Autenticación: contraseñas Argon2id con sal; tokens de sesión y de correo solo como hash SHA-256; verificación de correo; recuperación con token de un solo uso (1 h); rotación de sesión al entrar y al cambiar la contraseña; caducidad por inactividad 12 h y absoluta 7 días; revocación de sesiones.
- Protección web: cookie de sesión `HttpOnly` + `SameSite=Strict` (`Secure` siempre en producción), CSRF double-submit, comprobación de `Origin`, CSP restrictiva y cabeceras `X-Frame-Options: DENY` y `nosniff`.
- Límites antiabuso persistentes con claves hasheadas (sin correo ni IP en claro en `auth_events`).
- Consultas SQL parametrizadas; secretos solo por variables de entorno, fuera del frontend y del repositorio; webhooks de pago con firma verificada e idempotencia.
- Auditoría de actividad por empresa y notificaciones internas basadas en hechos del propio espacio.
- Copia de seguridad con varias empresas bloqueada en la aplicación para no exponer datos de otras empresas; con PostgreSQL, las copias son tarea de infraestructura.

Pendientes de contratar y verificar antes de producción (no afirmar hasta entonces):

- [PENDIENTE: hosting y PostgreSQL gestionado —ubicación, cifrado en tránsito y en reposo, copias y retención, registro de accesos administrativos, gestión de parches—]
- [PENDIENTE: proveedor de correo transaccional y su DPA]
- [PENDIENTE: activación real de Stripe, su DPA y papel exacto]
- [PENDIENTE: procedimiento interno de respuesta a incidentes, responsables y simulacros; ver `docs/PRIVACY.md`]
- [PENDIENTE: revisión de visibilidad del repositorio de código, hoy público, y escaneo de secretos/datos personales en su historial]

## Anexo III. Subencargados autorizados

| Subencargado | Función | Datos tratados | Ubicación / transferencias | Estado real |
|---|---|---|---|---|
| [PENDIENTE: proveedor de hosting] | Alojamiento de la aplicación | Todos los datos del servicio | [PENDIENTE] | No contratado |
| [PENDIENTE: proveedor de PostgreSQL gestionado] | Base de datos y copias | Todos los datos del servicio | [PENDIENTE] | No contratado |
| [PENDIENTE: Resend o Postmark u otro] | Correo transaccional | Correo/nombre del destinatario, enlaces de verificación/recuperación | [PENDIENTE] | No configurado; interfaz preparada |
| Stripe | Pagos y suscripciones (Checkout, portal, facturación) | Identificador de cliente, suscripción, facturas, método de pago | [PENDIENTE: verificar] | Solo modo test, sin claves reales ni cobros; [PENDIENTE: DPA y papel exacto] |

Ningún proveedor de esta tabla debe considerarse contratado ni autorizado para producción hasta completar su fila, firmar o aceptar su DPA y actualizar este anexo con la fecha de autorización.
