import { createHash, randomUUID } from 'node:crypto';
import {
  PLANS, PLAN_IDS, isBillingInterval, isPlanId, isSubscriptionStatus,
  type BillingInterval, type PlanId, type SubscriptionStatus,
} from '../shared/billing.ts';
import { hasPermission, type TenantContext } from '../shared/tenancy.ts';
import type { PublicUser } from '../shared/accounts.ts';
import { runWithTenant } from '../tenancy/context.ts';
import { fail, ok, type ServiceResult } from './result.ts';
import {
  planForPriceId, planPurchasable, priceIdFor, type BillingConfig,
} from '../billing/config.ts';
import {
  StripeApiError, StripeUnavailableError, normalizeCheckoutSession, normalizeInvoice,
  normalizeSubscription, type StripeEventInfo, type StripeInvoiceInfo, type StripePort,
  type StripeSubscriptionInfo,
} from '../billing/stripeClient.ts';
import type {
  BillingStore, PaymentRecord, SubscriptionRecord, TrialRecord,
} from '../billing/store.ts';
import {
  checkLocationLimit, checkUserLimit, computeEntitlement, effectivePlan, type Entitlement,
} from '../billing/entitlement.ts';

/**
 * Facturación y suscripciones (S4): Stripe Billing en modo test.
 *
 * Principios:
 *  - Stripe es la fuente de verdad; la BD guarda la representación sincronizada.
 *  - El pago NUNCA se confirma por la página de éxito: solo por webhook firmado
 *    (o por la respuesta de la API de Stripe al sincronizar explícitamente).
 *  - El frontend solo envía plan e intervalo; importes y Price IDs salen de la
 *    configuración del servidor. Sin claves, no se cobra nada y no se bloquea nada.
 *  - Solo owner/admin (permiso billing:write) modifican la suscripción; el resto
 *    de miembros solo puede ver el estado (billing:read).
 */

export interface BillingServiceDeps {
  store: BillingStore;
  stripe: StripePort;
  config: BillingConfig;
  /** Miembros actuales de una empresa (para límites y uso). */
  countMembers: (tenantId: string) => Promise<number>;
  /** Invitaciones pendientes vigentes: reservan plaza del límite de usuarios. */
  countPendingInvitations?: (tenantId: string) => Promise<number>;
  /** Empresas donde el usuario es propietario (para el límite de locales). */
  listOwnedTenantIds?: (userId: string) => Promise<string[]>;
  now?: () => Date;
  log?: (msg: string) => void;
}

export interface PlanView {
  id: PlanId;
  name: string;
  tagline: string;
  monthlyPriceCents: number;
  annualPriceCents: number;
  currency: string;
  highlighted: boolean;
  purchasable: boolean;
  waitlist: boolean;
  checkoutAvailable: { month: boolean; year: boolean };
  limits: { maxLocations: number; maxUsers: number | null };
  support: string;
  features: Array<{ label: string; included: boolean; available: boolean }>;
}

export interface BillingOverview {
  configured: boolean;
  mode: 'test' | 'unconfigured';
  enforceLimits: boolean;
  trialDays: number;
  graceDays: number;
  plans: PlanView[];
  subscription: {
    planId: PlanId | null;
    interval: BillingInterval | null;
    status: SubscriptionStatus | 'none';
    currentPeriodEnd: string | null;
    trialEnd: string | null;
    cancelAtPeriodEnd: boolean;
    paymentFailedAt: string | null;
  } | null;
  entitlement: Entitlement;
  trial: { planId: PlanId; startedAt: string; endsAt: string; daysLeft: number; converted: boolean } | null;
  usage: { members: number; maxUsers: number | null; maxLocations: number };
  hasCustomer: boolean;
  canManage: boolean;
}

const sha = (v: string): string => createHash('sha256').update(v.trim().toLowerCase()).digest('hex');
const DAY_MS = 24 * 60 * 60 * 1000;
const TERMINAL: ReadonlySet<string> = new Set(['canceled', 'incomplete_expired']);

export class BillingService {
  private readonly store: BillingStore;
  private readonly stripe: StripePort;
  private readonly config: BillingConfig;
  private readonly countMembers: BillingServiceDeps['countMembers'];
  private readonly countPendingInvitations: BillingServiceDeps['countPendingInvitations'];
  private readonly listOwnedTenantIds: BillingServiceDeps['listOwnedTenantIds'];
  private readonly now: () => Date;
  private readonly log: (msg: string) => void;

  constructor(deps: BillingServiceDeps) {
    this.store = deps.store;
    this.stripe = deps.stripe;
    this.config = deps.config;
    this.countMembers = deps.countMembers;
    this.countPendingInvitations = deps.countPendingInvitations;
    this.listOwnedTenantIds = deps.listOwnedTenantIds;
    this.now = deps.now ?? (() => new Date());
    this.log = deps.log ?? ((msg) => console.log(msg));
  }

