import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Stripe from 'stripe';
import { SqliteRepository } from '../src/data/sqlite.ts';
import { KitchenService } from '../src/services/kitchenService.ts';
import { PurchasingService } from '../src/services/purchasingService.ts';
import { AuthService } from '../src/services/authService.ts';
import { SettingsService } from '../src/services/settingsService.ts';
import { AuditService } from '../src/services/auditService.ts';
import { BackupService } from '../src/services/backupService.ts';
import { BillingService } from '../src/services/billingService.ts';
import { createApp } from '../src/server/http.ts';
import { requiredPermission } from '../src/server/permissions.ts';
import { billingConfigFromEnv, type BillingConfig } from '../src/billing/config.ts';
import {
  StripeApiError, StripeSdkClient, UnconfiguredStripeClient,
  type CheckoutSessionInfo, type CreateCheckoutInput, type StripeCustomerInfo,
  type StripeEventInfo, type StripeInvoiceInfo, type StripePaymentMethodInfo,
  type StripePort, type StripeSubscriptionInfo,
} from '../src/billing/stripeClient.ts';
import { computeEntitlement } from '../src/billing/entitlement.ts';
import { PLANS } from '../src/shared/billing.ts';
import { DEFAULT_TENANT_ID, type TenantContext } from '../src/shared/tenancy.ts';
import { runWithTenant } from '../src/tenancy/context.ts';
import type { SubscriptionRecord } from '../src/billing/store.ts';

/**
 * S4 · Stripe Billing (modo test).
 *
 * HONESTIDAD: no hay claves de Stripe en este entorno, así que NO se ejecuta nada
 * contra Stripe Test Mode real. La integración usa el SDK oficial y configuración
 * por entorno; aquí se prueba con un doble del puerto Stripe y con payloads de
 * webhook firmados localmente verificando la firma REAL con la librería oficial.
 */

const WEBHOOK_SECRET = 'whsec_x'; // secreto ficticio de la suite, no es una clave real
const signer = new Stripe('sk_test_x');
const sign = (payload: string, secret = WEBHOOK_SECRET): string =>
  signer.webhooks.generateTestHeaderString({ payload, secret });

const testEnv = (extra: Record<string, string> = {}): Record<string, string> => ({
  STRIPE_SECRET_KEY: 'sk_test_x',
  STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
  STRIPE_PRICE_ESENCIAL_MONTH: 'price_esencial_m',
  STRIPE_PRICE_PROFESIONAL_MONTH: 'price_pro_m',
  STRIPE_PRICE_GRUPO_MONTH: 'price_grupo_m',
  STRIPE_PRICE_PROFESIONAL_YEAR: 'price_pro_y',
  APP_BASE_URL: 'https://brandium.example',
  TRIAL_DAYS: '14',
  ...extra,
});
const testConfig = (extra: Record<string, string> = {}): BillingConfig =>
  billingConfigFromEnv(testEnv(extra));

const PRICE_TO_PLAN: Record<string, string> = {
  price_esencial_m: 'esencial', price_pro_m: 'profesional', price_grupo_m: 'grupo', price_pro_y: 'profesional',
};

/** Doble en memoria del puerto Stripe: registra llamadas e idempotencia como Stripe. */
class FakeStripe implements StripePort {
  readonly configured = true;
  customers = new Map<string, StripeCustomerInfo>();
  subscriptions = new Map<string, StripeSubscriptionInfo>();
  invoices: StripeInvoiceInfo[] = [];
  calls: Array<{ method: string; input: unknown }> = [];
  private byIdempotency = new Map<string, unknown>();
  failNext: Error | null = null;
  private seq = 0;

  private maybeFail(): void {
    if (this.failNext) { const e = this.failNext; this.failNext = null; throw e; }
  }
  private idempotent<T>(key: string, make: () => T): T {
    const prev = this.byIdempotency.get(key);
    if (prev) return prev as T;
    const value = make();
    this.byIdempotency.set(key, value);
    return value;
  }

  async createCustomer(input: { email: string; name: string; metadata: Record<string, string>; idempotencyKey: string }) {
    this.calls.push({ method: 'createCustomer', input });
    this.maybeFail();
    return this.idempotent(input.idempotencyKey, () => {
      const customer: StripeCustomerInfo = {
        id: `cus_${++this.seq}`, email: input.email, name: input.name, metadata: input.metadata,
      };
      this.customers.set(customer.id, customer);
      return customer;
    });
  }
  async createCheckoutSession(input: CreateCheckoutInput): Promise<CheckoutSessionInfo> {
    this.calls.push({ method: 'createCheckoutSession', input });
    this.maybeFail();
    return this.idempotent(input.idempotencyKey, () => {
      const sub: StripeSubscriptionInfo = {
        id: `sub_${++this.seq}`, customerId: input.customerId,
        status: input.trialDays > 0 ? 'trialing' : 'active',
        priceId: input.priceId, itemId: `si_${this.seq}`,
        currentPeriodStart: '2026-12-15T00:00:00.000Z',
        currentPeriodEnd: input.trialDays > 0 ? '2026-12-29T00:00:00.000Z' : '2027-01-15T00:00:00.000Z',
        trialStart: input.trialDays > 0 ? '2026-12-15T00:00:00.000Z' : null,
        trialEnd: input.trialDays > 0 ? '2026-12-29T00:00:00.000Z' : null,
        cancelAtPeriodEnd: false, cancelAt: null, canceledAt: null, metadata: input.metadata,
      };
      this.subscriptions.set(sub.id, sub);
      return {
        id: `cs_${this.seq}`, url: `https://checkout.stripe.example/${this.seq}`,
        customerId: input.customerId, subscriptionId: sub.id, status: 'complete',
        paymentStatus: 'paid', clientReferenceId: input.clientReferenceId, metadata: input.metadata,
      };
    });
  }
  async createPortalSession(input: { customerId: string; returnUrl: string }) {
    this.calls.push({ method: 'createPortalSession', input });
    this.maybeFail();
    return { url: `https://billing.stripe.example/${input.customerId}` };
  }
  async retrieveSubscription(subscriptionId: string) {
    this.calls.push({ method: 'retrieveSubscription', input: subscriptionId });
    this.maybeFail();
    const sub = this.subscriptions.get(subscriptionId);
    if (!sub) throw new StripeApiError('No existe esa suscripción', { code: 'resource_missing' });
    return { ...sub };
  }
  async changeSubscriptionPrice(input: { subscriptionId: string; itemId: string; priceId: string; idempotencyKey: string }) {
    this.calls.push({ method: 'changeSubscriptionPrice', input });
    this.maybeFail();
    const sub = this.subscriptions.get(input.subscriptionId)!;
    sub.priceId = input.priceId;
    sub.cancelAtPeriodEnd = false;
    return { ...sub };
  }
  async cancelSubscriptionAtPeriodEnd(subscriptionId: string, idempotencyKey: string) {
    this.calls.push({ method: 'cancelSubscriptionAtPeriodEnd', input: { subscriptionId, idempotencyKey } });
    this.maybeFail();
    const sub = this.subscriptions.get(subscriptionId)!;
    sub.cancelAtPeriodEnd = true;
    sub.cancelAt = sub.currentPeriodEnd;
    return { ...sub };
  }
  async reactivateSubscription(subscriptionId: string, idempotencyKey: string) {
    this.calls.push({ method: 'reactivateSubscription', input: { subscriptionId, idempotencyKey } });
    this.maybeFail();
    const sub = this.subscriptions.get(subscriptionId)!;
    sub.cancelAtPeriodEnd = false;
    sub.cancelAt = null;
    return { ...sub };
  }
  async listInvoices(customerId: string): Promise<StripeInvoiceInfo[]> {
    this.maybeFail();
    return this.invoices.filter((i) => i.customerId === customerId);
  }
  async listPaymentMethods(): Promise<StripePaymentMethodInfo[]> {
    this.maybeFail();
    return [{ id: 'pm_1', type: 'card', brand: 'visa', last4: '4242', expMonth: 12, expYear: 2030 }];
  }
  async constructWebhookEvent(): Promise<StripeEventInfo> {
    throw new Error('El doble no verifica firmas: se usa el cliente real para eso');
  }
}

