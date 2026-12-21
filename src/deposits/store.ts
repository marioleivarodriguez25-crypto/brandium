/**
 * Persistencia de fianzas (depósitos/garantías de hostelería).
 * Implementaciones: PostgreSQL (migraciones 0011 + 0015 proveedor, RLS +
 * FORCE), SQLite (v13 + v17 proveedor, aislamiento por tenant_id en
 * consultas) y memoria (demo). Todas las operaciones usan la empresa activa
 * del contexto validado, nunca un tenant elegido por el cliente.
 *
 * Una fianza NO es gasto ni ingreso: es dinero inmovilizado y recuperable.
 * Por eso vive en su propia tabla y nunca entra en finance_entries ni en el
 * resultado mensual o el Food Cost. Al cerrarla, la parte no devuelta queda
 * registrada como ajuste explícito (retainedAmount + evento), sin inventar
 * asientos contables.
 */

export const DEPOSIT_CONCEPTS = ['rent', 'supplier', 'utility', 'other'] as const;
export type DepositConcept = (typeof DEPOSIT_CONCEPTS)[number];

export const DEPOSIT_CONCEPT_LABELS: Record<DepositConcept, string> = {
  rent: 'Alquiler del local',
  supplier: 'Proveedor',
  utility: 'Suministro',
  other: 'Otro',
};

export const DEPOSIT_STATUSES = ['active', 'returned', 'partially_returned', 'retained'] as const;
export type DepositStatus = (typeof DEPOSIT_STATUSES)[number];

export const DEPOSIT_STATUS_LABELS: Record<DepositStatus, string> = {
  active: 'Activa',
  returned: 'Devuelta',
  partially_returned: 'Devuelta parcial',
  retained: 'Retenida / perdida',
};

/** Evento trazable de una fianza: alta, edición o cierre con sus importes. */
export interface DepositEvent {
  at: string;
  type: 'created' | 'updated' | 'closed' | 'reopened';
  /** Importe de la fianza en ese momento (decimal exacto en texto). */
  amount: string;
  /** Importe devuelto en ese momento, si aplica. */
  returnedAmount: string | null;
  /** Ajuste explícito: parte no devuelta al cerrar (null si no aplica). */
  retainedAmount: string | null;
  status: DepositStatus;
  note: string;
}

export interface DepositRecord {
  id: string;
  tenantId: string;
  /** Local de la fianza (multilocal); si falta, el principal. */
  locationId?: string | null;
  concept: DepositConcept;
  /**
   * Proveedor del catálogo de la empresa vinculado a la fianza, si lo hay.
   * Opcional: alquiler, suministros y fianzas antiguas usan solo el texto
   * libre de contraparte. Si el proveedor se desactiva, el vínculo se
   * conserva; no se puede borrar un proveedor con fianzas vinculadas
   * (RESTRICT), para no perder la fianza ni su historial.
   */
  supplierId?: string | null;
  /** Contraparte: arrendador, proveedor, compañía de suministro… (texto libre). */
  counterparty: string;
  /** Importe entregado, decimal exacto en texto (nunca float). */
  amount: string;
  /** Fecha de entrega (YYYY-MM-DD). */
  deliveredAt: string;
  /** Fecha prevista de vencimiento/devolución (YYYY-MM-DD) o null. */
  dueAt: string | null;
  status: DepositStatus;
  /** Importe efectivamente devuelto (decimal exacto); '0' mientras está activa. */
  returnedAmount: string;
  /** Ajuste explícito al cerrar: amount - returnedAmount si no se devolvió todo; '0' en otro caso. */
  retainedAmount: string;
  /** Fecha de devolución/cierre (YYYY-MM-DD) o null si sigue activa. */
  returnedAt: string | null;
  notes: string;
  events: DepositEvent[];
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DepositsStore {
  createDeposit(r: DepositRecord): Promise<void>;
  listDeposits(): Promise<DepositRecord[]>;
  getDeposit(id: string): Promise<DepositRecord | null>;
  updateDeposit(r: DepositRecord): Promise<boolean>;
  deleteDeposit(id: string): Promise<boolean>;
}