  get configured(): boolean {
    return this.stripe.configured;
  }

  // ───── Planes y estado ─────

  planViews(): PlanView[] {
    return PLAN_IDS.map((id) => {
      const plan = PLANS[id];
      const purchasable = planPurchasable(this.config, plan);
      return {
        id, name: plan.name, tagline: plan.tagline,
        monthlyPriceCents: plan.monthlyPriceCents,
        annualPriceCents: this.config.annualPriceCents[id],
        currency: plan.currency, highlighted: plan.highlighted,
        purchasable, waitlist: !purchasable,
        checkoutAvailable: {
          month: purchasable && this.configured && priceIdFor(this.config, id, 'month') !== null,
          year: purchasable && this.configured && priceIdFor(this.config, id, 'year') !== null,
        },
        limits: plan.limits, support: plan.support,
        features: Object.values(plan.entitlements)
          .filter((e) => e.included)
          .map((e) => ({ label: e.label, included: e.included, available: e.available })),
      };
    });
  }

  async entitlementFor(tenantId: string): Promise<Entitlement> {
    return runWithTenant({ tenantId, userId: null, role: 'owner' }, async () => {
      const [subscription, trial] = await Promise.all([
        this.store.getCurrentSubscription(), this.store.getTrial(),
      ]);
      return computeEntitlement({
        subscription, trial, graceDays: this.config.graceDays, now: this.now(),
      });
    });
  }

  async overview(ctx: TenantContext): Promise<ServiceResult<BillingOverview>> {
    if (!hasPermission(ctx.role, 'billing:read')) {
      return fail(403, 'Tu rol no permite ver la facturación', { code: 'forbidden' });
    }
    const [customer, subscription, trial, members] = await Promise.all([
      this.store.getBillingCustomer(),
      this.store.getCurrentSubscription(),
      this.store.getTrial(),
      this.countMembers(ctx.tenantId),
    ]);
    const entitlement = computeEntitlement({
      subscription, trial, graceDays: this.config.graceDays, now: this.now(),
    });
    const plan = PLANS[entitlement.planId ?? 'esencial'];
    return ok({
      configured: this.configured,
      mode: this.config.mode,
      enforceLimits: this.config.enforceLimits,
      trialDays: this.config.trialDays,
      graceDays: this.config.graceDays,
      plans: this.planViews(),
      subscription: subscription ? {
        planId: subscription.planId, interval: subscription.interval, status: subscription.status,
        currentPeriodEnd: subscription.currentPeriodEnd, trialEnd: subscription.trialEnd,
        cancelAtPeriodEnd: subscription.cancelAtPeriodEnd, paymentFailedAt: subscription.paymentFailedAt,
      } : null,
      entitlement,
      trial: trial ? {
        planId: trial.planId, startedAt: trial.startedAt, endsAt: trial.endsAt,
        daysLeft: Math.max(0, Math.ceil((new Date(trial.endsAt).getTime() - this.now().getTime()) / DAY_MS)),
        converted: trial.convertedAt !== null,
      } : null,
      usage: { members, maxUsers: plan.limits.maxUsers, maxLocations: plan.limits.maxLocations },
      hasCustomer: customer !== null,
      canManage: hasPermission(ctx.role, 'billing:write'),
    });
  }

  // ───── Cliente de Stripe por empresa ─────

  private async ensureCustomer(
    ctx: TenantContext, user: PublicUser, tenantName: string,
  ): Promise<{ stripeCustomerId: string }> {
    const existing = await this.store.getBillingCustomer();
    if (existing) return existing;
    // Clave de idempotencia estable por empresa: reintentos no crean clientes duplicados.
    const created = await this.stripe.createCustomer({
      email: user.email,
      name: tenantName,
      metadata: { tenant_id: ctx.tenantId, brandium: '1' },
      idempotencyKey: `brandium-customer-${ctx.tenantId}`,
    });
    const now = this.now().toISOString();
    const record = {
      tenantId: ctx.tenantId, stripeCustomerId: created.id,
      email: created.email ?? user.email, name: created.name ?? tenantName,
      createdAt: now, updatedAt: now,
    };
    await this.store.upsertBillingCustomer(record);
    return record;
  }

  private stripeFailure(err: unknown): ServiceResult<never> {
    if (err instanceof StripeUnavailableError) {
      return fail(503, err.message, { code: 'billing_unconfigured' });
    }
    if (err instanceof StripeApiError) {
      return fail(503, err.message, { code: err.code ?? 'stripe_error' });
    }
    throw err;
  }