const ownerCtx = (tenantId = DEFAULT_TENANT_ID): TenantContext => ({ tenantId, userId: 'u-owner', role: 'owner' });
const ownerUser = {
  id: 'u-owner', email: 'ana@bar.es', name: 'Ana', role: 'owner' as const, active: true,
  emailVerified: true, emailVerifiedAt: '2026-12-01T00:00:00.000Z',
  createdAt: '2026-12-01T00:00:00.000Z', lastLoginAt: null,
};

function makeBilling(opts: {
  repo?: SqliteRepository; fake?: FakeStripe; config?: BillingConfig; members?: number;
  pendingInvitations?: number; ownedTenantIds?: string[];
} = {}) {
  const repo = opts.repo ?? new SqliteRepository(':memory:');
  const fake = opts.fake ?? new FakeStripe();
  const config = opts.config ?? testConfig();
  const billing = new BillingService({
    store: repo, stripe: fake, config,
    countMembers: async () => opts.members ?? 1,
    countPendingInvitations: async () => opts.pendingInvitations ?? 0,
    listOwnedTenantIds: async () => opts.ownedTenantIds ?? [DEFAULT_TENANT_ID],
    now: () => new Date('2026-12-15T12:00:00.000Z'),
    log: () => {},
  });
  return { repo, fake, config, billing };
}

const asTenant = <T>(tenantId: string, fn: () => Promise<T>): Promise<T> =>
  runWithTenant({ tenantId, userId: 'u-owner', role: 'owner' }, fn);

function subscriptionObject(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'sub_1', customer: 'cus_1', status: 'active', cancel_at_period_end: false,
    cancel_at: null, canceled_at: null, trial_start: null, trial_end: null,
    metadata: { tenant_id: DEFAULT_TENANT_ID, plan_id: 'profesional', interval: 'month' },
    items: { data: [{ id: 'si_1', price: { id: 'price_pro_m' }, current_period_start: 1797292800, current_period_end: 1799971200 }] },
    ...over,
  };
}
function eventPayload(type: string, object: Record<string, unknown>, over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    id: `evt_${randomUUID().slice(0, 8)}`, type, livemode: false,
    created: 1797336000, data: { object }, ...over,
  });
}

// ───────────── Planes y configuración ─────────────

describe('S4 planes y configuración', () => {
  test('precios aprobados 49/79/99 sin IVA, Profesional a empujar, Grupo en lista de espera', () => {
    assert.equal(PLANS.esencial.monthlyPriceCents, 4900);
    assert.equal(PLANS.profesional.monthlyPriceCents, 7900);
    assert.equal(PLANS.grupo.monthlyPriceCents, 9900);
    assert.equal(PLANS.profesional.highlighted, true);
    assert.equal(PLANS.grupo.purchasable, false);
    assert.equal(PLANS.esencial.limits.maxUsers, 2);
    assert.equal(PLANS.profesional.limits.maxUsers, 5);
    assert.equal(PLANS.grupo.limits.maxUsers, null);
    assert.equal(PLANS.grupo.limits.maxLocations, 3);
    // Notificaciones: implementadas en S5 (incluidas y disponibles en Profesional/Grupo).
    assert.equal(PLANS.profesional.entitlements.notifications.included, true);
    assert.equal(PLANS.profesional.entitlements.notifications.available, true);
    assert.equal(PLANS.esencial.entitlements.notifications.included, false);
    // Lo que aún no existe: incluido en el plan pero no disponible.
    assert.equal(PLANS.grupo.entitlements.ocr.available, false);
    assert.equal(PLANS.profesional.entitlements.reports.available, true);
    assert.equal(PLANS.esencial.entitlements.reports.included, false);
  });

  test('sin claves: no configurado, sin cobros y sin bloquear', async () => {
    const config = billingConfigFromEnv({});
    assert.equal(config.mode, 'unconfigured');
    const { billing } = makeBilling({ config, fake: undefined });
    // Con el cliente sin configurar real:
    const repo = new SqliteRepository(':memory:');
    const off = new BillingService({
      store: repo, stripe: new UnconfiguredStripeClient(), config,
      countMembers: async () => 1, log: () => {},
    });
    const overview = await asTenant(DEFAULT_TENANT_ID, () => off.overview(ownerCtx()));
    assert.equal(overview.ok, true);
    if (overview.ok) {
      assert.equal(overview.value.configured, false);
      assert.equal(overview.value.plans.length, 3);
      assert.equal(overview.value.plans[1]!.monthlyPriceCents, 7900);
    }
    const checkout = await asTenant(DEFAULT_TENANT_ID,
      () => off.checkout(ownerCtx(), ownerUser, 'Bar Ana', { planId: 'profesional' }));
    assert.equal(checkout.ok, false);
    if (!checkout.ok) { assert.equal(checkout.status, 503); assert.equal(checkout.code, 'billing_unconfigured'); }
    void billing;
  });

  test('clave de producción rechazada; TRIAL_DAYS y gracia configurables', () => {
    assert.throws(() => billingConfigFromEnv({ STRIPE_SECRET_KEY: 'sk_live_x' }), /PRODUCCIÓN/);
    assert.throws(() => billingConfigFromEnv({ STRIPE_SECRET_KEY: 'otra-cosa' }), /test/);
    assert.throws(() => billingConfigFromEnv({ TRIAL_DAYS: '-1' }), /TRIAL_DAYS/);
    const config = testConfig({ TRIAL_DAYS: '0', BILLING_GRACE_DAYS: '3' });
    assert.equal(config.trialDays, 0);
    assert.equal(config.graceDays, 3);
    assert.equal(config.mode, 'test');
  });

  test('permisos de rutas de facturación', () => {
    assert.equal(requiredPermission('POST', '/api/billing/webhook'), 'public');
    assert.equal(requiredPermission('GET', '/api/billing'), 'billing:read');
    assert.equal(requiredPermission('GET', '/api/billing/invoices'), 'billing:read');
    assert.equal(requiredPermission('POST', '/api/billing/checkout'), 'billing:write');
    assert.equal(requiredPermission('POST', '/api/billing/cancel'), 'billing:write');
  });
});

