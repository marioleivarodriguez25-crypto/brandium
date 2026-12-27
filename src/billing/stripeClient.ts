import type Stripe from 'stripe';
import type { BillingConfig } from './config.ts';

/**
 * Puerto hacia Stripe (S4). El servicio de facturación solo conoce esta interfaz:
 *  - StripeSdkClient: implementación real con el SDK oficial de npm (`stripe`),
 *    cargado de forma perezosa para que la demo en el navegador no lo empaquete.
 *  - UnconfiguredStripeClient: sin claves, todo intento de pago falla de forma
 *    explícita y segura (nunca se simula un cobro).
 *  - En los tests, un doble (fake) en memoria implementa el mismo puerto; la
 *    verificación de firma de webhooks se prueba con la librería real.
 *
 * Solo modo test: la configuración rechaza claves de producción (ver config.ts).
 * Ninguna clave llega al frontend; los importes los fija el Price de Stripe.
 */

export interface StripeCustomerInfo {
  id: string;
  email: string | null;
  name: string | null;
  metadata: Record<string, string>;
}

export interface StripeSubscriptionInfo {
  id: string;
  customerId: string;
  status: string;
  priceId: string | null;
  itemId: string | null;
  currentPeriodStart: string | null;
  currentPeriodEnd: string | null;
  trialStart: string | null;
  trialEnd: string | null;
  cancelAtPeriodEnd: boolean;
  cancelAt: string | null;
  canceledAt: string | null;
  metadata: Record<string, string>;
}

export interface StripeInvoiceInfo {
  id: string;
  customerId: string | null;
  subscriptionId: string | null;
  number: string | null;
  status: string | null;
  amountDueCents: number;
  amountPaidCents: number;
  currency: string;
  periodStart: string | null;
  periodEnd: string | null;
  hostedInvoiceUrl: string | null;
  invoicePdfUrl: string | null;
  paidAt: string | null;
  createdAt: string | null;
}

export interface StripePaymentMethodInfo {
  id: string;
  type: string;
  brand: string | null;
  last4: string | null;
  expMonth: number | null;
  expYear: number | null;
}

export interface CheckoutSessionInfo {
  id: string;
  url: string | null;
  customerId: string | null;
  subscriptionId: string | null;
  status: string | null;
  paymentStatus: string | null;
  clientReferenceId: string | null;
  metadata: Record<string, string>;
}

export interface StripeEventInfo {
  id: string;
  type: string;
  /** created del evento (ISO). */
  createdAt: string;
  livemode: boolean;
  /** data.object tal cual, para normalizar según el tipo. */
  object: Record<string, unknown>;
}

export class StripeUnavailableError extends Error {
  constructor(message = 'Los pagos no están configurados en este servidor (falta la configuración de Stripe en modo test).') {
    super(message);
    this.name = 'StripeUnavailableError';
  }
}

/** Error de Stripe ya traducido a un mensaje seguro para la UI (sin secretos). */
export class StripeApiError extends Error {
  readonly code: string | null;
  readonly retryable: boolean;
  constructor(message: string, opts: { code?: string | null; retryable?: boolean } = {}) {
    super(message);
    this.name = 'StripeApiError';
    this.code = opts.code ?? null;
    this.retryable = opts.retryable ?? false;
  }
}

export interface CreateCheckoutInput {
  customerId: string;
  priceId: string;
  successUrl: string;
  cancelUrl: string;
  clientReferenceId: string;
  trialDays: number;
  metadata: Record<string, string>;
  idempotencyKey: string;
}

export interface StripePort {
  readonly configured: boolean;
  createCustomer(input: {
    email: string; name: string; metadata: Record<string, string>; idempotencyKey: string;
  }): Promise<StripeCustomerInfo>;
  createCheckoutSession(input: CreateCheckoutInput): Promise<CheckoutSessionInfo>;
  createPortalSession(input: { customerId: string; returnUrl: string }): Promise<{ url: string }>;
  retrieveSubscription(subscriptionId: string): Promise<StripeSubscriptionInfo>;
  /** Cambio de plan: sustituye el Price del item, con prorrateo de Stripe. */
  changeSubscriptionPrice(input: {
    subscriptionId: string; itemId: string; priceId: string; idempotencyKey: string;
  }): Promise<StripeSubscriptionInfo>;
  /** Cancelación al final del periodo (reactivable hasta entonces). */
  cancelSubscriptionAtPeriodEnd(subscriptionId: string, idempotencyKey: string): Promise<StripeSubscriptionInfo>;
  reactivateSubscription(subscriptionId: string, idempotencyKey: string): Promise<StripeSubscriptionInfo>;
  listInvoices(customerId: string, limit: number): Promise<StripeInvoiceInfo[]>;
  listPaymentMethods(customerId: string): Promise<StripePaymentMethodInfo[]>;
  /**
   * Verifica la firma de un webhook con la librería de Stripe y devuelve el evento.
   * Lanza StripeApiError si la firma no es válida o falta el secreto.
   */
  constructWebhookEvent(rawBody: Buffer, signatureHeader: string): Promise<StripeEventInfo>;
}