  // ───── Checkout / cambio de plan ─────

  async checkout(
    ctx: TenantContext, user: PublicUser, tenantName: string, input: unknown,
  ): Promise<ServiceResult<{ url: string; checkoutSessionId: string }>> {
    if (!hasPermission(ctx.role, 'billing:write')) {
      return fail(403, 'Solo el propietario o un administrador puede contratar un plan', { code: 'forbidden' });
    }
    const raw = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
    if (!isPlanId(raw.planId)) return fail(400, 'Elige un plan válido', { errors: { planId: 'Plan no válido' } });
    const interval: BillingInterval = isBillingInterval(raw.interval) ? raw.interval : 'month';
    const plan = PLANS[raw.planId];
    if (!planPurchasable(this.config, plan)) {
      return fail(409, `El plan ${plan.name} está en lista de espera y aún no se puede contratar.`, { code: 'plan_waitlist' });
    }
    if (!this.configured) {
      return fail(503, 'Los pagos no están configurados en este servidor (Stripe en modo test sin claves).', { code: 'billing_unconfigured' });
    }
    const priceId = priceIdFor(this.config, raw.planId, interval);
    if (!priceId) {
      return fail(503, `Falta configurar el precio de Stripe del plan ${plan.name} (${interval === 'month' ? 'mensual' : 'anual'}).`, { code: 'price_not_configured' });
    }

    const current = await this.store.getCurrentSubscription();
    if (current && !TERMINAL.has(current.status)) {
      return fail(409, 'Ya hay una suscripción en esta empresa. Cambia de plan desde el panel de facturación.', { code: 'subscription_exists' });
    }

    // Prueba gratuita: solo si la empresa no la consumió y el correo tampoco (anti-abuso).
    let trialDays = 0;
    if (this.config.trialDays > 0) {
      const trial = await this.store.getTrial();
      const emailUsed = await this.store.trialExistsForEmailHash(sha(user.email), ctx.tenantId);
      if (!trial && !emailUsed) trialDays = this.config.trialDays;
    }

    try {
      const customer = await this.ensureCustomer(ctx, user, tenantName);
      const base = this.config.appBaseUrl;
      const session = await this.stripe.createCheckoutSession({
        customerId: customer.stripeCustomerId,
        priceId,
        successUrl: `${base}/#/settings/billing?checkout=success`,
        cancelUrl: `${base}/#/settings/billing?checkout=cancelled`,
        clientReferenceId: ctx.tenantId,
        trialDays,
        metadata: { tenant_id: ctx.tenantId, plan_id: raw.planId, interval },
        // Idempotente por empresa+plan+intervalo+cliente: un doble clic no duplica sesiones.
        idempotencyKey: `brandium-checkout-${ctx.tenantId}-${raw.planId}-${interval}-${customer.stripeCustomerId}`,
      });
      if (!session.url) return fail(503, 'Stripe no devolvió la página de pago. Inténtalo de nuevo.', { code: 'stripe_error' });
      // OJO: aquí NO se activa nada. La suscripción se confirma por webhook firmado.
      return ok({ url: session.url, checkoutSessionId: session.id });
    } catch (err) {
      return this.stripeFailure(err);
    }
  }

  async changePlan(
    ctx: TenantContext, input: unknown,
  ): Promise<ServiceResult<{ planId: PlanId; interval: BillingInterval; status: SubscriptionStatus }>> {
    if (!hasPermission(ctx.role, 'billing:write')) {
      return fail(403, 'Solo el propietario o un administrador puede cambiar el plan', { code: 'forbidden' });
    }
    const raw = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
    if (!isPlanId(raw.planId)) return fail(400, 'Elige un plan válido', { errors: { planId: 'Plan no válido' } });
    const interval: BillingInterval = isBillingInterval(raw.interval) ? raw.interval : 'month';
    const plan = PLANS[raw.planId];
    if (!planPurchasable(this.config, plan)) {
      return fail(409, `El plan ${plan.name} está en lista de espera y aún no se puede contratar.`, { code: 'plan_waitlist' });
    }
    const priceId = priceIdFor(this.config, raw.planId, interval);
    if (!this.configured || !priceId) {
      return fail(503, 'Los pagos no están configurados en este servidor.', { code: 'billing_unconfigured' });
    }
    const current = await this.store.getCurrentSubscription();
    if (!current || TERMINAL.has(current.status)) {
      return fail(409, 'No hay una suscripción activa que cambiar. Contrata un plan primero.', { code: 'no_subscription' });
    }
    if (current.planId === raw.planId && current.interval === interval && !current.cancelAtPeriodEnd) {
      return fail(409, 'Ya estás en ese plan.', { code: 'same_plan' });
    }
    // No bajar a un plan cuyos límites ya se superan (p. ej. 4 usuarios -> Esencial).
    const members = await this.countMembers(ctx.tenantId);
    if (plan.limits.maxUsers !== null && members > plan.limits.maxUsers) {
      return fail(409,
        `El plan ${plan.name} incluye hasta ${plan.limits.maxUsers} usuarios y la empresa tiene ${members}. Retira miembros antes de bajar de plan.`,
        { code: 'plan_limit_exceeded' });
    }
    try {
      const remote = await this.stripe.retrieveSubscription(current.stripeSubscriptionId);
      if (!remote.itemId) return fail(503, 'Stripe no devolvió el detalle de la suscripción.', { code: 'stripe_error' });
      const updated = await this.stripe.changeSubscriptionPrice({
        subscriptionId: current.stripeSubscriptionId,
        itemId: remote.itemId,
        priceId,
        idempotencyKey: `brandium-change-${current.stripeSubscriptionId}-${raw.planId}-${interval}-${current.updatedAt}`,
      });
      const record = await this.syncSubscription(ctx.tenantId, updated, this.now().toISOString());
      return ok({ planId: raw.planId, interval, status: record.status });
    } catch (err) {
      return this.stripeFailure(err);
    }
  }