// ───────────── Checkout, cliente, portal, cambio, cancelación ─────────────

describe('S4 checkout y ciclo de suscripción (doble de Stripe)', () => {
  test('crea cliente por empresa una sola vez y Checkout con Price del servidor e idempotencia', async () => {
    const { repo, fake, billing } = makeBilling();
    const first = await asTenant(DEFAULT_TENANT_ID,
      () => billing.checkout(ownerCtx(), ownerUser, 'Bar Ana', { planId: 'profesional', interval: 'month', amount: 1 }));
    assert.equal(first.ok, true);
    // Doble clic / reintento: misma sesión, mismo cliente, sin duplicar.
    const second = await asTenant(DEFAULT_TENANT_ID,
      () => billing.checkout(ownerCtx(), ownerUser, 'Bar Ana', { planId: 'profesional', interval: 'month' }));
    assert.equal(second.ok, true);
    if (first.ok && second.ok) assert.equal(first.value.checkoutSessionId, second.value.checkoutSessionId);
    assert.equal(fake.customers.size, 1);
    assert.equal(fake.subscriptions.size, 1);
    const checkoutCall = fake.calls.find((c) => c.method === 'createCheckoutSession')!.input as CreateCheckoutInput;
    assert.equal(checkoutCall.priceId, 'price_pro_m', 'el Price sale de la configuración, no del frontend');
    assert.equal(checkoutCall.trialDays, 14);
    assert.equal(checkoutCall.clientReferenceId, DEFAULT_TENANT_ID);
    assert.match(checkoutCall.successUrl, /checkout=success/);
    // La página de éxito NO activa nada: sin webhook no hay suscripción local.
    const sub = await asTenant(DEFAULT_TENANT_ID, () => repo.getCurrentSubscription());
    assert.equal(sub, null);
    const customer = await asTenant(DEFAULT_TENANT_ID, () => repo.getBillingCustomer());
    assert.ok(customer?.stripeCustomerId.startsWith('cus_'));
  });

  test('Grupo no comprable (lista de espera) y plan inválido rechazado', async () => {
    const { billing } = makeBilling();
    const grupo = await asTenant(DEFAULT_TENANT_ID,
      () => billing.checkout(ownerCtx(), ownerUser, 'Bar Ana', { planId: 'grupo' }));
    assert.equal(grupo.ok, false);
    if (!grupo.ok) assert.equal(grupo.code, 'plan_waitlist');
    const bad = await asTenant(DEFAULT_TENANT_ID,
      () => billing.checkout(ownerCtx(), ownerUser, 'Bar Ana', { planId: 'inventado' }));
    assert.equal(bad.ok, false);
    if (!bad.ok) assert.equal(bad.status, 400);
  });

  test('employee y manager no modifican la suscripción; employee sí puede verla', async () => {
    const { billing } = makeBilling();
    for (const role of ['employee', 'manager'] as const) {
      const ctx: TenantContext = { tenantId: DEFAULT_TENANT_ID, userId: 'u2', role };
      const checkout = await asTenant(DEFAULT_TENANT_ID,
        () => billing.checkout(ctx, ownerUser, 'Bar Ana', { planId: 'esencial' }));
      assert.equal(checkout.ok, false, role);
      if (!checkout.ok) assert.equal(checkout.status, 403);
      const cancel = await asTenant(DEFAULT_TENANT_ID, () => billing.cancel(ctx));
      assert.equal(cancel.ok, false, role);
      const overview = await asTenant(DEFAULT_TENANT_ID, () => billing.overview(ctx));
      assert.equal(overview.ok, true, `${role} puede ver facturación`);
      if (overview.ok) assert.equal(overview.value.canManage, false);
    }
  });

  test('webhook de suscripción activa el plan; portal, cambio, cancelación y reactivación', async () => {
    const { repo, fake, billing } = makeBilling();
    await asTenant(DEFAULT_TENANT_ID,
      () => billing.checkout(ownerCtx(), ownerUser, 'Bar Ana', { planId: 'profesional' }));
    const fakeSub = [...fake.subscriptions.values()][0]!;
    fakeSub.status = 'active'; fakeSub.trialStart = null; fakeSub.trialEnd = null;

    const payload = eventPayload('customer.subscription.created', subscriptionObject({
      id: fakeSub.id, customer: fakeSub.customerId,
    }));
    const handled = await billing.handleWebhookEvent({
      id: 'evt_activa', type: 'customer.subscription.created',
      createdAt: '2026-12-15T12:00:00.000Z', livemode: false,
      object: JSON.parse(payload).data.object,
    });
    assert.equal(handled.outcome, 'processed');
    let overview = await asTenant(DEFAULT_TENANT_ID, () => billing.overview(ownerCtx()));
    assert.equal(overview.ok, true);
    if (overview.ok) {
      assert.equal(overview.value.subscription?.status, 'active');
      assert.equal(overview.value.subscription?.planId, 'profesional');
      assert.equal(overview.value.entitlement.access, 'full');
    }

    const portal = await asTenant(DEFAULT_TENANT_ID, () => billing.portal(ownerCtx()));
    assert.equal(portal.ok, true);
    if (portal.ok) assert.match(portal.value.url, /billing\.stripe/);

    const changed = await asTenant(DEFAULT_TENANT_ID,
      () => billing.changePlan(ownerCtx(), { planId: 'esencial', interval: 'month' }));
    assert.equal(changed.ok, true);
    let sub = await asTenant(DEFAULT_TENANT_ID, () => repo.getCurrentSubscription());
    assert.equal(sub?.planId, 'esencial');

    const cancelled = await asTenant(DEFAULT_TENANT_ID, () => billing.cancel(ownerCtx()));
    assert.equal(cancelled.ok, true);
    sub = await asTenant(DEFAULT_TENANT_ID, () => repo.getCurrentSubscription());
    assert.equal(sub?.cancelAtPeriodEnd, true);
    assert.equal(sub?.status, 'active', 'sigue activa hasta fin de periodo');
    overview = await asTenant(DEFAULT_TENANT_ID, () => billing.overview(ownerCtx()));
    if (overview.ok) assert.equal(overview.value.entitlement.access, 'full');

    const reactivated = await asTenant(DEFAULT_TENANT_ID, () => billing.reactivate(ownerCtx()));
    assert.equal(reactivated.ok, true);
    sub = await asTenant(DEFAULT_TENANT_ID, () => repo.getCurrentSubscription());
    assert.equal(sub?.cancelAtPeriodEnd, false);
  });

  test('fallo de Stripe: error seguro 503 y reintento posible (recuperación)', async () => {
    const { fake, billing } = makeBilling();
    fake.failNext = new StripeApiError('Stripe no responde ahora mismo. Inténtalo de nuevo en unos minutos.', { retryable: true });
    const failed = await asTenant(DEFAULT_TENANT_ID,
      () => billing.checkout(ownerCtx(), ownerUser, 'Bar Ana', { planId: 'esencial' }));
    assert.equal(failed.ok, false);
    if (!failed.ok) assert.equal(failed.status, 503);
    const retry = await asTenant(DEFAULT_TENANT_ID,
      () => billing.checkout(ownerCtx(), ownerUser, 'Bar Ana', { planId: 'esencial' }));
    assert.equal(retry.ok, true);
  });

  test('bajar de plan con más usuarios de los incluidos se rechaza', async () => {
    const { fake, billing } = makeBilling({ members: 4 });
    await asTenant(DEFAULT_TENANT_ID,
      () => billing.checkout(ownerCtx(), ownerUser, 'Bar Ana', { planId: 'profesional' }));
    const fakeSub = [...fake.subscriptions.values()][0]!;
    await billing.handleWebhookEvent({
      id: 'evt_pro', type: 'customer.subscription.created',
      createdAt: '2026-12-15T12:00:00.000Z', livemode: false,
      object: subscriptionObject({ id: fakeSub.id, customer: fakeSub.customerId }),
    });
    const down = await asTenant(DEFAULT_TENANT_ID,
      () => billing.changePlan(ownerCtx(), { planId: 'esencial' }));
    assert.equal(down.ok, false);
    if (!down.ok) assert.equal(down.code, 'plan_limit_exceeded');
  });
});