// ───── Normalización de objetos de Stripe (tolera API antigua y nueva) ─────

type Obj = Record<string, unknown>;

const asObj = (v: unknown): Obj => (typeof v === 'object' && v !== null ? (v as Obj) : {});
const asStr = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const asNum = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const isoOf = (v: unknown): string | null => {
  const n = asNum(v);
  return n === null ? null : new Date(n * 1000).toISOString();
};
const idOf = (v: unknown): string | null => asStr(v) ?? asStr(asObj(v).id);
const metadataOf = (v: unknown): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(asObj(v))) if (typeof val === 'string') out[k] = val;
  return out;
};

export function normalizeSubscription(raw: unknown): StripeSubscriptionInfo {
  const s = asObj(raw);
  const items = asObj(s.items);
  const firstItem = asObj(Array.isArray(items.data) ? items.data[0] : undefined);
  const price = asObj(firstItem.price);
  return {
    id: asStr(s.id) ?? '',
    customerId: idOf(s.customer) ?? '',
    status: asStr(s.status) ?? 'incomplete',
    priceId: asStr(price.id),
    itemId: asStr(firstItem.id),
    // API nueva: el periodo vive en el item. API antigua: en la suscripción.
    currentPeriodStart: isoOf(firstItem.current_period_start) ?? isoOf(s.current_period_start),
    currentPeriodEnd: isoOf(firstItem.current_period_end) ?? isoOf(s.current_period_end),
    trialStart: isoOf(s.trial_start),
    trialEnd: isoOf(s.trial_end),
    cancelAtPeriodEnd: s.cancel_at_period_end === true,
    cancelAt: isoOf(s.cancel_at),
    canceledAt: isoOf(s.canceled_at),
    metadata: metadataOf(s.metadata),
  };
}

export function normalizeInvoice(raw: unknown): StripeInvoiceInfo {
  const inv = asObj(raw);
  const parent = asObj(inv.parent);
  const subDetails = asObj(parent.subscription_details);
  const transitions = asObj(inv.status_transitions);
  return {
    id: asStr(inv.id) ?? '',
    customerId: idOf(inv.customer),
    // API nueva: parent.subscription_details.subscription. Antigua: invoice.subscription.
    subscriptionId: idOf(subDetails.subscription) ?? idOf(inv.subscription),
    number: asStr(inv.number),
    status: asStr(inv.status),
    amountDueCents: asNum(inv.amount_due) ?? 0,
    amountPaidCents: asNum(inv.amount_paid) ?? 0,
    currency: (asStr(inv.currency) ?? 'eur').toLowerCase(),
    periodStart: isoOf(inv.period_start),
    periodEnd: isoOf(inv.period_end),
    hostedInvoiceUrl: asStr(inv.hosted_invoice_url),
    invoicePdfUrl: asStr(inv.invoice_pdf),
    paidAt: isoOf(transitions.paid_at),
    createdAt: isoOf(inv.created),
  };
}

export function normalizeCheckoutSession(raw: unknown): CheckoutSessionInfo {
  const s = asObj(raw);
  return {
    id: asStr(s.id) ?? '',
    url: asStr(s.url),
    customerId: idOf(s.customer),
    subscriptionId: idOf(s.subscription),
    status: asStr(s.status),
    paymentStatus: asStr(s.payment_status),
    clientReferenceId: asStr(s.client_reference_id),
    metadata: metadataOf(s.metadata),
  };
}

export function normalizeEvent(raw: unknown): StripeEventInfo {
  const e = asObj(raw);
  const data = asObj(e.data);
  return {
    id: asStr(e.id) ?? '',
    type: asStr(e.type) ?? '',
    createdAt: isoOf(e.created) ?? new Date(0).toISOString(),
    livemode: e.livemode === true,
    object: asObj(data.object),
  };
}