  async portal(ctx: TenantContext): Promise<ServiceResult<{ url: string }>> {
    if (!hasPermission(ctx.role, 'billing:write')) {
      return fail(403, 'Solo el propietario o un administrador puede abrir el portal de facturación', { code: 'forbidden' });
    }
    const customer = await this.store.getBillingCustomer();
    if (!customer) return fail(409, 'Aún no hay cliente de facturación en esta empresa.', { code: 'no_customer' });
    try {
      const session = await this.stripe.createPortalSession({
        customerId: customer.stripeCustomerId,
        returnUrl: `${this.config.appBaseUrl}/#/settings/billing`,
      });
      return ok(session);
    } catch (err) {
      return this.stripeFailure(err);
    }
  }

  async cancel(ctx: TenantContext): Promise<ServiceResult<{ status: SubscriptionStatus; accessUntil: string | null }>> {
    if (!hasPermission(ctx.role, 'billing:write')) {
      return fail(403, 'Solo el propietario o un administrador puede cancelar la suscripción', { code: 'forbidden' });
    }
    const current = await this.store.getCurrentSubscription();
    if (!current || TERMINAL.has(current.status)) {
      return fail(409, 'No hay una suscripción activa que cancelar.', { code: 'no_subscription' });
    }
    if (current.cancelAtPeriodEnd) {
      return ok({ status: current.status, accessUntil: current.currentPeriodEnd });
    }
    try {
      const updated = await this.stripe.cancelSubscriptionAtPeriodEnd(
        current.stripeSubscriptionId,
        `brandium-cancel-${current.stripeSubscriptionId}-${current.currentPeriodEnd ?? current.updatedAt}`,
      );
      const record = await this.syncSubscription(ctx.tenantId, updated, this.now().toISOString());
      return ok({ status: record.status, accessUntil: record.currentPeriodEnd });
    } catch (err) {
      return this.stripeFailure(err);
    }
  }

  async reactivate(ctx: TenantContext): Promise<ServiceResult<{ status: SubscriptionStatus }>> {
    if (!hasPermission(ctx.role, 'billing:write')) {
      return fail(403, 'Solo el propietario o un administrador puede reactivar la suscripción', { code: 'forbidden' });
    }
    const current = await this.store.getCurrentSubscription();
    if (!current || TERMINAL.has(current.status)) {
      return fail(409, 'La suscripción ya terminó: contrata un plan de nuevo para volver.', { code: 'no_subscription' });
    }
    if (!current.cancelAtPeriodEnd) return ok({ status: current.status });
    try {
      const updated = await this.stripe.reactivateSubscription(
        current.stripeSubscriptionId,
        `brandium-reactivate-${current.stripeSubscriptionId}-${current.currentPeriodEnd ?? current.updatedAt}`,
      );
      const record = await this.syncSubscription(ctx.tenantId, updated, this.now().toISOString());
      return ok({ status: record.status });
    } catch (err) {
      return this.stripeFailure(err);
    }
  }

