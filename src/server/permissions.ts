import type { Role } from '../shared/accounts.ts';
import { ROLE_RANK } from '../shared/accounts.ts';
import { hasPermission, type Permission, type TenantRole } from '../shared/tenancy.ts';

/**
 * Qué permiso exige cada petición, decidido por método y ruta en un solo sitio para que
 * añadir una ruta nueva sin pensar en permisos no la deje abierta: lo desconocido exige
 * escritura de negocio si modifica datos y lectura si solo lee. El rol que cuenta es el
 * de la empresa activa (owner/admin/manager/employee), no un rol global.
 */
const READ_ONLY_POSTS = new Set(['/api/ai/ask', '/api/ai/scenario', '/api/compare', '/api/sales/import/preview', '/api/import/preview', '/api/import/validate']);

export type Requirement = 'public' | 'authenticated' | Permission;

export function requiredPermission(method: string, pathname: string): Requirement {
  const path = pathname.replace(/\/+$/, '') || '/';
  if (path === '/api/health' || path === '/api/ready' || path === '/api/metrics') return 'public'; // metrics exige token propio en el handler
  // Públicos solo los de autenticación imprescindibles sin sesión (S3): estado, alta del
  // primer propietario, login, registro, verificación y recuperación de contraseña.
  if (path === '/api/auth/status' || path === '/api/auth/login' || path === '/api/auth/setup'
    || path === '/api/auth/register' || path === '/api/auth/verify-email'
    || path === '/api/auth/resend-verification' || path === '/api/auth/forgot-password'
    || path === '/api/auth/reset-password') return 'public';
  if (path.startsWith('/api/auth/')) return 'authenticated'; // logout, password: cualquier usuario autenticado
  // Empresas: listar/crear/cambiar/aceptar invitación solo exige sesión; la membresía se valida en el servicio.
  if (path === '/api/tenants' || path === '/api/tenants/switch' || path === '/api/invitations/accept') return 'authenticated';
  if (path === '/api/tenants/current') return method === 'GET' ? 'business:read' : 'tenant:admin';
  if (path === '/api/tenants/current/members' || path === '/api/tenants/current/invitations') {
    return method === 'GET' ? 'members:read' : 'members:write';
  }
  if (path.startsWith('/api/tenants/current/')) return 'members:write';
  // Administración de la empresa activa.
  if (path === '/api/users') return method === 'GET' ? 'members:read' : 'members:write';
  if (path.startsWith('/api/users/')) return 'members:write';
  if (path === '/api/audit') return 'audit:read';
  // Facturación (S4): el webhook es público porque lo autentica la firma de Stripe,
  // no la sesión; el resto exige billing:read (consultar) o billing:write (modificar).
  if (path === '/api/billing/webhook') return 'public';
  if (path.startsWith('/api/billing/') || path === '/api/billing') {
    return method === 'GET' || method === 'HEAD' ? 'billing:read' : 'billing:write';
  }
  if (path === '/api/backup' || path.startsWith('/api/backup/') || path === '/api/restore') return 'tenant:admin';
  if (path === '/api/demo') return 'tenant:admin';
  if (path === '/api/settings') return method === 'GET' ? 'business:read' : 'settings:write';
  // Experiencia SaaS (S5): onboarding solo quien configura la empresa; notificaciones
  // las lee y marca cualquier miembro; cerrar la cuenta/empresa solo el propietario.
  if (path === '/api/onboarding') return method === 'GET' ? 'business:read' : 'settings:write';
  if (path === '/api/notifications' || path.startsWith('/api/notifications/')) return 'authenticated';
  if (path === '/api/account/close') return 'tenant:admin';
  // Privacidad (S6): documentos, preferencias y solicitudes propias, cualquier miembro;
  // gestionar solicitudes/incidentes y exportar/eliminar datos, owner/admin.
  if (path === '/api/privacy/export' || path === '/api/privacy/delete-account') return 'privacy:export';
  if (path === '/api/privacy/incidents' || path.startsWith('/api/privacy/incidents/')) return 'privacy:manage';
  if (path.startsWith('/api/privacy/requests/') && method !== 'GET') return 'privacy:manage';
  if (path === '/api/privacy' || path.startsWith('/api/privacy/')) return 'authenticated';
  // Beta privada (S8): enviar/ver el propio feedback y las métricas de la empresa,
  // cualquier miembro; gestionar estados/prioridades, propietario/admin.
  if (path.startsWith('/api/beta/feedback/') && method !== 'GET') return 'beta:manage';
  if (path === '/api/beta' || path.startsWith('/api/beta/')) return 'authenticated';
  // Brandium Sales: consultar ventas/análisis/plantillas/informes es lectura;
  // registrar, editar, vincular, importar (incluida la vista previa, que forma
  // parte del flujo de importación) y correspondencias es escritura. El
  // empleado (solo business:read) no escribe.
  if (path === '/api/sales' || path.startsWith('/api/sales/')) {
    return method === 'GET' || method === 'HEAD' ? 'business:read' : 'business:write';
  }
  // Importación Inteligente: consultar progreso/historial/plantillas es
  // lectura; analizar, confirmar, revertir y facturas es escritura.
  if (path === '/api/import' || path.startsWith('/api/import/')) {
    return method === 'GET' || method === 'HEAD' ? 'business:read' : 'business:write';
  }
  // Informes programados: consultar y descargar es lectura; crear, editar,
  // pausar, eliminar y generar ahora es de propietario/admin (settings:write).
  if (path === '/api/reports/schedules' || path.startsWith('/api/reports/schedules/')
    || path === '/api/reports/runs' || path.startsWith('/api/reports/runs/')) {
    return method === 'GET' || method === 'HEAD' ? 'business:read' : 'settings:write';
  }
  // Fianzas: consultar es lectura; registrar, editar, cerrar, reabrir y
  // eliminar es escritura de negocio (owner/admin/manager; employee lee).
  if (path === '/api/deposits' || path.startsWith('/api/deposits/')) {
    return method === 'GET' || method === 'HEAD' ? 'business:read' : 'business:write';
  }
  // Locales (multilocal): consultar y comparar es lectura; crear, editar y
  // desactivar es de propietario/admin (settings:write).
  if (path === '/api/locations' || path.startsWith('/api/locations/')) {
    return method === 'GET' || method === 'HEAD' ? 'business:read' : 'settings:write';
  }
  // Directorio de proveedores (Descubrir): descubrir y ver fichas y las
  // propuestas propias es lectura; añadir a Mis proveedores y proponer
  // es escritura de negocio (employee lee, no añade ni propone).
  if (path === '/api/supplier-directory' || path.startsWith('/api/supplier-directory/')) {
    return method === 'GET' || method === 'HEAD' ? 'business:read' : 'business:write';
  }
  if (method === 'GET' || method === 'HEAD') return 'business:read';
  if (method === 'POST' && READ_ONLY_POSTS.has(path)) return 'business:read';
  return 'business:write';
}

export const canAccess = (role: TenantRole, needed: Requirement): boolean =>
  needed === 'public' || needed === 'authenticated' || hasPermission(role, needed);

/** Peticiones que no cambian nada aunque usen POST: no se anotan en el registro de actividad. */
export const isReadOnlyPost = (method: string, pathname: string): boolean =>
  method === 'POST' && READ_ONLY_POSTS.has(pathname.replace(/\/+$/, ''));

// ───── Compatibilidad con la tabla anterior (roles heredados) ─────
export type LegacyRequirement = 'public' | Role;

export function requiredRole(method: string, pathname: string): LegacyRequirement {
  const needed = requiredPermission(method, pathname);
  if (needed === 'public') return 'public';
  if (needed === 'authenticated' || needed === 'business:read') return 'viewer';
  if (needed === 'business:write') return 'manager';
  return 'owner';
}

export const hasRole = (role: Role, needed: Role): boolean => ROLE_RANK[role] >= ROLE_RANK[needed];
