import type { AuditEntry, SessionRecord, UserRecord } from '../shared/accounts.ts';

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

  createSession(session: SessionRecord): Promise<void>;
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
