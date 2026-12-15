import type { BillingInterval, PlanId, SubscriptionStatus } from '../shared/billing.ts';

/**
 * Persistencia de facturación (S4). Stripe es la fuente de verdad; estas tablas
 * guardan una representación sincronizada (vía webhooks y respuestas de la API)
 * para decidir entitlements sin llamar a Stripe en cada petición.
 *
 * Implementaciones: PostgreSQL (migración 0004, RLS + FORCE como en S2), SQLite
 * (v6, aislamiento por tenant_id en las consultas) y memoria (demo). Las tres
 * cumplen este mismo contrato; el servicio no sabe cuál hay debajo.
 *
 * Contexto: las operaciones de empresa usan el tenant del contexto validado
 * (runWithTenant), igual que el resto de repositorios. Las de webhook reciben el
 * tenant explícito porque llegan sin sesión: se resuelve desde el cliente de
 * Stripe (metadata + billing_customers) y se ejecuta dentro de ese contexto.
 */

export interface BillingCustomerRecord {
  tenantId: string;
  stripeCustomerId: string;
  email: string | null;
  name: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SubscriptionRecord {
  id: string;
  tenantId: string;
  stripeSubscriptionId: string;
  stripeCustomerId: string;
  stripePriceId: string | null;
  planId: PlanId | null;
  interval: BillingInterval | null;
  status: SubscriptionStatus;
  currentPeriodStart: string | null;
  currentPeriodEnd: string | null;
  trialStart: string | null;
  trialEnd: string | null;
  cancelAtPeriodEnd: boolean;
  cancelAt: string | null;
  canceledAt: string | null;
  /** Cuándo se detectó el primer pago fallido del ciclo actual (para la gracia). */
  paymentFailedAt: string | null;
  /** created del último evento de Stripe aplicado: frena eventos fuera de orden. */
  lastEventAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PaymentRecord {
  id: string;
  tenantId: string;
  stripeInvoiceId: string;
  stripeSubscriptionId: string | null;
  stripeCustomerId: string | null;
  number: string | null;
  status: string | null; // draft|open|paid|uncollectible|void (Stripe)
  amountDueCents: number;
  amountPaidCents: number;
  currency: string;
  periodStart: string | null;
  periodEnd: string | null;
  hostedInvoiceUrl: string | null;
  invoicePdfUrl: string | null;
  paidAt: string | null;
  lastEventAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface BillingEventRecord {
  /** id del evento en Stripe (evt_…): clave de idempotencia. */
  stripeEventId: string;
  type: string;
  tenantId: string | null;
  /** created del evento en Stripe (ISO). */
  eventCreatedAt: string;
  processedAt: string;
  outcome: 'processed' | 'ignored' | 'duplicate' | 'stale' | 'error';
  detail: string;
}

export interface TrialRecord {
  tenantId: string;
  planId: PlanId;
  startedAt: string;
  endsAt: string;
  /** Correo (hash SHA-256) que consumió la prueba: anti-abuso básico. */
  emailHash: string;
  convertedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface BillingStore {
  // ───── Cliente de Stripe por empresa (contexto = empresa activa) ─────
  getBillingCustomer(): Promise<BillingCustomerRecord | null>;
  upsertBillingCustomer(record: BillingCustomerRecord): Promise<void>;
  /** Resolución para webhooks (sin sesión): qué empresa es este cliente de Stripe. */
  findTenantByStripeCustomer(stripeCustomerId: string): Promise<string | null>;

  // ───── Suscripciones (contexto = empresa activa) ─────
  /** La suscripción vigente de la empresa (la más reciente no terminal, o la última). */
  getCurrentSubscription(): Promise<SubscriptionRecord | null>;
  getSubscriptionByStripeId(stripeSubscriptionId: string): Promise<SubscriptionRecord | null>;
  upsertSubscription(record: SubscriptionRecord): Promise<void>;

  // ───── Facturas/pagos sincronizados (contexto = empresa activa) ─────
  listPaymentRecords(limit?: number): Promise<PaymentRecord[]>;
  upsertPaymentRecord(record: PaymentRecord): Promise<void>;

  // ───── Eventos de webhook (idempotencia; sin contexto de empresa) ─────
  /**
   * Registra el evento si no existía. Devuelve true si es nuevo (hay que procesarlo)
   * y false si ya estaba (duplicado: no se reprocesa). Atómico en cada implementación.
   */
  recordBillingEvent(event: BillingEventRecord): Promise<boolean>;
  updateBillingEventOutcome(stripeEventId: string, outcome: BillingEventRecord['outcome'], detail: string, tenantId: string | null): Promise<void>;
  listBillingEvents(limit?: number): Promise<BillingEventRecord[]>;

  // ───── Prueba gratuita (contexto = empresa activa) ─────
  getTrial(): Promise<TrialRecord | null>;
  upsertTrial(record: TrialRecord): Promise<void>;
  /** Anti-abuso: ¿ese correo (hash) ya consumió una prueba en otra empresa? */
  trialExistsForEmailHash(emailHash: string, exceptTenantId: string): Promise<boolean>;
}