// ───────────── Prueba gratuita ─────────────

describe('S4 prueba gratuita', () => {
  test('inicio, días restantes, fin de prueba y anti-abuso por empresa y correo', async () => {
    const { billing } = makeBilling();
    const started = await asTenant(DEFAULT_TENANT_ID,
      () => billing.startTrial(ownerCtx(), ownerUser, { planId: 'profesional' }));
    assert.equal(started.ok, true);
    if (started.ok) assert.equal(started.value.daysLeft, 14);
    const overview = await asTenant(DEFAULT_TENANT_ID, () => billing.overview(ownerCtx()));
    if (overview.ok) {
      assert.equal(overview.value.entitlement.access, 'full');
      assert.equal(overview.value.entitlement.inTrial, true);
      assert.equal(overview.value.trial?.daysLeft, 14);
    }
    const again = await asTenant(DEFAULT_TENANT_ID,
      () => billing.startTrial(ownerCtx(), ownerUser, {}));
    assert.equal(again.ok, false);
    if (!again.ok) assert.equal(again.code, 'trial_used');

    // Otra empresa con el mismo correo: anti-abuso.
    const otherTenant = randomUUID();
    const repo2 = (billing as unknown as { store: SqliteRepository }).store;
    await asTenant(otherTenant, () => repo2.createTenant({
      id: otherTenant, name: 'Bar Dos', legalName: null, status: 'active', config: {},
      createdAt: '2026-12-15T00:00:00.000Z', updatedAt: '2026-12-15T00:00:00.000Z',
    }));
    const abuse = await asTenant(otherTenant,
      () => billing.startTrial(ownerCtx(otherTenant), ownerUser, {}));
    assert.equal(abuse.ok, false);
    if (!abuse.ok) assert.equal(abuse.code, 'trial_used');

    // Fin de prueba: entitlement restringido.
    const expired = computeEntitlement({
      subscription: null, graceDays: 7, now: new Date('2027-01-15T00:00:00.000Z'),
      trial: {
        tenantId: DEFAULT_TENANT_ID, planId: 'profesional',
        startedAt: '2026-12-15T00:00:00.000Z', endsAt: '2026-12-29T00:00:00.000Z',
        emailHash: 'x'.repeat(64), convertedAt: null,
        createdAt: '2026-12-15T00:00:00.000Z', updatedAt: '2026-12-15T00:00:00.000Z',
      },
    });
    assert.equal(expired.access, 'restricted');
    assert.equal(expired.trialDaysLeft, 0);
  });

  test('conversión: al activarse la suscripción la prueba queda convertida y no se repite en Checkout', async () => {
    const { fake, billing } = makeBilling();
    await asTenant(DEFAULT_TENANT_ID, () => billing.startTrial(ownerCtx(), ownerUser, {}));
    const checkout = await asTenant(DEFAULT_TENANT_ID,
      () => billing.checkout(ownerCtx(), ownerUser, 'Bar Ana', { planId: 'profesional' }));
    assert.equal(checkout.ok, true);
    const call = fake.calls.find((c) => c.method === 'createCheckoutSession')!.input as CreateCheckoutInput;
    assert.equal(call.trialDays, 0, 'la prueba ya consumida no se repite en Stripe');
    const fakeSub = [...fake.subscriptions.values()][0]!;
    await billing.handleWebhookEvent({
      id: 'evt_conv', type: 'customer.subscription.created',
      createdAt: '2026-12-15T12:00:00.000Z', livemode: false,
      object: subscriptionObject({ id: fakeSub.id, customer: fakeSub.customerId }),
    });
    const overview = await asTenant(DEFAULT_TENANT_ID, () => billing.overview(ownerCtx()));
    if (overview.ok) assert.equal(overview.value.trial?.converted, true);
  });
});

