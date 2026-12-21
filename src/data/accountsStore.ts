import type { AuditEntry, AuthTokenPurpose, AuthTokenRecord, NotificationRecord, RecoveryCodeRecord, SessionRecord, TwoFactorRecord, UserRecord } from '../shared/accounts.ts';
import type { Invitation, Membership, MembershipView, Tenant, TenantRole } from '../shared/tenancy.ts';

/**
 * Persistencia de cuentas, sesiones, ajustes y registro de actividad (Fase 7).
 * Interfaz aparte de `Repository` para que el resto de la aplicación no dependa de ella.
 */
export interface AccountsStore {
  countUsers(): Promise<number>;
  listUsers(): Promise<UserRecord[]>;
  getUser(id: string): Promise<UserRecord | null>;
  findUserByEmail(email: string): Promise<UserRecord | null>;
  /**
   * Crea el usuario y, salvo `skipMembership`, su membresía en la empresa activa del
   * contexto con el rol heredado equivalente. El registro público (S3) usa
   * `skipMembership`: la membresía la crea después con la empresa nueva o la invitación.
   */
  createUser(user: UserRecord, opts?: { skipMembership?: boolean }): Promise<void>;
  updateUser(user: UserRecord): Promise<boolean>;
  countActiveOwners(): Promise<number>;

  // ───── Empresas y membresías (S2) ─────
  createTenant(tenant: Tenant): Promise<void>;
  countTenants(): Promise<number>;
  getTenant(id: string): Promise<Tenant | null>;
  updateTenant(tenant: Tenant): Promise<boolean>;
  /** Empresas a las que pertenece el usuario, con su rol en cada una. */
  listMembershipsForUser(userId: string): Promise<MembershipView[]>;
  /** Miembros de una empresa. */
  listMembers(tenantId: string): Promise<MembershipView[]>;
  getMembership(tenantId: string, userId: string): Promise<Membership | null>;
  upsertMembership(membership: Membership): Promise<void>;
  deleteMembership(tenantId: string, userId: string): Promise<boolean>;
  countTenantOwners(tenantId: string): Promise<number>;

  createInvitation(invitation: Invitation): Promise<void>;
  getInvitationByTokenHash(tokenHash: string): Promise<Invitation | null>;
  listInvitations(tenantId: string): Promise<Invitation[]>;
  updateInvitation(invitation: Invitation): Promise<boolean>;

  createSession(session: SessionRecord): Promise<void>;
  setSessionTenant(sessionId: string, tenantId: string | null): Promise<void>;
  getSession(id: string): Promise<SessionRecord | null>;
  touchSession(id: string, lastSeenAt: string, expiresAt: string): Promise<void>;
  deleteSession(id: string): Promise<void>;
  /** Borra todas las sesiones de un usuario salvo (opcionalmente) una. */
  deleteUserSessions(userId: string, exceptId?: string): Promise<void>;
  deleteExpiredSessions(nowIso: string): Promise<void>;
  /** Sesiones vivas de un usuario (configuración de seguridad, S3). */
  listUserSessions(userId: string): Promise<SessionRecord[]>;

  // ───── Tokens de correo y límites persistentes (S3) ─────
  // Identidad global, como users/sessions: sin tenant_id ni RLS (la verificación y la
  // recuperación ocurren antes de elegir empresa). Ver docs/AUTH.md.
  createAuthToken(token: AuthTokenRecord): Promise<void>;
  getAuthTokenByHash(tokenHash: string): Promise<AuthTokenRecord | null>;
  /** Consume el token de forma atómica: true solo si estaba sin usar. */
  consumeAuthToken(id: string, usedAt: string): Promise<boolean>;
  /** Invalida los tokens sin usar de un usuario y propósito (salvo, opcionalmente, uno). */
  invalidateAuthTokens(userId: string, purpose: AuthTokenPurpose, usedAt: string, exceptId?: string): Promise<void>;
  /**
   * Eventos para rate-limit persistente (fallos de login, registro, recuperación…).
   * La clave llega ya hasheada (SHA-256) desde el servicio: no se guardan correos ni IPs en claro.
   */
  recordAuthEvent(keyHash: string, atIso: string): Promise<void>;
  countAuthEvents(keyHash: string, sinceIso: string): Promise<number>;
  pruneAuthEvents(beforeIso: string): Promise<void>;
  /** Borra los eventos de una clave (p. ej. fallos de login tras entrar bien). */
  clearAuthEvents(keyHash: string): Promise<void>;

  // ───── Verificación en dos pasos TOTP (identidad global, sin tenant_id ni RLS,
  // como auth_tokens: el login ocurre antes de elegir empresa). El secreto llega
  // ya cifrado desde el servicio y los códigos de recuperación ya hasheados:
  // la persistencia nunca ve ninguno de los dos en claro.
  getTwoFactor(userId: string): Promise<TwoFactorRecord | null>;
  /** Guarda/actualiza la activación pendiente (no pisa una ya activada: lo garantiza el servicio). */
  savePendingTwoFactor(record: TwoFactorRecord): Promise<void>;
  /** Activa el 2FA y sustituye los códigos de recuperación, en una sola operación. */
  activateTwoFactor(record: TwoFactorRecord, recoveryCodes: RecoveryCodeRecord[]): Promise<void>;
  /** Desactiva el 2FA: borra el registro y todos sus códigos de recuperación. */
  disableTwoFactor(userId: string): Promise<void>;
  /** Sustituye todos los códigos de recuperación (los anteriores dejan de valer). */
  replaceRecoveryCodes(userId: string, recoveryCodes: RecoveryCodeRecord[]): Promise<void>;
  /** Consume un código de recuperación de forma atómica: true solo si estaba sin usar. */
  consumeRecoveryCode(userId: string, codeHash: string, usedAt: string): Promise<boolean>;
  /** Códigos de recuperación que quedan sin usar. */
  countUnusedRecoveryCodes(userId: string): Promise<number>;
  /**
   * Marca un contador TOTP como usado solo si es mayor que el último aceptado
   * (anti-replay atómico). True si este código era el primero en usarlo.
   */
  markTotpCounterUsed(userId: string, counter: number, updatedAt: string): Promise<boolean>;

  // ───── Notificaciones persistentes por empresa (S5) ─────
  /** Inserta si no existe ya una con esa dedupeKey en la empresa activa. True si se creó. */
  createNotification(n: NotificationRecord): Promise<boolean>;
  listNotifications(limit: number): Promise<NotificationRecord[]>;
  countUnreadNotifications(): Promise<number>;
  markNotificationRead(id: string, readAt: string): Promise<boolean>;
  markAllNotificationsRead(readAt: string): Promise<number>;
  /**
   * Solo ids de empresas activas, para el worker de notificaciones del
   * servidor: ningún dato de empresa sale por aquí. En PostgreSQL es la
   * función estrecha SECURITY DEFINER de 0017 (como la de informes
   * programados en 0010); el resto sigue bajo RLS por empresa.
   */
  listActiveTenantIds(): Promise<string[]>;

  getSettings(): Promise<Record<string, string>>;
  setSettings(values: Record<string, string>, updatedAt: string): Promise<void>;

  addAudit(entry: Omit<AuditEntry, 'id'>): Promise<void>;
  listAudit(filter: { limit: number; beforeId?: number; userId?: string; q?: string }): Promise<AuditEntry[]>;

  /** Copia consistente de toda la base de datos en `targetPath` (no debe existir). */
  backupTo(targetPath: string): Promise<void>;
  schemaVersion(): number;
}
