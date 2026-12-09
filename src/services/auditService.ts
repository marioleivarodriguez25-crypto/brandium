import type { AccountsStore } from '../data/accountsStore.ts';
import type { AuditEntry, PublicUser } from '../shared/accounts.ts';

export interface AuditInput {
  user: Pick<PublicUser, 'id' | 'name'> | null;
  /** Nombre libre cuando no hay usuario (p. ej. intento de acceso fallido). */
  userName?: string;
  action: string;
  entity?: string | null;
  entityId?: string | null;
  detail?: string;
}

/** Registro de quién hizo qué. Solo se añaden filas: no hay API para modificarlas ni borrarlas. */
export class AuditService {
  private readonly store: AccountsStore;
  private readonly now: () => Date;
  constructor(store: AccountsStore, now: () => Date = () => new Date()) {
    this.store = store;
    this.now = now;
  }

  async record(e: AuditInput): Promise<void> {
    try {
      await this.store.addAudit({
        at: this.now().toISOString(), userId: e.user?.id ?? null, userName: e.user?.name ?? e.userName ?? 'Sistema',
        action: e.action, entity: e.entity ?? null, entityId: e.entityId ?? null, detail: (e.detail ?? '').slice(0, 300),
      });
    } catch (err) {
      // El registro nunca debe tumbar la operación del usuario, pero el fallo no se esconde.
      console.error('[audit] no se pudo registrar:', err instanceof Error ? err.message : err);
    }
  }

  list(filter: { limit?: number; beforeId?: number; userId?: string; q?: string }): Promise<AuditEntry[]> {
    return this.store.listAudit({
      limit: Math.min(Math.max(filter.limit ?? 100, 1), 500),
      ...(filter.beforeId !== undefined ? { beforeId: filter.beforeId } : {}),
      ...(filter.userId ? { userId: filter.userId } : {}),
      ...(filter.q ? { q: filter.q.slice(0, 80) } : {}),
    });
  }
}