// ───────────── Webhooks: firma real, duplicados, desorden, pagos ─────────────

describe('S4 webhooks', () => {
  function realClientBilling() {
    const repo = new SqliteRepository(':memory:');
    const config = testConfig();
    const billing = new BillingService({
      store: repo, stripe: new StripeSdkClient(config), config,
      countMembers: async () => 1, log: () => {},
      now: () => new Date('2026-12-15T12:00:00.000Z'),
    });
    return { repo, billing };
  }

  test('firma válida verificada con la librería oficial; firma inválida rechazada', async () => {
    const { repo, billing } = realClientBilling();
    await asTenant(DEFAULT_TENANT_ID, () => repo.upsertBillingCustomer({
      tenantId: DEFAULT_TENANT_ID, stripeCustomerId: 'cus_1', email: null, name: null,
      createdAt: '2026-12-15T00:00:00.000Z', updatedAt: '2026-12-15T00:00:00.000Z',
    }));
    const payload = eventPayload('customer.subscription.created', subscriptionObject(), { id: 'evt_firma_ok' });
    const okRes = await billing.handleWebhook(Buffer.from(payload), sign(payload));
    assert.equal(okRes.outcome, 'processed');
    const sub = await asTenant(DEFAULT_TENANT_ID, () => repo.getCurrentSubscription());
    assert.equal(sub?.status, 'active');
    assert.equal(sub?.planId, 'profesional');

    const badPayload = eventPayload('customer.subscription.updated', subscriptionObject({ status: 'canceled' }), { id: 'evt_firma_mala' });
    await assert.rejects(
      () => billing.handleWebhook(Buffer.from(badPayload), sign(badPayload, 'whsec_otro')),
      (err: unknown) => err instanceof StripeApiError && err.code === 'invalid_signature',
    );
    await assert.rejects(
      () => billing.handleWebhook(Buffer.from(badPayload), undefined),
      (err: unknown) => err instanceof StripeApiError && err.code === 'invalid_signature',
    );
    const still = await asTenant(DEFAULT_TENANT_ID, () => repo.getCurrentSubscription());
    assert.equal(still?.status, 'active', 'un webhook falsificado no cambia nada');
  });

  test('duplicados: el mismo evento dos veces se procesa una sola vez', async () => {
    const { repo, billing } = realClientBilling();
    await asTenant(DEFAULT_TENANT_ID, () => repo.upsertBillingCustomer({
      tenantId: DEFAULT_TENANT_ID, stripeCustomerId: 'cus_1', email: null, name: null,
      createdAt: '2026-12-15T00:00:00.000Z', updatedAt: '2026-12-15T00:00:00.000Z',
    }));
    const payload = eventPayload('invoice.paid', {
      id: 'in_1', customer: 'cus_1', number: 'FAC-1', status: 'paid',
      amount_due: 7900, amount_paid: 7900, currency: 'eur',
      period_start: 1797292800, period_end: 1799971200,
      hosted_invoice_url: 'https://invoice.stripe.example/in_1', invoice_pdf: null,
      status_transitions: { paid_at: 1797336000 }, created: 1797336000,
      parent: { subscription_details: { subscription: 'sub_1' } },
    }, { id: 'evt_dup' });
    const first = await billing.handleWebhook(Buffer.from(payload), sign(payload));
    const second = await billing.handleWebhook(Buffer.from(payload), sign(payload));
    assert.equal(first.outcome, 'processed');
    assert.equal(second.outcome, 'duplicate');
    const payments = await asTenant(DEFAULT_TENANT_ID, () => repo.listPaymentRecords());
    assert.equal(payments.length, 1);
    assert.equal(payments[0]!.amountPaidCents, 7900);
    const events = await repo.listBillingEvents();
    assert.equal(events.filter((e) => e.stripeEventId === 'evt_dup').length, 1);
  });

  test('eventos fuera de orden: uno antiguo no pisa el estado nuevo', async () => {
    const { repo, billing } = makeBilling();
    await asTenant(DEFAULT_TENANT_ID, () => repo.upsertBillingCustomer({
      tenantId: DEFAULT_TENANT_ID, stripeCustomerId: 'cus_1', email: null, name: null,
      createdAt: '2026-12-15T00:00:00.000Z', updatedAt: '2026-12-15T00:00:00.000Z',
    }));
    await billing.handleWebhookEvent({
      id: 'evt_nuevo', type: 'customer.subscription.updated',
      createdAt: '2026-12-20T00:00:00.000Z', livemode: false,
      object: subscriptionObject({ status: 'active' }),
    });
    const stale = await billing.handleWebhookEvent({
      id: 'evt_viejo', type: 'customer.subscription.updated',
      createdAt: '2026-12-16T00:00:00.000Z', livemode: false,
      object: subscriptionObject({ status: 'past_due' }),
    });
    assert.equal(stale.outcome, 'stale');
    const sub = await asTenant(DEFAULT_TENANT_ID, () => repo.getCurrentSubscription());
    assert.equal(sub?.status, 'active');
  });

  test('renovación (invoice.paid), pago fallido con gracia y recuperación', async () => {
    const { repo, billing } = makeBilling();
    await asTenant(DEFAULT_TENANT_ID, () => repo.upsertBillingCustomer({
      tenantId: DEFAULT_TENANT_ID, stripeCustomerId: 'cus_1', email: null, name: null,
      createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
    }));
    await billing.handleWebhookEvent({
      id: 'evt_sub', type: 'customer.subscription.created',
      createdAt: '2026-12-15T00:00:00.000Z', livemode: false,
      object: subscriptionObject(),
    });
    const invoice = (id: string, status: string, paid: number) => ({
      id, customer: 'cus_1', number: `FAC-${id}`, status,
      amount_due: 7900, amount_paid: paid, currency: 'eur',
      period_start: 1797292800, period_end: 1799971200,
      hosted_invoice_url: null, invoice_pdf: null,
      status_transitions: { paid_at: paid ? 1797336000 : null }, created: 1797336000,
      parent: { subscription_details: { subscription: 'sub_1' } },
    });
    await billing.handleWebhookEvent({
      id: 'evt_renueva', type: 'invoice.paid', createdAt: '2027-01-15T00:00:00.000Z',
      livemode: false, object: invoice('in_renueva', 'paid', 7900),
    });
    await billing.handleWebhookEvent({
      id: 'evt_falla', type: 'invoice.payment_failed', createdAt: '2027-02-15T00:00:00.000Z',
      livemode: false, object: invoice('in_falla', 'open', 0),
    });
    await billing.handleWebhookEvent({
      id: 'evt_pastdue', type: 'customer.subscription.updated',
      createdAt: '2027-02-15T00:01:00.000Z', livemode: false,
      object: subscriptionObject({ status: 'past_due' }),
    });
    let sub = await asTenant(DEFAULT_TENANT_ID, () => repo.getCurrentSubscription());
    assert.equal(sub?.status, 'past_due');
    assert.ok(sub?.paymentFailedAt);
    // Dentro de gracia (7 días): acceso de gracia. Fuera: restringido.
    const inGrace = computeEntitlement({
      subscription: sub, trial: null, graceDays: 7, now: new Date('2027-02-18T00:00:00.000Z'),
    });
    assert.equal(inGrace.access, 'grace');
    const outGrace = computeEntitlement({
      subscription: sub, trial: null, graceDays: 7, now: new Date('2027-03-01T00:00:00.000Z'),
    });
    assert.equal(outGrace.access, 'restricted');
    // Pago recuperado: invoice.paid limpia el fallo y subscription.updated reactiva.
    await billing.handleWebhookEvent({
      id: 'evt_recupera', type: 'invoice.paid', createdAt: '2027-02-20T00:00:00.000Z',
      livemode: false, object: invoice('in_falla', 'paid', 7900),
    });
    await billing.handleWebhookEvent({
      id: 'evt_activa2', type: 'customer.subscription.updated',
      createdAt: '2027-02-20T00:01:00.000Z', livemode: false,
      object: subscriptionObject({ status: 'active' }),
    });
    sub = await asTenant(DEFAULT_TENANT_ID, () => repo.getCurrentSubscription());
    assert.equal(sub?.status, 'active');
    assert.equal(sub?.paymentFailedAt, null);
    const payments = await asTenant(DEFAULT_TENANT_ID, () => repo.listPaymentRecords());
    assert.equal(payments.length, 2, 'renovación y factura recuperada, sin duplicar');
  });

  test('cancelación definitiva e incomplete_expired restringen; evento livemode se ignora', async () => {
    const { repo, billing } = makeBilling();
    await asTenant(DEFAULT_TENANT_ID, () => repo.upsertBillingCustomer({
      tenantId: DEFAULT_TENANT_ID, stripeCustomerId: 'cus_1', email: null, name: null,
      createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
    }));
    await billing.handleWebhookEvent({
      id: 'evt_del', type: 'customer.subscription.deleted',
      createdAt: '2026-12-20T00:00:00.000Z', livemode: false,
      object: subscriptionObject({ status: 'canceled', canceled_at: 1797724800 }),
    });
    let sub = await asTenant(DEFAULT_TENANT_ID, () => repo.getCurrentSubscription());
    assert.equal(sub?.status, 'canceled');
    assert.equal(computeEntitlement({
      subscription: sub, trial: null, graceDays: 7, now: new Date('2026-12-21T00:00:00.000Z'),
    }).access, 'restricted');

    const live = await billing.handleWebhookEvent({
      id: 'evt_live', type: 'customer.subscription.created',
      createdAt: '2026-12-21T00:00:00.000Z', livemode: true,
      object: subscriptionObject({ id: 'sub_live', status: 'active' }),
    });
    assert.equal(live.outcome, 'ignored');
    sub = await asTenant(DEFAULT_TENANT_ID, () => repo.getSubscriptionByStripeId('sub_live'));
    assert.equal(sub, null, 'ningún evento de producción crea estado en S4');
  });
});

