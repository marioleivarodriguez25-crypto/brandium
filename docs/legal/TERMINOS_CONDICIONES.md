# Términos y condiciones de Brandium

> **BORRADOR pendiente de revisión y aprobación jurídica — no constituye cumplimiento legal definitivo.**
>
> Versión documental: `2026-12-15-borrador-1`. No debe publicarse ni aceptarse como texto definitivo hasta completar los marcadores `[PENDIENTE: ...]` y obtener validación jurídica. En particular, no contiene todavía garantías, niveles de servicio ni limitaciones de responsabilidad aprobadas.

## 1. Quién presta el servicio y a quién

- Prestador: [PENDIENTE: razón social o nombre y apellidos del titular de Brandium], NIF/CIF [PENDIENTE: NIF/CIF], domicilio [PENDIENTE: domicilio], correo de contacto [PENDIENTE: correo de contacto].
- Cliente: la empresa o profesional de hostelería que contrata Brandium para su negocio. Brandium es un servicio entre empresas/profesionales (B2B); no está dirigido a consumidores para uso personal. [PENDIENTE: confirmar con validación jurídica el tratamiento de autónomos y si alguna norma de consumidores pudiera resultar aplicable.]
- Usuario: cada persona autorizada por el cliente con un rol (owner, admin, manager o employee).

Al registrar una empresa o aceptar estos términos en nombre de un cliente, la persona declara tener facultades suficientes para obligarlo. [PENDIENTE: mecanismo de aceptación y evidencia en el alta.]

## 2. Qué es Brandium

Brandium es una aplicación SaaS de gestión financiera y de costes para hostelería: ingredientes y proveedores, recetas y Food Cost, compras, inventario, finanzas, informes y un asistente basado en reglas («Brandium AI») que analiza los datos introducidos sin inventar cifras y distinguiendo dato real, estimación y dato ausente.

El alcance exacto depende del plan contratado. Las funcionalidades marcadas como «próximamente» o en lista de espera no forman parte del servicio contratado hasta que se activen expresamente. La información que muestra Brandium depende de los datos que introduce el cliente: no sustituye la contabilidad oficial, el asesoramiento fiscal o laboral, ni la revisión profesional de las cifras del negocio.

## 3. Cuenta, empresa y usuarios

- Para usar Brandium hace falta una cuenta con correo verificado y pertenecer a una empresa, bien creando una nueva como propietario, bien aceptando una invitación con el rol ofrecido.
- Cada usuario es responsable de custodiar su contraseña y de la actividad realizada con su cuenta. Debe avisar sin demora de cualquier acceso no autorizado del que tenga conocimiento.
- El cliente decide qué personas invita, con qué rol, y debe retirar el acceso a quien ya no deba tenerlo. Cambiar un rol, desactivar un usuario o restablecer su contraseña cierra sus sesiones.
- Siempre debe quedar al menos un propietario activo por empresa.
- El cliente es responsable de la exactitud y licitud de los datos que introduce, incluidos los datos personales de terceros (por ejemplo, contactos de proveedores), y de contar con base jurídica para tratarlos. El tratamiento por cuenta del cliente se rige por el [Contrato de encargado del tratamiento](CONTRATO_ENCARGADO_TRATAMIENTO.md).

## 4. Planes y precios

Precios en euros, **sin IVA**. El IVA aplicable se añadirá según la normativa vigente en el momento de facturar. [PENDIENTE: confirmar tipo de IVA, tratamiento de clientes fuera de España/UE y datos fiscales exigidos en el alta.]

| Plan | Mensual (sin IVA) | Anual (sin IVA) | Locales | Usuarios | Incluye |
|---|---|---|---|---|---|
| Esencial | 49 €/mes | 588 €/año | 1 | 2 | Kitchen/Food Cost, ingredientes/proveedores/compras, inventario básico con alertas, Finanzas, soporte por correo |
| Profesional | 79 €/mes | 948 €/año | 1 | 5 con roles | Todo Esencial + 5 informes CSV/PDF + Brandium AI (reglas) + notificaciones |
| Grupo | 99 €/mes | 1.188 €/año | Hasta 3 | Ilimitados | Todo Profesional + funcionalidades multilocal previstas — **lista de espera: aún no contratable** |

- El precio anual equivale a doce mensualidades (mensual × 12), sin descuento, salvo oferta expresa y por escrito.
- El plan Grupo no puede contratarse mientras figure en lista de espera; unirse a la lista no crea obligación de contratar ni reserva precio. [PENDIENTE: confirmar si la lista de espera conservará alguna condición.]
- Las funcionalidades anunciadas como «próximamente» (por ejemplo, determinadas funciones multilocal, OCR o informes programados) no están incluidas hasta su activación; su disponibilidad puede depender del plan.
- Los límites de usuarios y locales se aplican en el servidor. Superar un límite puede impedir añadir usuarios o locales hasta cambiar de plan o reducir el uso.

