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
export const TENANT_ROLES = ['owner', 'admin', 'manager', 'employee'];
export const TENANT_ROLE_LABELS = {
    owner: 'Propietario',
    admin: 'Administrador',
    manager: 'Gestor',
    employee: 'Empleado',
};
export const TENANT_ROLE_RANK = { employee: 1, manager: 2, admin: 3, owner: 4 };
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
];
export const ROLE_PERMISSIONS = {
    owner: PERMISSIONS,
    admin: ['business:read', 'business:write', 'settings:write', 'members:read', 'members:write', 'audit:read', 'billing:read', 'billing:write', 'privacy:manage', 'privacy:export', 'beta:manage'],
    manager: ['business:read', 'business:write', 'billing:read'],
    employee: ['business:read', 'billing:read'],
};
export const hasPermission = (role, permission) => ROLE_PERMISSIONS[role].includes(permission);