// ───────────── Entitlement por estado ─────────────

describe('S4 entitlement centralizado', () => {
  const sub = (status: SubscriptionRecord['status'], over: Partial<SubscriptionRecord> = {}): SubscriptionRecord => ({
    id: randomUUID(), tenantId: DEFAULT_TENANT_ID, stripeSubscriptionId: 'sub_1',
    stripeCustomerId: 'cus_1', stripePriceId: 'price_pro_m', planId: 'profesional', interval: 'month',
    status, currentPeriodStart: '2026-12-15T00:00:00.000Z', currentPeriodEnd: '2027-01-15T00:00:00.000Z',
    trialStart: null, trialEnd: null, cancelAtPeriodEnd: false, cancelAt: null, canceledAt: null,
    paymentFailedAt: null, lastEventAt: null,
    createdAt: '2026-12-15T00:00:00.000Z', updatedAt: '2026-12-15T00:00:00.000Z', ...over,
  });
  const now = new Date('2026-12-20T00:00:00.000Z');
  const ent = (s: SubscriptionRecord | null) =>
    computeEntitlement({ subscription: s, trial: null, graceDays: 7, now });

  test('cada estado de Stripe mapea a su acceso', () => {
    assert.equal(ent(sub('active')).access, 'full');
    assert.equal(ent(sub('trialing', { trialEnd: '2026-12-29T00:00:00.000Z' })).access, 'full');
    assert.equal(ent(sub('trialing', { trialEnd: '2026-12-29T00:00:00.000Z' })).trialDaysLeft, 9);
    assert.equal(ent(sub('past_due', { paymentFailedAt: '2026-12-19T00:00:00.000Z' })).access, 'grace');
    assert.equal(ent(sub('past_due', { paymentFailedAt: '2026-12-01T00:00:00.000Z' })).access, 'restricted');
    assert.equal(ent(sub('unpaid')).access, 'restricted');
    assert.equal(ent(sub('canceled')).access, 'restricted');
    assert.equal(ent(sub('incomplete')).access, 'restricted');
    assert.equal(ent(sub('incomplete_expired')).access, 'restricted');
    assert.equal(ent(null).access, 'restricted');
    assert.equal(ent(null).status, 'none');
  });

  test('retraso de sincronización no bloquea; periodo vencido hace mucho sí', () => {
    const justExpired = sub('active', { currentPeriodEnd: '2026-12-19T00:00:00.000Z' });
    assert.equal(ent(justExpired).access, 'full', 'margen de 72 h para el webhook de renovación');
    const longExpired = sub('active', { currentPeriodEnd: '2026-12-01T00:00:00.000Z' });
    assert.equal(ent(longExpired).access, 'restricted');
  });
});

// ───────────── Aislamiento multi-tenant y límites ─────────────