## 5. Prueba gratuita

[PENDIENTE: confirmar si se ofrecerá prueba gratuita en el lanzamiento, su duración definitiva, si exigirá método de pago y qué ocurre al terminar.] La configuración técnica actual contempla una prueba configurable y medidas antiabuso (una por empresa y una por correo), pero eso no equivale a una oferta comercial aprobada. Ninguna comunicación comercial debe prometer una duración concreta hasta que se apruebe y coincida con la configuración real.

## 6. Suscripción recurrente, renovación y pago

- La suscripción es **recurrente**: se renueva automáticamente por periodos iguales al contratado (mensual o anual) hasta que el cliente la cancele, cobrándose el precio vigente del plan más el IVA aplicable en cada renovación. [PENDIENTE: confirmar con validación jurídica la información precontractual y el consentimiento expreso para la renovación automática, así como el aviso previo a la renovación anual.]
- El pago se realiza a través del proveedor de pagos integrado (Stripe Checkout y portal de cliente). Los datos completos de la tarjeta los trata ese proveedor; Brandium no los almacena. A fecha de este borrador, la integración está en modo test y **no se realizan cobros reales**. [PENDIENTE: activar cobros reales solo tras completar la contratación con el proveedor, la facturación legal con IVA y estos términos.]
- La activación o renovación de la suscripción se confirma por la notificación firmada del proveedor de pagos, no por volver a la página de éxito.
- El cliente debe mantener un método de pago válido y datos de facturación correctos, y puede gestionarlos en el portal del proveedor.
- Las facturas estarán disponibles en el panel de facturación o en el portal del proveedor. [PENDIENTE: confirmar emisor, numeración, conservación y envío de facturas.]

### Cambios de plan y de precio

- El cambio de plan o de periodicidad se realiza desde el panel de facturación; el ajuste proporcional (prorrateo) lo calcula el proveedor de pagos según sus reglas. Bajar a un plan cuyos límites ya se superan puede rechazarse hasta ajustar el uso.
- [PENDIENTE: régimen de modificación de precios —plazo de aviso, aplicación solo en renovaciones, derecho a cancelar antes de que el nuevo precio se aplique— con validación jurídica. Ningún cambio de precio debe aplicarse por sorpresa a un periodo ya pagado.]

### Pago fallido

Si un cobro falla, el acceso puede mantenerse durante un periodo de gracia configurable y después restringirse sin borrar los datos. [PENDIENTE: confirmar días de gracia definitivos, avisos al cliente y consecuencias exactas antes del lanzamiento.] El cliente sigue obligado a pagar los importes devengados por periodos ya disfrutados.

## 7. Cancelación por el cliente

- El cliente puede cancelar la renovación desde el panel de facturación o el portal del proveedor. La cancelación surte efecto **al final del periodo ya pagado**: el acceso se mantiene hasta esa fecha y la cancelación puede deshacerse hasta entonces.
- Cancelar no borra los datos de la empresa por sí solo. El cierre de la empresa en la aplicación suspende el acceso y cierra las sesiones del propietario, pero no cancela automáticamente la suscripción: deben hacerse ambas cosas si se quiere terminar del todo. [PENDIENTE: valorar si el flujo debe unificar cancelación y cierre para evitar cobros tras el cierre.]
- [PENDIENTE: política de reembolsos —por ejemplo, si no hay reembolso de periodos parciales salvo obligación legal o error de cobro— con validación jurídica.]
- Antes de cancelar o cerrar, el cliente debe exportar los datos que necesite (ver apartado 9).

## 8. Uso aceptable y suspensión

El cliente y sus usuarios se comprometen a no:

- Usar Brandium para fines ilícitos o introducir datos que no tengan derecho a tratar.
- Intentar acceder a datos de otra empresa, eludir límites del plan, la autenticación o las medidas de seguridad, ni realizar pruebas de intrusión sin autorización escrita previa.
- Sobrecargar, interferir o dañar el servicio, ni usarlo para enviar comunicaciones no solicitadas.
- Revender o ceder el acceso a terceros ajenos a su negocio sin autorización.

Brandium podrá suspender el acceso, total o parcialmente, si existe riesgo para la seguridad, uso abusivo, impago tras el periodo de gracia o requerimiento legal, procurando avisar antes cuando sea posible y restablecer el acceso cuando desaparezca la causa. La suspensión no borra los datos. [PENDIENTE: procedimiento, plazos y supuestos exactos de suspensión con validación jurídica.]

## 9. Datos del cliente y exportación

