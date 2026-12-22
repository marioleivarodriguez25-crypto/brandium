/** Texto legible para el registro de actividad, a partir del método y la ruta (sin guardar el cuerpo de la petición). */
const ENTITY: Record<string, string> = {
  ingredients: 'ingrediente', recipes: 'receta', suppliers: 'proveedor', purchases: 'compra', finance: 'movimiento financiero',
  demo: 'datos de demostración', settings: 'ajustes del negocio', users: 'usuario', inventory: 'inventario',
  billing: 'facturación', privacy: 'privacidad', onboarding: 'configuración inicial', notifications: 'notificaciones', account: 'cuenta', beta: 'beta privada', sales: 'venta', import: 'importación inteligente', locations: 'local', deposits: 'fianza', 'supplier-directory': 'directorio de proveedores',
};
const TAILS: Record<string, string> = {
  receive: 'Recibir compra', void: 'Anular compra', movements: 'Registrar movimiento de inventario', 'min-stock': 'Cambiar stock mínimo',
  password: 'Restablecer contraseña de usuario',
};

export function describeRequest(method: string, segments: string[]): { action: string; entity: string | null } {
  const area = segments[1] ?? '';
  const tail = segments[segments.length - 1] ?? '';
  const entity = ENTITY[area] ?? area;
  if (area === 'restore') return { action: method === 'DELETE' ? 'Cancelar restauración pendiente' : 'Preparar restauración de copia', entity: 'copia de seguridad' };
  if (area === 'auth' && tail === 'password') return { action: 'Cambiar su contraseña', entity: 'usuario' };
  if (area === 'demo') return { action: method === 'DELETE' ? 'Borrar datos de demostración' : 'Cargar datos de demostración', entity };
  if (TAILS[tail] && segments.length > 2) return { action: TAILS[tail]!, entity };
  const verb = method === 'POST' ? 'Crear' : method === 'PUT' || method === 'PATCH' ? 'Modificar' : method === 'DELETE' ? 'Eliminar' : method;
  if (area === 'settings') return { action: 'Modificar ajustes del negocio', entity };
  if (area === 'onboarding') return { action: 'Avanzar en la configuración inicial', entity };
  if (area === 'notifications') return { action: tail === 'read-all' ? 'Marcar todas las notificaciones como leídas' : 'Marcar notificación como leída', entity };
  if (area === 'account') return { action: 'Cerrar la empresa', entity };
  if (area === 'sales') {
    if (tail === 'import') return { action: 'Importar ventas (CSV/Excel)', entity };
    if (tail === 'link') return { action: 'Vincular venta a una receta', entity };
    if (tail === 'mappings') return { action: 'Actualizar correspondencias de productos del TPV', entity };
    const verbSales = method === 'POST' ? 'Registrar' : method === 'PUT' ? 'Modificar' : method === 'DELETE' ? 'Eliminar' : method;
    return { action: `${verbSales} venta`, entity };
  }
  if (area === 'import') {
    if (tail === 'preview' || tail === 'validate') return { action: 'Analizar fichero de importación', entity };
    if (tail === 'confirm') return { action: 'Confirmar importación inteligente', entity };
    if (tail === 'revert') return { action: 'Revertir importación inteligente', entity };
    if (segments[2] === 'invoices') return { action: tail === 'confirm' ? 'Confirmar factura revisada' : tail === 'review' ? 'Revisar factura' : 'Subir factura', entity: 'factura' };
    return { action: 'Operación de importación inteligente', entity };
  }
  if (area === 'supplier-directory') {
    if (tail === 'add') return { action: 'Añadir proveedor desde Descubrir', entity };
    if (tail === 'suggestions') return { action: 'Proponer un proveedor para Descubrir', entity };
    return { action: 'Operación del directorio de proveedores', entity };
  }
  if (area === 'beta') return { action: method === 'POST' ? 'Enviar comentario de la beta' : 'Gestionar comentario de la beta', entity };
  if (area === 'privacy') {
    const actions: Record<string, string> = {
      accept: 'Aceptar documento legal', 'cookie-preferences': 'Guardar preferencias de cookies',
      requests: method === 'POST' ? 'Crear solicitud de derechos' : 'Gestionar solicitud de derechos',
      incidents: method === 'POST' ? 'Registrar incidente de seguridad' : 'Gestionar incidente de seguridad',
      'delete-account': 'Solicitar eliminación de la empresa',
    };
    return { action: actions[tail] ?? actions[segments[2] ?? ''] ?? 'Operación de privacidad', entity };
  }
  if (area === 'billing') {
    const actions: Record<string, string> = {
      checkout: 'Iniciar contratación de plan', 'change-plan': 'Cambiar de plan',
      portal: 'Abrir portal de facturación de Stripe', cancel: 'Cancelar suscripción',
      reactivate: 'Reactivar suscripción', trial: 'Iniciar prueba gratuita',
    };
    return { action: actions[tail] ?? 'Operación de facturación', entity };
  }
  return { action: `${verb} ${entity}`, entity };
}
