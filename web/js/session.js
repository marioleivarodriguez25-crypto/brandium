// Estado de la sesión: usuario actual y ajustes del negocio (valores por defecto de los formularios).
import { api } from './api.js';

export const ROLE_LABELS = { owner: 'Propietario', manager: 'Gestor', viewer: 'Solo lectura' };
export const TENANT_ROLE_LABELS = { owner: 'Propietario', admin: 'Administrador', manager: 'Gestor', employee: 'Empleado' };
const RANK = { viewer: 1, manager: 2, owner: 3 };
const TENANT_RANK = { employee: 1, manager: 2, admin: 3, owner: 4 };

const DEFAULTS = { businessName: '', defaultVatPct: '10', defaultTargetFoodCostPct: '30', monthlyIncomeTarget: null };

export const session = { user: null, tenant: null, tenantRole: null, memberships: [], settings: { ...DEFAULTS } };

export const can = (role) => !session.user || RANK[session.user.role] >= RANK[role];

export async function refreshSettings() {
  try {
    session.settings = { ...DEFAULTS, ...(await api.settings()) };
  } catch {
    /* se mantienen los valores por defecto */
  }
  return session.settings;
}

export function setUser(user) {
  session.user = user;
  document.body.dataset.role = user ? user.role : '';
}

/** Guarda usuario + empresa activa + membresías tal como los valida el servidor. */
export function setSession({ user = null, tenant = null, tenantRole = null, memberships = [] } = {}) {
  setUser(user);
  session.tenant = tenant;
  session.tenantRole = tenantRole ?? user?.tenantRole ?? null;
  session.memberships = memberships ?? [];
  document.body.dataset.tenantRole = session.tenantRole ?? '';
}

/** ¿El rol en la empresa activa alcanza el mínimo pedido? (employee < manager < admin < owner) */
export const canTenant = (role) => !session.user || (TENANT_RANK[session.tenantRole] ?? 0) >= (TENANT_RANK[role] ?? 99);