// ───── Cliente real con el SDK oficial ─────

function translateStripeError(err: unknown): StripeApiError {
  const e = asObj(err);
  const type = asStr(e.type) ?? '';
  const code = asStr(e.code);
  if (err instanceof StripeUnavailableError || err instanceof StripeApiError) return err as StripeApiError;
  if (type === 'StripeCardError') {
    return new StripeApiError('La tarjeta fue rechazada. Revisa el método de pago en el portal de Stripe.', { code });
  }
  if (type === 'StripeRateLimitError' || type === 'StripeConnectionError' || type === 'StripeAPIError') {
    return new StripeApiError('Stripe no responde ahora mismo. Inténtalo de nuevo en unos minutos.', { code, retryable: true });
  }
  if (type === 'StripeAuthenticationError') {
    return new StripeApiError('La configuración de pagos del servidor no es válida. Avisa al administrador.', { code });
  }
  if (type === 'StripeInvalidRequestError') {
    return new StripeApiError('Stripe rechazó la petición. Revisa la configuración de planes y precios.', { code });
  }
  // Nunca se propagan mensajes con claves ni cuerpos completos de Stripe.
  return new StripeApiError('No se pudo completar la operación con Stripe. Inténtalo de nuevo.', { code, retryable: true });
}

export class StripeSdkClient implements StripePort {
  readonly configured = true;
  private readonly config: BillingConfig;
  private clientPromise: Promise<Stripe> | null = null;

  constructor(config: BillingConfig) {
    if (!config.secretKey) throw new StripeUnavailableError();
    this.config = config;
  }

  private async client(): Promise<Stripe> {
    if (!this.clientPromise) {
      this.clientPromise = (async () => {
        // Import perezoso: la demo en el navegador sustituye 'stripe' por un shim
        // que nunca se llega a ejecutar (sin claves no se construye este cliente).
        const mod = await import('stripe');
        const StripeCtor = mod.default;
        return new StripeCtor(this.config.secretKey as string, {
          maxNetworkRetries: 2,
          timeout: 20_000,
          appInfo: { name: 'Brandium', version: '0.1.0' },
        });
      })();
    }
    return this.clientPromise;
  }

  private async call<T>(fn: (stripe: Stripe) => Promise<T>): Promise<T> {
    try {
      return await fn(await this.client());
    } catch (err) {
      throw translateStripeError(err);
    }
  }

  async createCustomer(input: {
    email: string; name: string; metadata: Record<string, string>; idempotencyKey: string;
  }): Promise<StripeCustomerInfo> {
    const customer = await this.call((stripe) => stripe.customers.create(
      { email: input.email, name: input.name, metadata: input.metadata },
      { idempotencyKey: input.idempotencyKey },
    ));
    return {
      id: customer.id,
      email: customer.email ?? null,
      name: customer.name ?? null,
      metadata: metadataOf(customer.metadata),
    };
  }

  async createCheckoutSession(input: CreateCheckoutInput): Promise<CheckoutSessionInfo> {
    const session = await this.call((stripe) => stripe.checkout.sessions.create(
      {
        mode: 'subscription',
        // Checkout ALOJADO por Stripe: Apple Pay aparece en iPhone/Safari sin
        // registrar dominio (el registro de dominio solo hace falta con
        // Elements o Checkout integrado, según docs de Stripe). Las carteras
        // (Apple Pay/Google Pay) van dentro de 'card'; 'sepa_debit' ofrece
        // domiciliación con IBAN en España si está activada en el Dashboard.
        allowed_payment_method_types: ['card', 'sepa_debit'],
        locale: 'es',
        customer: input.customerId,
        client_reference_id: input.clientReferenceId,
        line_items: [{ price: input.priceId, quantity: 1 }],
        success_url: input.successUrl,
        cancel_url: input.cancelUrl,
        allow_promotion_codes: true,
        // Con prueba gratuita se pide método de pago al inicio (payment_method_collection
        // por defecto en Checkout con trial): la conversión es automática y el
        // anti-abuso lo pone el registro de prueba por empresa/correo.
        subscription_data: {
          metadata: input.metadata,
          ...(input.trialDays > 0 ? { trial_period_days: input.trialDays } : {}),
        },
        metadata: input.metadata,
      },
      { idempotencyKey: input.idempotencyKey },
    ));
    return normalizeCheckoutSession(session);
  }