describe('S4 aislamiento y límites', () => {
  test('una empresa no ve la facturación de otra (SQLite)', async () => {
    const { repo, billing } = makeBilling();
    const tenantB = randomUUID();
    await asTenant(tenantB, () => repo.createTenant({
      id: tenantB, name: 'Bar Dos', legalName: null, status: 'active', config: {},
      createdAt: '2026-12-15T00:00:00.000Z', updatedAt: '2026-12-15T00:00:00.000Z',
    }));
    await asTenant(DEFAULT_TENANT_ID,
      () => billing.checkout(ownerCtx(), ownerUser, 'Bar Ana', { planId: 'profesional' }));
    const customerB = await asTenant(tenantB, () => repo.getBillingCustomer());
    assert.equal(customerB, null);
    const overviewB = await asTenant(tenantB, () => billing.overview(ownerCtx(tenantB)));
    if (overviewB.ok) {
      assert.equal(overviewB.value.hasCustomer, false);
      assert.equal(overviewB.value.subscription, null);
    }
    // Un webhook atribuido a la empresa A no crea estado en la B.
    const customerA = await asTenant(DEFAULT_TENANT_ID, () => repo.getBillingCustomer());
    await billing.handleWebhookEvent({
      id: 'evt_iso', type: 'customer.subscription.created',
      createdAt: '2026-12-15T12:00:00.000Z', livemode: false,
      object: subscriptionObject({ customer: customerA!.stripeCustomerId }),
    });
    assert.equal(await asTenant(tenantB, () => repo.getCurrentSubscription()), null);
    assert.ok(await asTenant(DEFAULT_TENANT_ID, () => repo.getCurrentSubscription()));
  });

  test('límites solo con BILLING_ENFORCE: usuarios del plan y locales', async () => {
    // Sin enforce: nunca bloquea (instalaciones existentes intactas).
    const off = makeBilling({ members: 10 });
    assert.equal((await off.billing.assertCanAddMember(DEFAULT_TENANT_ID)).ok, true);

    const on = makeBilling({
      members: 2, config: testConfig({ BILLING_ENFORCE: '1', TRIAL_DAYS: '0' }),
    });
    // Sin plan: límites base de Esencial (2 usuarios) y ya hay 2.
    const blocked = await on.billing.assertCanAddMember(DEFAULT_TENANT_ID);
    assert.equal(blocked.ok, false);
    if (!blocked.ok) { assert.equal(blocked.status, 402); assert.equal(blocked.code, 'plan_limit_users'); }
    // Con Profesional activo (5 usuarios) sí cabe.
    await asTenant(DEFAULT_TENANT_ID, () => on.repo.upsertBillingCustomer({
      tenantId: DEFAULT_TENANT_ID, stripeCustomerId: 'cus_1', email: null, name: null,
      createdAt: '2026-12-15T00:00:00.000Z', updatedAt: '2026-12-15T00:00:00.000Z',
    }));
    await on.billing.handleWebhookEvent({
      id: 'evt_lim', type: 'customer.subscription.created',
      createdAt: '2026-12-15T12:00:00.000Z', livemode: false, object: subscriptionObject(),
    });
    assert.equal((await on.billing.assertCanAddMember(DEFAULT_TENANT_ID)).ok, true);
    // Locales: Profesional incluye 1 y ya tiene 1.
    const location = await on.billing.assertCanCreateLocation('u-owner');
    assert.equal(location.ok, false);
    if (!location.ok) assert.equal(location.code, 'plan_limit_locations');
  });

  test('con BILLING_ENFORCE, las invitaciones pendientes reservan plaza de usuario', async () => {
    const config = testConfig({ BILLING_ENFORCE: '1', TRIAL_DAYS: '0' });
    // Esencial base: 2 usuarios. 1 miembro + 1 invitación pendiente = completo.
    const full = makeBilling({ members: 1, pendingInvitations: 1, config });
    const blocked = await full.billing.assertCanAddMember(DEFAULT_TENANT_ID);
    assert.equal(blocked.ok, false);
    if (!blocked.ok) {
      assert.equal(blocked.status, 402);
      assert.equal(blocked.code, 'plan_limit_users');
      assert.match(blocked.error, /invitación pendiente/);
    }
    // Al aceptar esa invitación no se cuentan las pendientes: cabe.
    assert.equal(
      (await full.billing.assertCanAddMember(DEFAULT_TENANT_ID, { countPendingInvitations: false })).ok,
      true,
    );
    // Sin pendientes y con hueco, invitar sigue permitido.
    const room = makeBilling({ members: 1, pendingInvitations: 0, config });
    assert.equal((await room.billing.assertCanAddMember(DEFAULT_TENANT_ID)).ok, true);
    // Con la bandera apagada, las pendientes nunca bloquean.
    const off = makeBilling({ members: 5, pendingInvitations: 5 });
    assert.equal((await off.billing.assertCanAddMember(DEFAULT_TENANT_ID)).ok, true);
  });

  test('con BILLING_ENFORCE, el límite de locales mira todas las empresas del propietario', async () => {
    const config = testConfig({
      BILLING_ENFORCE: '1', TRIAL_DAYS: '0', BILLING_GRUPO_PURCHASABLE: '1',
    });
    const otherTenant = '11111111-1111-4111-8111-111111111111';
    const { billing, repo } = makeBilling({
      config, ownedTenantIds: [DEFAULT_TENANT_ID, otherTenant],
    });
    // La primera empresa no tiene plan (base Esencial, 1 local) y ya hay 2
    // empresas: sin mirar la segunda, crear otra quedaría bloqueado.
    const blocked = await billing.assertCanCreateLocation('u-owner');
    assert.equal(blocked.ok, false);
    if (!blocked.ok) assert.equal(blocked.code, 'plan_limit_locations');
    // La segunda empresa contrata Grupo (3 locales): con 2 locales cabe el tercero.
    await asTenant(otherTenant, () => repo.createTenant({
      id: otherTenant, name: 'Bar Grupo', legalName: null, status: 'active', config: {},
      createdAt: '2026-12-15T00:00:00.000Z', updatedAt: '2026-12-15T00:00:00.000Z',
    }));
    await asTenant(otherTenant, () => repo.upsertBillingCustomer({
      tenantId: otherTenant, stripeCustomerId: 'cus_grupo', email: null, name: null,
      createdAt: '2026-12-15T00:00:00.000Z', updatedAt: '2026-12-15T00:00:00.000Z',
    }));
    await billing.handleWebhookEvent({
      id: 'evt_grupo', type: 'customer.subscription.created',
      createdAt: '2026-12-15T12:00:00.000Z', livemode: false,
      object: subscriptionObject({
        customer: 'cus_grupo',
        metadata: { tenant_id: otherTenant, plan_id: 'grupo', interval: 'month' },
        items: { data: [{ id: 'si_g', price: { id: 'price_grupo_m' }, current_period_start: 1797292800, current_period_end: 1799971200 }] },
      }),
    });
    assert.equal((await billing.assertCanCreateLocation('u-owner')).ok, true);
  });
});