  async invoices(ctx: TenantContext): Promise<ServiceResult<{ invoices: PaymentRecord[]; source: 'stripe' | 'local' }>> {
    if (!hasPermission(ctx.role, 'billing:read')) {
      return fail(403, 'Tu rol no permite ver la facturación', { code: 'forbidden' });
    }
    const customer = await this.store.getBillingCustomer();
    if (customer && this.configured) {
      try {
        const remote = await this.stripe.listInvoices(customer.stripeCustomerId, 24);
        for (const inv of remote) await this.syncInvoice(ctx.tenantId, inv, this.now().toISOString());
        return ok({ invoices: await this.store.listPaymentRecords(24), source: 'stripe' as const });
      } catch {
        // Stripe caído: se sirve la copia local sincronizada por webhooks.
        return ok({ invoices: await this.store.listPaymentRecords(24), source: 'local' as const });
      }
    }
    return ok({ invoices: await this.store.listPaymentRecords(24), source: 'local' as const });
  }

  async paymentMethods(ctx: TenantContext): Promise<ServiceResult<{
    methods: Array<{ brand: string | null; last4: string | null; expMonth: number | null; expYear: number | null }>;
  }>> {
    if (!hasPermission(ctx.role, 'billing:read')) {
      return fail(403, 'Tu rol no permite ver la facturación', { code: 'forbidden' });
    }
    const customer = await this.store.getBillingCustomer();
    if (!customer || !this.configured) return ok({ methods: [] });
    try {
      const methods = await this.stripe.listPaymentMethods(customer.stripeCustomerId);
      // Solo marca y últimos 4 dígitos: nunca el número completo (ni existe aquí).
      return ok({
        methods: methods.map((m) => ({
          brand: m.brand, last4: m.last4, expMonth: m.expMonth, expYear: m.expYear,
        })),
      });
    } catch (err) {
      return this.stripeFailure(err);
    }
  }

  // ───── Prueba gratuita local (sin tarjeta) ─────

  /**
   * Inicia la prueba gratuita local si TRIAL_DAYS > 0. Una por empresa y una por
   * correo (hash) entre empresas. Si luego se contrata con Stripe, la prueba de
   * Stripe no se repite (checkout lo comprueba) y al activarse se marca convertida.
   */
  async startTrial(
    ctx: TenantContext, user: PublicUser, input: unknown,
  ): Promise<ServiceResult<{ planId: PlanId; endsAt: string; daysLeft: number }>> {
    if (!hasPermission(ctx.role, 'billing:write')) {
      return fail(403, 'Solo el propietario o un administrador puede iniciar la prueba', { code: 'forbidden' });
    }
    if (this.config.trialDays <= 0) {
      return fail(409, 'La prueba gratuita no está activada en este servidor.', { code: 'trial_disabled' });
    }
    const raw = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
    const planId: PlanId = isPlanId(raw.planId) && planPurchasable(this.config, PLANS[raw.planId])
      ? raw.planId : 'profesional';
    const current = await this.store.getCurrentSubscription();
    if (current && !TERMINAL.has(current.status)) {
      return fail(409, 'Ya hay una suscripción en esta empresa.', { code: 'subscription_exists' });
    }
    const existing = await this.store.getTrial();
    if (existing) {
      return fail(409, 'Esta empresa ya consumió su prueba gratuita.', { code: 'trial_used' });
    }
    if (await this.store.trialExistsForEmailHash(sha(user.email), ctx.tenantId)) {
      return fail(409, 'Ese correo ya consumió una prueba gratuita en otra empresa.', { code: 'trial_used' });
    }
    const now = this.now();
    const record: TrialRecord = {
      tenantId: ctx.tenantId, planId,
      startedAt: now.toISOString(),
      endsAt: new Date(now.getTime() + this.config.trialDays * DAY_MS).toISOString(),
      emailHash: sha(user.email), convertedAt: null,
      createdAt: now.toISOString(), updatedAt: now.toISOString(),
    };
    await this.store.upsertTrial(record);
    return ok({ planId, endsAt: record.endsAt, daysLeft: this.config.trialDays });
  }

  // ───── Límites por plan (aplicación en servidor) ─────

  /**
   * ¿Se puede añadir un miembro más? Con BILLING_ENFORCE apagado siempre sí
   * (no se rompen instalaciones existentes); encendido, manda el plan efectivo.
   * Al invitar o crear una cuenta, las invitaciones pendientes vigentes
   * reservan plaza: sin eso, un plan de 2 usuarios podría invitar a diez
   * personas y las aceptaciones chocarían después. Al aceptar una invitación
   * se pasa `countPendingInvitations: false`, porque esa invitación ya
   * reservó su plaza y contarla otra vez bloquearía la propia aceptación.
   */
  async assertCanAddMember(
    tenantId: string,
    opts: { countPendingInvitations?: boolean } = {},
  ): Promise<ServiceResult<{ ok: true }>> {
    if (!this.config.enforceLimits) return ok({ ok: true as const });
    const countPending = opts.countPendingInvitations ?? true;
    const [entitlement, members, pending] = await Promise.all([
      this.entitlementFor(tenantId),
      this.countMembers(tenantId),
      countPending && this.countPendingInvitations
        ? this.countPendingInvitations(tenantId)
        : Promise.resolve(0),
    ]);
    const check = checkUserLimit(entitlement, members + pending);
    if (!check.allowed) {
      const message = pending > 0
        ? `${check.message ?? 'Límite de usuarios del plan alcanzado'} `
          + `Hay ${pending} invitación${pending === 1 ? '' : 'es'} pendiente${pending === 1 ? '' : 's'} ocupando plaza; `
          + 'revócala o amplía el plan para invitar a más personas.'
        : check.message ?? 'Límite de usuarios del plan alcanzado';
      return fail(402, message, { code: 'plan_limit_users' });
    }
    return ok({ ok: true as const });
  }

