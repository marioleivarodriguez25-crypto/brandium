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
  /** Cuándo verificó su correo (S3). Null = sin verificar: no puede iniciar sesión.
   *  Los usuarios anteriores a S3 y el primer propietario nacen verificados. */
  emailVerifiedAt: string | null;
  createdAt: string;
  updatedAt: string;
  lastLoginAt: string | null;
}

/** Usuario tal y como sale por la API: nunca incluye el hash de la contraseña. */
export interface PublicUser {
  id: string;
  email: string;
  name: string;
  /** Rol efectivo heredado (owner/manager/viewer) derivado del rol en la empresa activa. */
  role: Role;
  /** Rol real en la empresa activa (S2): owner/admin/manager/employee. */
  tenantRole?: string;
  active: boolean;
  /** Estado de verificación del correo (S3), para la configuración de seguridad. */
  emailVerified: boolean;
  emailVerifiedAt: string | null;
  createdAt: string;
  lastLoginAt: string | null;
}

export interface SessionRecord {
  id: string; // SHA-256 del token (el token en claro solo vive en la cookie)
  userId: string;
  /** Empresa activa elegida en esta sesión (S2). El servidor la revalida contra las membresías en cada petición. */
  activeTenantId?: string | null;
  createdAt: string;
  expiresAt: string;
  lastSeenAt: string;
}

/** Para qué sirve un token de autenticación enviado por correo (S3). */
export type AuthTokenPurpose = 'verify_email' | 'password_reset';

/**
 * Token de un solo uso (verificación de correo o recuperación de contraseña).
 * En la base solo vive el SHA-256 del token; el token en claro solo viaja en el correo.
 */
export interface AuthTokenRecord {
  id: string;
  userId: string;
  purpose: AuthTokenPurpose;
  tokenHash: string;
  expiresAt: string;
  /** Cuándo se consumió o se invalidó. Null = todavía utilizable (si no ha caducado). */
  usedAt: string | null;
  createdAt: string;
}

export interface AuditEntry {
  id: number;
  /** Empresa a la que pertenece el registro (S2). Null solo en registros globales anteriores a S2. */
  tenantId?: string | null;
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
  // ───── Perfil del establecimiento (S5, onboarding y configuración) ─────
  establishmentType: string;
  country: string;
  currency: string;
  timezone: string;
  employeesCount: string;
  locationsCount: string;
  serviceType: string;
  fiscalRegime: string;
  costPreferences: string;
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
  establishmentType: '',
  country: 'ES',
  currency: 'EUR',
  timezone: 'Europe/Madrid',
  employeesCount: '',
  locationsCount: '1',
  serviceType: '',
  fiscalRegime: '',
  costPreferences: '',
};

export const PASSWORD_MIN = 10;
export const PASSWORD_MAX = 200;

/** Notificación persistente de una empresa (S5). Solo nace de hechos reales del tenant. */
export type NotificationKind = 'finance' | 'food_cost' | 'inventory' | 'subscription' | 'invitation' | 'admin';
export interface NotificationRecord {
  id: string;
  tenantId: string;
  /** Clave de deduplicación dentro de la empresa: el mismo hecho no se notifica dos veces. */
  dedupeKey: string;
  kind: NotificationKind;
  severity: 'info' | 'warn' | 'bad';
  title: string;
  body: string;
  /** Ruta interna (hash) a la que lleva la notificación, o null. */
  link: string | null;
  readAt: string | null;
  createdAt: string;
}