// ───────────── HTTP de extremo a extremo ─────────────

describe('S4 HTTP', () => {
  let server: Server;
  let repo: SqliteRepository;
  let url = '';
  let fake: FakeStripe;
  const fastHash = async (p: string) => `test:${p}`;
  const fastVerify = async (p: string, h: string) => h === `test:${p}`;
  const PW = 'clave-segura-123';

  before(async () => {
    repo = new SqliteRepository(':memory:');
    fake = new FakeStripe();
    const config = testConfig();
    const billing = new BillingService({
      store: repo, stripe: fake, config,
      countMembers: async (tenantId) => (await repo.listMembers(tenantId)).length,
      log: () => {},
    });
    // El webhook HTTP se verifica con el cliente real: se inyecta un puerto que
    // delega la firma en el SDK y el resto en el doble.
    const real = new StripeSdkClient(config);
    const hybrid: StripePort = {
      configured: true,
      createCustomer: (i) => fake.createCustomer(i),
      createCheckoutSession: (i) => fake.createCheckoutSession(i),
      createPortalSession: (i) => fake.createPortalSession(i),
      retrieveSubscription: (i) => fake.retrieveSubscription(i),
      changeSubscriptionPrice: (i) => fake.changeSubscriptionPrice(i),
      cancelSubscriptionAtPeriodEnd: (a, b) => fake.cancelSubscriptionAtPeriodEnd(a, b),
      reactivateSubscription: (a, b) => fake.reactivateSubscription(a, b),
      listInvoices: (a, b) => fake.listInvoices(a),
      listPaymentMethods: () => fake.listPaymentMethods(),
      constructWebhookEvent: (raw, sig) => real.constructWebhookEvent(raw, sig),
    };
    const billingHttp = new BillingService({
      store: repo, stripe: hybrid, config,
      countMembers: async (tenantId) => (await repo.listMembers(tenantId)).length,
      log: () => {},
    });
    void billing;
    const admin = {
      auth: new AuthService({ store: repo, hash: fastHash, verify: fastVerify }),
      settings: new SettingsService(repo),
      audit: new AuditService(repo),
      backup: new BackupService({ store: repo, dbPath: ':memory:' }),
      billing: billingHttp,
    };
    const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'web');
    server = createApp(new KitchenService({ repo }), webRoot, new PurchasingService({ repo }),
      undefined, undefined, undefined, admin);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => { server.close(); repo.close(); });

  const csrfOf = (cookie: string): string => /(?:^|;\s*)brandium_csrf=([^;]+)/.exec(cookie)?.[1] ?? '';
  async function call(method: string, path: string, body?: unknown, cookie = '') {
    const csrf = csrfOf(cookie);
    const res = await fetch(url + path, {
      method,
      headers: {
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
        ...(csrf && method !== 'GET' ? { 'x-csrf-token': csrf } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json: any = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* sin JSON */ }
    return { status: res.status, json, headers: res.headers };
  }
  const cookieOf = (r: { headers: Headers }) =>
    r.headers.getSetCookie().map((c) => c.split(';')[0]!).join('; ');

  let ownerCookie = '';
  let employeeCookie = '';

  test('flujo HTTP: alta, planes, checkout, webhook firmado activa, empleado solo consulta', async () => {
    const setup = await call('POST', '/api/auth/setup',
      { name: 'Ana', email: 'ana@bar.es', password: PW });
    assert.equal(setup.status, 201);
    ownerCookie = cookieOf(setup);

    const overview = await call('GET', '/api/billing', undefined, ownerCookie);
    assert.equal(overview.status, 200);
    assert.equal(overview.json.configured, true);
    assert.equal(overview.json.mode, 'test');
    assert.deepEqual(overview.json.plans.map((p: any) => p.monthlyPriceCents), [4900, 7900, 9900]);
    assert.equal(overview.json.plans[2].waitlist, true);
    assert.equal(JSON.stringify(overview.json).includes('sk_test'), false, 'sin claves en la API');
    assert.equal(JSON.stringify(overview.json).includes('price_pro'), false, 'sin Price IDs en la API');

    const checkout = await call('POST', '/api/billing/checkout',
      { planId: 'profesional', interval: 'month' }, ownerCookie);
    assert.equal(checkout.status, 200);
    assert.match(checkout.json.url, /checkout\.stripe/);

    // Antes del webhook, el estado sigue sin suscripción (la URL de éxito no confirma).
    const beforeWebhook = await call('GET', '/api/billing', undefined, ownerCookie);
    assert.equal(beforeWebhook.json.subscription, null);

    const fakeSub = [...fake.subscriptions.values()][0]!;
    const payload = eventPayload('customer.subscription.created', subscriptionObject({
      id: fakeSub.id, customer: fakeSub.customerId, status: 'trialing',
      trial_start: 1797292800, trial_end: 1798502400,
    }), { id: 'evt_http_1' });
    const webhook = await fetch(`${url}/api/billing/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'stripe-signature': sign(payload) },
      body: payload,
    });
    assert.equal(webhook.status, 200);
    const afterWebhook = await call('GET', '/api/billing', undefined, ownerCookie);
    assert.equal(afterWebhook.json.subscription.status, 'trialing');
    assert.equal(afterWebhook.json.subscription.planId, 'profesional');

    // Webhook falsificado por HTTP: 400 y sin cambios.
    const forged = await fetch(`${url}/api/billing/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'stripe-signature': sign(payload, 'whsec_otro') },
      body: payload,
    });
    assert.equal(forged.status, 400);

    // Empleado: consulta sí, contratar/cancelar no.
    const created = await call('POST', '/api/users',
      { name: 'Eva', email: 'eva@bar.es', password: PW, role: 'viewer' }, ownerCookie);
    assert.equal(created.status, 201);
    const login = await call('POST', '/api/auth/login', { email: 'eva@bar.es', password: PW });
    assert.equal(login.status, 200);
    employeeCookie = cookieOf(login);
    const empOverview = await call('GET', '/api/billing', undefined, employeeCookie);
    assert.equal(empOverview.status, 200);
    assert.equal(empOverview.json.canManage, false);
    const empCheckout = await call('POST', '/api/billing/checkout', { planId: 'esencial' }, employeeCookie);
    assert.equal(empCheckout.status, 403);
    const empCancel = await call('POST', '/api/billing/cancel', {}, employeeCookie);
    assert.equal(empCancel.status, 403);

    // Sin sesión: 401 en todo menos el webhook.
    const anon = await call('GET', '/api/billing');
    assert.equal(anon.status, 401);
  });
});
