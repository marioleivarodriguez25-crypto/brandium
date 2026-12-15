import type { Role } from '../shared/accounts.ts';
import { ROLE_RANK } from '../shared/accounts.ts';

/**
 * Qué rol mínimo exige cada petición. Se decide por método y ruta, en un solo sitio, para que
 * añadir una ruta nueva sin pensar en permisos no la deje abierta: lo desconocido exige "gestor"
 * si modifica datos y "lector" si solo lee.
 */
const READ_ONLY_POSTS = new Set(['/api/ai/ask', '/api/ai/scenario', '/api/compare']);

export type Requirement = 'public' | Role;

export function requiredRole(method: string, pathname: string): Requirement {
  const path = pathname.replace(/\/+$/, '') || '/';
  if (path === '/api/health') return 'public';
  if (path === '/api/auth/status' || path === '/api/auth/login' || path === '/api/auth/setup') return 'public';
  if (path.startsWith('/api/auth/')) return 'viewer'; // logout, me, password: cualquier usuario autenticado
  // Zona de administración: solo el propietario (incluye lecturas: copias, registro y usuarios)
  if (path === '/api/users' || path.startsWith('/api/users/')) return 'owner';
  if (path === '/api/audit' || path === '/api/backup' || path.startsWith('/api/backup/') || path === '/api/restore') return 'owner';
  if (path === '/api/demo') return 'owner';
  if (path === '/api/settings') return method === 'GET' ? 'viewer' : 'owner';
  if (method === 'GET' || method === 'HEAD') return 'viewer';
  if (method === 'POST' && READ_ONLY_POSTS.has(path)) return 'viewer';
  return 'manager';
}

export const hasRole = (role: Role, needed: Role): boolean => ROLE_RANK[role] >= ROLE_RANK[needed];

/** Peticiones que no cambian nada aunque usen POST: no se anotan en el registro de actividad. */
export const isReadOnlyPost = (method: string, pathname: string): boolean => method === 'POST' && READ_ONLY_POSTS.has(pathname.replace(/\/+$/, ''));
