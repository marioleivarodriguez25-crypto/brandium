import type { FeedbackKind, FeedbackModule, FeedbackSeverity, FeedbackStatus } from '../shared/beta.ts';

/**
 * Persistencia de la beta privada (S8): feedback de clientes piloto.
 * Implementaciones: PostgreSQL (migración 0007, RLS + FORCE), SQLite (v9,
 * aislamiento por tenant_id en consultas) y memoria (demo). Todas las
 * operaciones usan la empresa activa del contexto validado, nunca un tenant
 * elegido por el cliente: un establecimiento no ve el feedback de otro.
 */

export interface FeedbackRecord {
  id: string;
  tenantId: string;
  authorUserId: string;
  kind: FeedbackKind;
  severity: FeedbackSeverity;
  module: FeedbackModule;
  status: FeedbackStatus;
  title: string;
  details: string;
  /** Satisfacción declarada 1-5 cuando el comentario la incluye; null si no. */
  satisfaction: number | null;
  resolution: string | null;
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
}

export interface BetaStore {
  createFeedback(f: FeedbackRecord): Promise<void>;
  /** Feedback de la empresa activa, más reciente primero. */
  listFeedback(): Promise<FeedbackRecord[]>;
  getFeedback(id: string): Promise<FeedbackRecord | null>;
  updateFeedback(f: FeedbackRecord): Promise<boolean>;
}