  async createPortalSession(input: { customerId: string; returnUrl: string }): Promise<{ url: string }> {
    const session = await this.call((stripe) => stripe.billingPortal.sessions.create({
      customer: input.customerId,
      return_url: input.returnUrl,
    }));
    return { url: session.url };
  }

  async retrieveSubscription(subscriptionId: string): Promise<StripeSubscriptionInfo> {
    const sub = await this.call((stripe) => stripe.subscriptions.retrieve(subscriptionId));
    return normalizeSubscription(sub);
  }

  async changeSubscriptionPrice(input: {
    subscriptionId: string; itemId: string; priceId: string; idempotencyKey: string;
  }): Promise<StripeSubscriptionInfo> {
    const sub = await this.call((stripe) => stripe.subscriptions.update(
      input.subscriptionId,
      {
        items: [{ id: input.itemId, price: input.priceId }],
        proration_behavior: 'create_prorations',
        cancel_at_period_end: false,
      },
      { idempotencyKey: input.idempotencyKey },
    ));
    return normalizeSubscription(sub);
  }

  async cancelSubscriptionAtPeriodEnd(subscriptionId: string, idempotencyKey: string): Promise<StripeSubscriptionInfo> {
    const sub = await this.call((stripe) => stripe.subscriptions.update(
      subscriptionId,
      { cancel_at_period_end: true },
      { idempotencyKey },
    ));
    return normalizeSubscription(sub);
  }

  async reactivateSubscription(subscriptionId: string, idempotencyKey: string): Promise<StripeSubscriptionInfo> {
    const sub = await this.call((stripe) => stripe.subscriptions.update(
      subscriptionId,
      { cancel_at_period_end: false },
      { idempotencyKey },
    ));
    return normalizeSubscription(sub);
  }

  async listInvoices(customerId: string, limit: number): Promise<StripeInvoiceInfo[]> {
    const page = await this.call((stripe) => stripe.invoices.list({ customer: customerId, limit }));
    return page.data.map(normalizeInvoice);
  }

  async listPaymentMethods(customerId: string): Promise<StripePaymentMethodInfo[]> {
    const page = await this.call((stripe) => stripe.paymentMethods.list({ customer: customerId, type: 'card' }));
    return page.data.map((pm) => ({
      id: pm.id,
      type: pm.type,
      brand: pm.card?.brand ?? null,
      last4: pm.card?.last4 ?? null,
      expMonth: pm.card?.exp_month ?? null,
      expYear: pm.card?.exp_year ?? null,
    }));
  }

  async constructWebhookEvent(rawBody: Buffer, signatureHeader: string): Promise<StripeEventInfo> {
    if (!this.config.webhookSecret) {
      throw new StripeApiError('Webhook sin secreto configurado: se rechaza.', { code: 'webhook_not_configured' });
    }
    const stripe = await this.client();
    try {
      // Verificación de firma REAL con la librería oficial (tolerancia por defecto 300 s).
      const event = stripe.webhooks.constructEvent(rawBody, signatureHeader, this.config.webhookSecret);
      return normalizeEvent(event);
    } catch {
      throw new StripeApiError('Firma de webhook no válida.', { code: 'invalid_signature' });
    }
  }
}

/** Sin claves: los pagos están apagados y cualquier intento falla de forma explícita. */
export class UnconfiguredStripeClient implements StripePort {
  readonly configured = false;
  private fail(): never {
    throw new StripeUnavailableError();
  }
  async createCustomer(): Promise<never> { return this.fail(); }
  async createCheckoutSession(): Promise<never> { return this.fail(); }
  async createPortalSession(): Promise<never> { return this.fail(); }
  async retrieveSubscription(): Promise<never> { return this.fail(); }
  async changeSubscriptionPrice(): Promise<never> { return this.fail(); }
  async cancelSubscriptionAtPeriodEnd(): Promise<never> { return this.fail(); }
  async reactivateSubscription(): Promise<never> { return this.fail(); }
  async listInvoices(): Promise<never> { return this.fail(); }
  async listPaymentMethods(): Promise<never> { return this.fail(); }
  async constructWebhookEvent(): Promise<never> {
    throw new StripeApiError('Webhook recibido sin Stripe configurado: se rechaza.', { code: 'webhook_not_configured' });
  }
}

export function stripeClientFromConfig(config: BillingConfig): StripePort {
  return config.mode === 'test' && config.secretKey
    ? new StripeSdkClient(config)
    : new UnconfiguredStripeClient();
}