  /**
   * Límite al crear otra empresa (solo con BILLING_ENFORCE).
   * Se miran TODAS las empresas del propietario:
   * basta que el plan de una de ellas cubra el total de locales para permitir
   * crear otro (antes solo se miraba la primera y un Grupo podía quedar
   * bloqueado por un Esencial anterior en la lista). Si ninguna lo cubre, el
   * error cita el plan con más locales incluidos.
   */
  /**
   * Límite de locales ACTIVOS dentro de una empresa (multilocal). Solo con
   * BILLING_ENFORCE: Esencial/Profesional incluyen 1, Grupo hasta 3. Los
   * locales desactivados no cuentan (conservan histórico sin ocupar plaza).
   * Sin enforce no se bloquea, como el resto de límites (demo/beta).
   */
  async assertCanAddLocation(tenantId: string, activeCount: number): Promise<ServiceResult<{ ok: true }>> {
    if (!this.config.enforceLimits) return ok({ ok: true as const });
    const entitlement = await this.entitlementFor(tenantId);
    const check = checkLocationLimit(entitlement, activeCount);
    if (check.allowed) return ok({ ok: true as const });
    return fail(402, `${check.message ?? 'Límite de locales del plan alcanzado'} Desactiva un local o amplía el plan en Configuración → Facturación.`, { code: 'plan_limit_locations' });
  }

  async assertCanCreateLocation(userId: string): Promise<ServiceResult<{ ok: true }>> {
    if (!this.config.enforceLimits || !this.listOwnedTenantIds) return ok({ ok: true as const });
    const ownedIds = await this.listOwnedTenantIds(userId);
    if (ownedIds.length === 0) return ok({ ok: true as const });
    const entitlements = await Promise.all(ownedIds.map((id) => this.entitlementFor(id)));
    let best: ReturnType<typeof checkLocationLimit> | null = null;
    for (const entitlement of entitlements) {
      const check = checkLocationLimit(entitlement, ownedIds.length);
      if (check.allowed) return ok({ ok: true as const });
      if (!best || effectivePlan(entitlement).limits.maxLocations > (best.limit ?? 0)) best = check;
    }
    return fail(402, best?.message ?? 'Límite de locales del plan alcanzado', { code: 'plan_limit_locations' });
  }

  // ───── Sincronización desde Stripe (webhooks y respuestas de API) ─────

