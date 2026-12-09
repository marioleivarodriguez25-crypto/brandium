/** Texto legible para el registro de actividad, a partir del método y la ruta (sin guardar el cuerpo de la petición). */
const ENTITY: Record<string, string> = {
  ingredients: 'ingrediente', recipes: 'receta', suppliers: 'proveedor', purchases: 'compra', finance: 'movimiento financiero',
  demo: 'datos de demostración', settings: 'ajustes del negocio', users: 'usuario', inventory: 'inventario',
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
  const verb = method === 'POST' ? 'Crear' : method === 'PUT' ? 'Modificar' : method === 'DELETE' ? 'Eliminar' : method;
  if (area === 'settings') return { action: 'Modificar ajustes del negocio', entity };
  return { action: `${verb} ${entity}`, entity };
}
