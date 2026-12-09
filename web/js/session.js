// Estado de la sesión: usuario actual y ajustes del negocio (valores por defecto de los formularios).
import { api } from './api.js';

export const ROLE_LABELS = { owner: 'Propietario', manager: 'Gestor', viewer: 'Solo lectura' };
const RANK = { viewer: 1, manager: 2, owner: 3 };

const DEFAULTS = { businessName: '', defaultVatPct: '10', defaultTargetFoodCostPct: '30', monthlyIncomeTarget: null };

export const session = { user: null, settings: { ...DEFAULTS } };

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
