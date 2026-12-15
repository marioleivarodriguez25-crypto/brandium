import { legalDocument, type LegalDocumentId } from '../shared/privacy.ts';

/**
 * Textos legales servidos por la API (S6). Son BORRADORES pendientes de revisión y
 * aprobación jurídica: no constituyen cumplimiento legal definitivo. Los textos
 * completos para revisión viven en docs/legal/*.md y deben mantenerse sincronizados
 * con estas versiones; al cambiar un texto se incrementa LEGAL_DOCUMENT_VERSION.
 * Los datos empresariales desconocidos van como [PENDIENTE: ...], nunca inventados.
 */

const DRAFT_NOTICE =
  'BORRADOR pendiente de revisión y aprobación jurídica. Este texto no constituye cumplimiento legal definitivo.';

const BODIES: Record<LegalDocumentId, string> = {
  privacy_policy: `${DRAFT_NOTICE}

# Política de privacidad de Brandium

Responsable del tratamiento: [PENDIENTE: razón social], [PENDIENTE: CIF/NIF], [PENDIENTE: domicilio social]. Contacto de privacidad: [PENDIENTE: correo de privacidad]. Delegado de protección de datos: [PENDIENTE: valorar si procede y, en su caso, identidad y contacto].

## Qué datos tratamos como responsable
Datos de cuenta (nombre, correo, hash de contraseña Argon2id, verificación de correo), sesiones (identificador hasheado), empresas y membresías, invitaciones, facturación y suscripción sincronizada desde Stripe, registros de actividad y seguridad, solicitudes de derechos y aceptaciones documentales.

## Datos que tratamos como encargado
Los datos que tu empresa introduce para gestionar su negocio (proveedores y contactos, ingredientes, recetas, compras, inventario, finanzas, empleados invitados) se tratan por cuenta de tu empresa, que es la responsable de esos tratamientos. Ver el Contrato de encargado del tratamiento.

## Finalidades y bases jurídicas
Prestar el servicio contratado (ejecución del contrato), gestionar la suscripción y facturación (contrato y obligaciones legales), seguridad y prevención del fraude (interés legítimo), cumplir obligaciones legales y atender solicitudes de derechos. Los tratamientos basados en consentimiento, si los hubiera, se pedirán por separado y podrán retirarse.

## Destinatarios y proveedores
Stripe (pagos, modo test hasta activar producción), proveedor de correo [PENDIENTE: contratar Resend/Postmark/SES], hosting y base de datos [PENDIENTE: contratar]. No vendemos datos personales. Las transferencias internacionales, si las hubiera, se documentarán con sus garantías antes del lanzamiento.

## Conservación
Cuenta y datos de empresa mientras dure la relación; registros contables y de facturación durante los plazos legales aplicables; registros de seguridad y auditoría según la política de conservación documentada. La eliminación de datos personales se separa de la conservación legal obligatoria.

## Tus derechos
Acceso, rectificación, supresión, limitación, portabilidad cuando corresponda, oposición y retirada del consentimiento. Puedes ejercerlos desde Configuración → Privacidad o escribiendo a [PENDIENTE: correo de privacidad]. También puedes reclamar ante la Agencia Española de Protección de Datos.`,

  terms: `${DRAFT_NOTICE}

# Términos y condiciones de Brandium

Proveedor: [PENDIENTE: razón social], [PENDIENTE: CIF/NIF], [PENDIENTE: domicilio social], contacto [PENDIENTE: correo de contacto].

## Servicio
Brandium es un SaaS de gestión financiera para restaurantes, bares y cafeterías: escandallos y Food Cost, inventario, compras y proveedores, finanzas, informes y Brandium AI basada en reglas.

## Cuentas, usuarios y permisos
El cliente es responsable de sus usuarios y roles (propietario, administrador, gestor, empleado) y de la veracidad de los datos que introduce. Nadie accede a una empresa sin membresía autorizada.

## Planes, precios y suscripciones recurrentes
Esencial 49 €/mes, Profesional 79 €/mes y Grupo 99 €/mes, sin IVA. El precio anual es la cuota mensual por 12 (588 / 948 / 1.188 €/año). Grupo está en lista de espera hasta que exista multilocal. Las funciones marcadas como «Próximamente» no forman parte del servicio contratado hasta su disponibilidad. La suscripción se renueva automáticamente por periodos iguales hasta su cancelación; la cancelación surte efecto al final del periodo pagado, salvo que la ley disponga otra cosa. La prueba gratuita, cuando se ofrezca, tendrá la duración indicada al contratarla. Los pagos se procesan mediante Stripe; Brandium no almacena datos completos de tarjeta.

## Disponibilidad y mantenimiento
[PENDIENTE: niveles de servicio y ventanas de mantenimiento aprobados comercialmente. No se garantiza un porcentaje de disponibilidad hasta su aprobación.]

## Propiedad intelectual
El software y la marca son del proveedor; los datos introducidos por el cliente son del cliente, que puede exportarlos en CSV/JSON/ZIP desde el centro de privacidad.

## Responsabilidad, suspensión y terminación
[PENDIENTE: limitaciones de responsabilidad aprobadas jurídicamente.] El proveedor podrá suspender cuentas por impago o uso ilícito conforme a la ley. Al terminar el contrato, el cliente podrá exportar sus datos durante [PENDIENTE: plazo] y después se eliminarán o devolverán según el contrato de encargado, conservando lo que exija la ley.

## Legislación aplicable
Legislación española. [PENDIENTE: jurisdicción y resolución de conflictos tras revisión jurídica.]`,

  dpa: `${DRAFT_NOTICE}

# Contrato de encargado del tratamiento (artículo 28 RGPD)

Entre [PENDIENTE: razón social del proveedor] (encargado) y la empresa cliente (responsable).

## Objeto, duración, naturaleza y finalidad
Prestación del SaaS Brandium mientras dure la suscripción: alojar y procesar los datos de gestión que el cliente introduce (proveedores/contactos, empleados invitados, compras, inventario, finanzas y actividad) siguiendo sus instrucciones documentadas, que son el uso normal del servicio y este contrato.

## Categorías de datos e interesados
Datos identificativos y de contacto de empleados y proveedores del cliente, datos económicos de su negocio y registros de actividad. Interesados: empleados, proveedores y contactos del cliente.

## Obligaciones del encargado
Tratar solo con instrucciones documentadas; confidencialidad del personal autorizado; medidas técnicas y organizativas apropiadas (cifrado en tránsito, control de accesos por rol, aislamiento multi-tenant con Row Level Security, copias de seguridad, registro de actividad); asistencia al responsable para atender derechos de los interesados; notificación de brechas de seguridad sin dilación indebida para que el responsable pueda cumplir el plazo de 72 horas cuando aplique; puesta a disposición de la información necesaria para demostrar el cumplimiento y permitir auditorías razonables.

## Subencargados
Stripe (pagos), proveedor de correo [PENDIENTE: contratar], hosting/base de datos [PENDIENTE: contratar]. Se informará de cambios con antelación razonable para que el responsable pueda oponerse conforme al contrato definitivo.

## Transferencias internacionales
[PENDIENTE: documentar ubicaciones y garantías de cada subencargado antes del lanzamiento.]

## Devolución y eliminación
Al terminar el servicio, el cliente podrá exportar sus datos; después el encargado los eliminará o devolverá según instrucción del responsable, salvo conservación legal obligatoria. Las copias de seguridad se purgan en su ciclo de rotación; no se promete borrado inmediato de todas las copias.`,

  cookie_policy: `${DRAFT_NOTICE}

# Política de cookies

Brandium solo usa cookies técnicas necesarias: brandium_session (sesión, HttpOnly, SameSite=Strict) y brandium_csrf (protección CSRF, SameSite=Strict). También usa sessionStorage para avisos transitorios de interfaz, sin seguimiento.

No hay cookies de preferencias, analítica ni publicidad, por lo que no se muestra banner de consentimiento. En Configuración → Privacidad puedes registrar tus preferencias: ninguna categoría no esencial se activará sin tu consentimiento válido previo, y podrás retirarlo en cualquier momento.`,
};

export function legalDocumentBody(id: LegalDocumentId): { id: LegalDocumentId; title: string; version: string; status: string; body: string } {
  const doc = legalDocument(id);
  return { id: doc.id, title: doc.title, version: doc.version, status: doc.status, body: BODIES[id] };
}