  /**
   * Guarda la representación local de una suscripción de Stripe.
   * `eventCreatedAt` frena eventos fuera de orden: un evento más antiguo que el
   * último aplicado no pisa el estado (se devuelve el registro vigente).
   */
  async syncSubscription(
    tenantId: string, info: StripeSubscriptionInfo, eventCreatedAt: string,
  ): Promise<SubscriptionRecord> {
    return runWithTenant({ tenantId, userId: null, role: 'owner' }, async () => {
      const existing = await this.store.getSubscriptionByStripeId(info.id);
      if (existing?.lastEventAt && eventCreatedAt < existing.lastEventAt) return existing;
      const mapped = planForPriceId(this.config, info.priceId);
      const metaPlan = isPlanId(info.metadata.plan_id) ? info.metadata.plan_id : null;
      const metaInterval = isBillingInterval(info.metadata.interval) ? info.metadata.interval : null;
      const now = this.now().toISOString();
      const status: SubscriptionStatus = isSubscriptionStatus(info.status) ? info.status : 'incomplete';
      const record: SubscriptionRecord = {
        id: existing?.id ?? randomUUID(),
        tenantId,
        stripeSubscriptionId: info.id,
        stripeCustomerId: info.customerId,
        stripePriceId: info.priceId,
        planId: mapped?.planId ?? metaPlan ?? existing?.planId ?? null,
        interval: mapped?.interval ?? metaInterval ?? existing?.interval ?? null,
        status,
        currentPeriodStart: info.currentPeriodStart ?? existing?.currentPeriodStart ?? null,
        currentPeriodEnd: info.currentPeriodEnd ?? existing?.currentPeriodEnd ?? null,
        trialStart: info.trialStart ?? existing?.trialStart ?? null,
        trialEnd: info.trialEnd ?? existing?.trialEnd ?? null,
        cancelAtPeriodEnd: info.cancelAtPeriodEnd,
        cancelAt: info.cancelAt,
        canceledAt: info.canceledAt ?? existing?.canceledAt ?? null,
        // El fallo se limpia al volver a active/trialing; si sigue past_due se conserva el primero.
        paymentFailedAt: status === 'past_due' || status === 'unpaid'
          ? (existing?.paymentFailedAt ?? eventCreatedAt)
          : null,
        lastEventAt: eventCreatedAt,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      await this.store.upsertSubscription(record);
      // Conversión de la prueba local al activarse una suscripción real.
      if (status === 'active' || status === 'trialing') {
        const trial = await this.store.getTrial();
        if (trial && trial.convertedAt === null) {
          await this.store.upsertTrial({ ...trial, convertedAt: now, updatedAt: now });
        }
      }
      return record;
    });
  }

  async syncInvoice(
    tenantId: string, info: StripeInvoiceInfo, eventCreatedAt: string,
  ): Promise<PaymentRecord> {
    return runWithTenant({ tenantId, userId: null, role: 'owner' }, async () => {
      const existing = (await this.store.listPaymentRecords(100))
        .find((p) => p.stripeInvoiceId === info.id) ?? null;
      const now = this.now().toISOString();
      const record: PaymentRecord = {
        id: existing?.id ?? randomUUID(),
        tenantId,
        stripeInvoiceId: info.id,
        stripeSubscriptionId: info.subscriptionId ?? existing?.stripeSubscriptionId ?? null,
        stripeCustomerId: info.customerId ?? existing?.stripeCustomerId ?? null,
        number: info.number ?? existing?.number ?? null,
        status: info.status ?? existing?.status ?? null,
        amountDueCents: info.amountDueCents,
        amountPaidCents: info.amountPaidCents,
        currency: info.currency,
        periodStart: info.periodStart ?? existing?.periodStart ?? null,
        periodEnd: info.periodEnd ?? existing?.periodEnd ?? null,
        hostedInvoiceUrl: info.hostedInvoiceUrl ?? existing?.hostedInvoiceUrl ?? null,
        invoicePdfUrl: info.invoicePdfUrl ?? existing?.invoicePdfUrl ?? null,
        paidAt: info.paidAt ?? existing?.paidAt ?? null,
        lastEventAt: eventCreatedAt,
        createdAt: existing?.createdAt ?? info.createdAt ?? now,
        updatedAt: now,
      };
      await this.store.upsertPaymentRecord(record);
      return record;
    });
  }

  private async resolveTenantForEvent(event: StripeEventInfo): Promise<string | null> {
    const obj = event.object;
    const meta = typeof obj.metadata === 'object' && obj.metadata !== null
      ? (obj.metadata as Record<string, unknown>) : {};
    const fromMeta = typeof meta.tenant_id === 'string' ? meta.tenant_id : null;
    const customerId = typeof obj.customer === 'string' ? obj.customer
      : typeof (obj.customer as Record<string, unknown> | undefined)?.id === 'string'
        ? ((obj.customer as Record<string, unknown>).id as string) : null;
    const fromCustomer = customerId ? await this.store.findTenantByStripeCustomer(customerId) : null;
    // La metadata solo se acepta si coincide con el cliente registrado (o si aún
    // no hay cliente registrado, p. ej. checkout completado antes de guardar).
    if (fromCustomer && fromMeta && fromCustomer !== fromMeta) {
      this.log(`[billing] webhook ${event.type}: metadata tenant no coincide con el cliente; se usa el cliente registrado`);
      return fromCustomer;
    }
    return fromCustomer ?? fromMeta;
  }

  /**
   * Procesa un webhook YA verificado (firma validada por la librería de Stripe).
   * Idempotente por id de evento; tolerante a duplicados y a desorden.
   */
  async handleWebhookEvent(event: StripeEventInfo): Promise<{ outcome: string; duplicate?: boolean }> {
    if (event.livemode) {
      // S4 es solo test: un evento de producción se registra y se ignora.
      await this.store.recordBillingEvent({
        stripeEventId: event.id, type: event.type, tenantId: null,
        eventCreatedAt: event.createdAt, processedAt: this.now().toISOString(),
        outcome: 'ignored', detail: 'Evento livemode ignorado (S4 solo modo test)',
      });
      return { outcome: 'ignored' };
    }
    const isNew = await this.store.recordBillingEvent({
      stripeEventId: event.id, type: event.type, tenantId: null,
      eventCreatedAt: event.createdAt, processedAt: this.now().toISOString(),
      outcome: 'processed', detail: '',
    });
    if (!isNew) return { outcome: 'duplicate', duplicate: true };

    try {
      const tenantId = await this.resolveTenantForEvent(event);
      let outcome: 'processed' | 'ignored' | 'stale' = 'processed';
      let detail = '';

      switch (event.type) {
        case 'checkout.session.completed': {
          const session = normalizeCheckoutSession(event.object);
          if (!tenantId) { outcome = 'ignored'; detail = 'Empresa no identificada'; break; }
          if (session.customerId) {
            await runWithTenant({ tenantId, userId: null, role: 'owner' }, async () => {
              const existing = await this.store.getBillingCustomer();
              if (!existing) {
                const now = this.now().toISOString();
                await this.store.upsertBillingCustomer({
                  tenantId, stripeCustomerId: session.customerId as string,
                  email: null, name: null, createdAt: now, updatedAt: now,
                });
              }
            });
          }
          if (session.subscriptionId && this.configured) {
            // Se lee la suscripción de Stripe (fuente de verdad), no se fía del payload.
            const remote = await this.stripe.retrieveSubscription(session.subscriptionId);
            await this.syncSubscription(tenantId, remote, event.createdAt);
            detail = 'Suscripción sincronizada tras checkout';
          } else {
            detail = 'Checkout completado; la suscripción llegará por su propio evento';
          }
          break;
        }
        case 'customer.subscription.created':
        case 'customer.subscription.updated':
        case 'customer.subscription.deleted': {
          if (!tenantId) { outcome = 'ignored'; detail = 'Empresa no identificada'; break; }
          const info = normalizeSubscription(event.object);
          if (event.type === 'customer.subscription.deleted' && info.status !== 'canceled') {
            info.status = 'canceled';
          }
          const before = await runWithTenant({ tenantId, userId: null, role: 'owner' },
            () => this.store.getSubscriptionByStripeId(info.id));
          const record = await this.syncSubscription(tenantId, info, event.createdAt);
          if (before?.lastEventAt && event.createdAt < before.lastEventAt) {
            outcome = 'stale'; detail = 'Evento anterior al último aplicado; sin cambios';
          } else {
            detail = `Suscripción ${record.status}`;
          }
          break;
        }
        case 'invoice.paid':
        case 'invoice.payment_failed':
        case 'invoice.payment_action_required': {
          if (!tenantId) { outcome = 'ignored'; detail = 'Empresa no identificada'; break; }
          const invoice = normalizeInvoice(event.object);
          await this.syncInvoice(tenantId, invoice, event.createdAt);
          if (invoice.subscriptionId) {
            await runWithTenant({ tenantId, userId: null, role: 'owner' }, async () => {
              const sub = await this.store.getSubscriptionByStripeId(invoice.subscriptionId as string);
              if (!sub) return;
              if (event.type === 'invoice.paid' && sub.paymentFailedAt) {
                await this.store.upsertSubscription({
                  ...sub, paymentFailedAt: null, updatedAt: this.now().toISOString(),
                });
              }
              if (event.type !== 'invoice.paid' && !sub.paymentFailedAt) {
                await this.store.upsertSubscription({
                  ...sub, paymentFailedAt: event.createdAt, updatedAt: this.now().toISOString(),
                });
              }
            });
          }
          detail = event.type === 'invoice.paid' ? 'Factura pagada' : 'Pago de factura fallido o con acción requerida';
          break;
        }
        default:
          outcome = 'ignored';
          detail = 'Tipo de evento no procesado';
      }

      await this.store.updateBillingEventOutcome(event.id, outcome, detail, tenantId);
      this.log(`[billing] webhook ${event.type} -> ${outcome}${tenantId ? ` (empresa ${tenantId.slice(0, 8)}…)` : ''}`);
      return { outcome };
    } catch (err) {
      await this.store.updateBillingEventOutcome(
        event.id, 'error',
        err instanceof Error ? err.message.slice(0, 300) : 'Error desconocido',
        null,
      ).catch(() => {});
      throw err;
    }
  }

  /** Entrada del endpoint: verifica firma con la librería y procesa. */
  async handleWebhook(rawBody: Buffer, signatureHeader: string | undefined): Promise<{ outcome: string; duplicate?: boolean }> {
    if (!signatureHeader) {
      throw new StripeApiError('Falta la cabecera stripe-signature.', { code: 'invalid_signature' });
    }
    const event = await this.stripe.constructWebhookEvent(rawBody, signatureHeader);
    return this.handleWebhookEvent(event);
  }
}
