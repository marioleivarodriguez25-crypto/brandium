/**
 * Tipos y reglas compartidas de multi-tenancy (S2).
 *
 * Una empresa (tenant) es la unidad de aislamiento: todos sus datos llevan tenant_id y en
 * PostgreSQL están protegidos por Row Level Security. Un usuario puede pertenecer a varias
 * empresas mediante membresías, con un rol distinto en cada una.
 */

/** Empresa histórica: los datos anteriores a S2 se asignan a este tenant en la migración. */
export const DEFAULT_TENANT_ID = '00000000-0000-4000-8000-000000000001';
export const DEFAULT_TENANT_NAME = 'Empresa principal';

export const TENANT_ROLES = ['owner', 'admin', 'manager', 'employee'] as const;
export type TenantRole = (typeof TENANT_ROLES)[number];

export const TENANT_ROLE_LABELS: Record<TenantRole, string> = {
  owner: 'Propietario',
  admin: 'Administrador',
  manager: 'Gestor',
  employee: 'Empleado',
};

export const TENANT_ROLE_RANK: Record<TenantRole, number> = { employee: 1, manager: 2, admin: 3, owner: 4 };

/** Permisos explícitos por rol de empresa. Nada de permisos personalizados todavía (S2). */
export const PERMISSIONS = [
  'business:read', // consultar cocina, inventario, compras, finanzas, informes e IA
  'business:write', // crear/editar/borrar datos del negocio
  'settings:write', // datos y objetivos de la empresa
  'members:read', // ver miembros de la empresa
  'members:write', // invitar, cambiar roles y retirar miembros (nunca al propietario)
  'audit:read', // registro de actividad de la empresa
  'tenant:admin', // renombrar/suspender la empresa, copias y restauración
  'billing:read', // ver plan, estado de la suscripción y facturas (S4)
  'billing:write', // contratar, cambiar de plan, cancelar/reactivar, portal de Stripe (S4)
  'privacy:manage', // gestionar solicitudes de derechos e incidentes de la empresa (S6)
  'privacy:export', // exportar los datos de la empresa y solicitar su eliminación (S6)
  'beta:manage', // ver y gestionar todo el feedback beta de la empresa (S8)
] as const;
export type Permission = (typeof PERMISSIONS)[number];

export const ROLE_PERMISSIONS: Record<TenantRole, readonly Permission[]> = {
  owner: PERMISSIONS,
  admin: ['business:read', 'business:write', 'settings:write', 'members:read', 'members:write', 'audit:read', 'billing:read', 'billing:write', 'privacy:manage', 'privacy:export', 'beta:manage'],
  manager: ['business:read', 'business:write', 'billing:read'],
  employee: ['business:read', 'billing:read'],
};

export const hasPermission = (role: TenantRole, permission: Permission): boolean =>
  ROLE_PERMISSIONS[role].includes(permission);

export type TenantStatus = 'active' | 'suspended';

export interface Tenant {
  id: string;
  /** Nombre comercial. */
  name: string;
  /** Razón social (opcional). */
  legalName: string | null;
  status: TenantStatus;
  /** Configuración propia de la empresa (clave/valor, p. ej. moneda o zona horaria futuras). */
  config: Record<string, string>;
  createdAt: string;
  updatedAt: string;
}

export interface Membership {
  tenantId: string;
  userId: string;
  role: TenantRole;
  createdAt: string;
  updatedAt: string;
}

/** Membresía tal y como sale por la API, con la empresa y el usuario ya resueltos. */
export interface MembershipView {
  tenant: Tenant;
  userId: string;
  email: string;
  name: string;
  role: TenantRole;
  active: boolean;
  createdAt: string;
}

export type InvitationStatus = 'pending' | 'accepted' | 'revoked' | 'expired';

export interface Invitation {
  id: string;
  tenantId: string;
  email: string;
  role: TenantRole;
  /** SHA-256 del token de invitación (el token en claro solo se devuelve una vez al crearla). */
  tokenHash: string;
  status: InvitationStatus;
  invitedBy: string | null;
  expiresAt: string;
  acceptedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Contexto de la petición: empresa activa, usuario y rol EN ESA empresa. */
export interface TenantContext {
  tenantId: string;
  userId: string | null;
  role: TenantRole;
}
