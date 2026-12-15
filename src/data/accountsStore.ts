import type { AuditEntry, SessionRecord, UserRecord } from '../shared/accounts.ts';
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
  createUser(user: UserRecord): Promise<void>;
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

  getSettings(): Promise<Record<string, string>>;
  setSettings(values: Record<string, string>, updatedAt: string): Promise<void>;

  addAudit(entry: Omit<AuditEntry, 'id'>): Promise<void>;
  listAudit(filter: { limit: number; beforeId?: number; userId?: string; q?: string }): Promise<AuditEntry[]>;

  /** Copia consistente de toda la base de datos en `targetPath` (no debe existir). */
  backupTo(targetPath: string): Promise<void>;
  schemaVersion(): number;
}
