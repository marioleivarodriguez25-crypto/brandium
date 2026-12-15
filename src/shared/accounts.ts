/** Tipos y reglas compartidas de cuentas, permisos y ajustes del negocio (Fase 7). */

export const ROLES = ['owner', 'manager', 'viewer'] as const;
export type Role = (typeof ROLES)[number];

export const ROLE_LABELS: Record<Role, string> = { owner: 'Propietario', manager: 'Gestor', viewer: 'Solo lectura' };
export const ROLE_RANK: Record<Role, number> = { viewer: 1, manager: 2, owner: 3 };

export interface UserRecord {
  id: string;
  email: string;
  name: string;
  role: Role;
  passwordHash: string;
  active: boolean;
  createdAt: string;
  updatedAt: string;
  lastLoginAt: string | null;
}

/** Usuario tal y como sale por la API: nunca incluye el hash de la contraseña. */
export interface PublicUser {
  id: string;
  email: string;
  name: string;
  role: Role;
  active: boolean;
  createdAt: string;
  lastLoginAt: string | null;
}

export interface SessionRecord {
  id: string; // SHA-256 del token (el token en claro solo vive en la cookie)
  userId: string;
  createdAt: string;
  expiresAt: string;
  lastSeenAt: string;
}

export interface AuditEntry {
  id: number;
  at: string;
  userId: string | null;
  userName: string;
  action: string;
  entity: string | null;
  entityId: string | null;
  detail: string;
}

export interface BusinessSettings {
  businessName: string;
  legalName: string;
  taxId: string;
  address: string;
  phone: string;
  email: string;
  defaultVatPct: string;
  defaultTargetFoodCostPct: string;
  /** Objetivo de ingresos mensuales sin IVA (opcional). */
  monthlyIncomeTarget: string | null;
}

export const DEFAULT_SETTINGS: BusinessSettings = {
  businessName: '',
  legalName: '',
  taxId: '',
  address: '',
  phone: '',
  email: '',
  defaultVatPct: '10',
  defaultTargetFoodCostPct: '30',
  monthlyIncomeTarget: null,
};

export const PASSWORD_MIN = 10;
export const PASSWORD_MAX = 200;