- Los datos introducidos por el cliente son y siguen siendo del cliente. Brandium solo los trata para prestar el servicio conforme a estos términos, la política de privacidad y el contrato de encargado.
- El cliente puede exportar su información mediante las funciones disponibles (informes CSV/PDF y exportación de los datos de la empresa en JSON/ZIP/CSV por propietario/administrador, sin contraseñas, tokens ni claves secretas). [PENDIENTE: validar jurídicamente el alcance exacto y el plazo de exportación tras la terminación antes de publicar estos términos; el detalle técnico vive en `docs/PRIVACY.md` §9.6.]
- Tras la terminación, Brandium conservará los datos durante [PENDIENTE: plazo de gracia para exportar tras la cancelación/cierre] y después los eliminará o anonimizará, salvo los que deba conservar por obligación legal (por ejemplo, facturación), que quedarán bloqueados. La eliminación alcanzará también a las copias de seguridad en su ciclo ordinario de purga: [PENDIENTE: plazo máximo].
- Brandium no usará los datos del cliente para publicidad ni los venderá. Cualquier uso agregado o anonimizado con fines estadísticos o de mejora requerirá [PENDIENTE: decidir si se contempla y con qué base jurídica; si no se contempla, eliminar esta frase y prohibirlo expresamente].

## 10. Disponibilidad, soporte y cambios del servicio

- [PENDIENTE: nivel de servicio (SLA), ventanas de mantenimiento, objetivos de disponibilidad y compensaciones, si se ofrecen. Hasta aprobarlos, no debe prometerse ninguna disponibilidad concreta.]
- Soporte por correo según el plan; el plan Grupo prevé soporte prioritario cuando esté disponible. [PENDIENTE: correo de soporte, horario y tiempos de respuesta orientativos.]
- Brandium puede mejorar y modificar funcionalidades. Si un cambio reduce de forma relevante lo contratado, se avisará con antelación razonable y [PENDIENTE: derecho del cliente en ese caso, por ejemplo cancelar con efectos al final del periodo o reembolso proporcional].

## 11. Propiedad intelectual

El software, el diseño, la marca Brandium y los contenidos propios del servicio pertenecen a su titular o a sus licenciantes. La suscripción concede al cliente un derecho de uso limitado, no exclusivo e intransferible durante su vigencia. El cliente conserva todos los derechos sobre sus datos y contenidos.

## 12. Garantías y responsabilidad

[PENDIENTE DE VALIDACIÓN JURÍDICA: garantías ofrecidas, exclusiones, límite de responsabilidad, daños indirectos/lucro cesante, excepciones que no puedan limitarse por ley (por ejemplo, dolo o negligencia grave) y cualquier indemnidad. Este borrador no contiene ninguna limitación aprobada y no debe publicarse sin este apartado completado y revisado.]

En todo caso, las cifras e informes de Brandium se calculan a partir de los datos introducidos por el cliente; el cliente debe revisar los resultados antes de tomar decisiones empresariales, fiscales o laborales basadas en ellos.

## 13. Duración y terminación

- Estos términos se aplican desde la aceptación y mientras exista cuenta o suscripción activa.
- El cliente puede terminar cancelando la suscripción (apartado 7) y, en su caso, cerrando la empresa.
- Brandium podrá terminar la relación por incumplimiento grave del cliente, impago persistente o imposibilidad legal/técnica de seguir prestando el servicio, con el aviso y los efectos que se fijen en la versión aprobada. [PENDIENTE: plazos de preaviso, subsanación y terminación por conveniencia por cualquiera de las partes.]
- Sobreviven a la terminación las obligaciones de pago devengadas, la conservación legal de facturación, la confidencialidad y lo previsto sobre datos y exportación.

## 14. Protección de datos

El tratamiento de datos personales se describe en la [Política de privacidad](POLITICA_PRIVACIDAD.md) y, para los datos que el cliente introduce en su espacio, en el [Contrato de encargado del tratamiento](CONTRATO_ENCARGADO_TRATAMIENTO.md), que forma parte de la relación contractual.

## 15. Modificación de estos términos

[PENDIENTE: procedimiento de modificación —aviso previo, plazo, aceptación o derecho a cancelar si el cambio es sustancial— con validación jurídica.] La versión aplicable será la aceptada o la que resulte conforme a ese procedimiento; cada versión llevará fecha e identificador.

## 16. Ley aplicable y jurisdicción

Estos términos se rigen por la ley española. Para cualquier controversia, las partes se someten a [PENDIENTE: juzgados y tribunales competentes conforme al domicilio del prestador y a la normativa aplicable; valorar mediación o arbitraje previo si procede].

## 17. Disposiciones generales

- Si una cláusula se declara nula, el resto seguirá vigente en la medida posible. [PENDIENTE: revisión jurídica de esta cláusula.]
- Las comunicaciones contractuales se realizarán al correo de la cuenta/empresa y al correo de contacto del prestador: [PENDIENTE: correo de contacto].
- Estos términos, la política de privacidad y el contrato de encargado constituyen el acuerdo sobre el servicio, sin perjuicio de las condiciones del proveedor de pagos para el cobro.

---

*Documento interno en borrador. Antes de publicarlo deben completarse los marcadores, aprobarse precios/prueba/gracia/reembolsos/SLA/responsabilidad y validarse jurídicamente.*
