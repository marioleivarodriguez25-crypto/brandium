import { randomUUID } from 'node:crypto';
import type { AccountsStore } from '../data/accountsStore.ts';
import type { NotificationKind, NotificationRecord } from '../shared/accounts.ts';
import { hasPermission, type TenantContext } from '../shared/tenancy.ts';
import { runWithTenant } from '../tenancy/context.ts';
import { isRecord } from '../shared/validation.ts';
import type { FieldErrors } from '../shared/types.ts';
import { fail, ok, type ServiceResult } from './result.ts';
import { validateSettings, type SettingsService } from './settingsService.ts';
import type { KitchenService } from './kitchenService.ts';
import type { PurchasingService } from './purchasingService.ts';
import type { FinanceService } from './financeService.ts';
import type { AuditService } from './auditService.ts';
import type { BillingService } from './billingService.ts';
import type { DepositsService } from './depositsService.ts';

/**
 * Experiencia SaaS (S5): onboarding pausable/reanudable, dashboard con datos reales
 * y centro de notificaciones persistentes.
 *
 * - El progreso de onboarding y el perfil del establecimiento viven en `settings`
 *   (clave-valor por empresa con RLS desde S2): persistente en PostgreSQL y SQLite,
 *   aislado por tenant y sin tabla nueva.
 * - Las notificaciones nacen SOLO de hechos reales del tenant (stock por local,
 *   fianzas por vencer/vencidas, Food Cost, precios, finanzas, suscripción,
 *   invitaciones). La sincronización es idempotente por dedupeKey: el mismo
 *   hecho no se notifica dos veces, ni al consultar ni desde el worker en
 *   segundo plano (`syncNotificationsAllTenants`, temporizador del servidor
 *   como el de informes programados; ver notificationsWorker.ts).
 * - Nada de cifras inventadas: sin datos, el dashboard devuelve estados vacíos.
 */

export const ONBOARDING_STEPS = [
  'welcome', 'establishment', 'business', 'finance', 'kitchen', 'finish',
] as const;
export type OnboardingStep = (typeof ONBOARDING_STEPS)[number];

export interface OnboardingState {
  status: 'pending' | 'in_progress' | 'completed' | 'skipped';
  /** Paso actual (1-6) donde se quedó; reanudar vuelve aquí. */
  step: number;
  completedSteps: number[];
  startedAt: string | null;
  updatedAt: string | null;
  completedAt: string | null;
  /** Hechos reales que alimentan el paso Kitchen y las recomendaciones. */
  facts: { ingredientCount: number; recipeCount: number; pricedRecipeCount: number };
  settings: Awaited<ReturnType<SettingsService['get']>>;
}

export interface ExperienceDeps {
  store: AccountsStore;
  settings: SettingsService;
  kitchen: KitchenService;
  purchasing: PurchasingService;
  finance?: FinanceService | undefined;
  audit?: AuditService | undefined;
  billing?: BillingService | undefined;
  deposits?: DepositsService | undefined;
  now?: () => Date;
  newId?: () => string;
}

const KEYS = {
  status: 'onboarding.status',
  step: 'onboarding.step',
  completed: 'onboarding.completedSteps',
  startedAt: 'onboarding.startedAt',
  updatedAt: 'onboarding.updatedAt',
  completedAt: 'onboarding.completedAt',
} as const;

export class ExperienceService {
  private readonly d: ExperienceDeps;
  private readonly now: () => Date;
  private readonly newId: () => string;

  constructor(deps: ExperienceDeps) {
    this.d = deps;
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? randomUUID;
  }

  // ───── Onboarding ─────

  private async facts(): Promise<OnboardingState['facts']> {
    const dash = await this.d.kitchen.dashboard();
    return {
      ingredientCount: dash.ingredientCount,
      recipeCount: dash.recipeCount,
      pricedRecipeCount: dash.withPriceCount,
    };
  }

  async onboarding(): Promise<OnboardingState> {
    const [raw, settings, facts] = await Promise.all([
      this.d.store.getSettings(), this.d.settings.get(), this.facts(),
    ]);
    const status = (['pending', 'in_progress', 'completed', 'skipped'].includes(raw[KEYS.status] ?? '')
      ? raw[KEYS.status] : 'pending') as OnboardingState['status'];
    const stepNum = Number(raw[KEYS.step]);
    const step = Number.isInteger(stepNum) && stepNum >= 1 && stepNum <= 6 ? stepNum : 1;
    let completedSteps: number[] = [];
    try {
      const parsed = JSON.parse(raw[KEYS.completed] ?? '[]') as unknown;
      if (Array.isArray(parsed)) {
        completedSteps = parsed.filter((n): n is number => Number.isInteger(n) && n >= 1 && n <= 6);
      }
    } catch { /* progreso ilegible: se empieza de cero, sin perder datos del negocio */ }
    return {
      status, step, completedSteps,
      startedAt: raw[KEYS.startedAt] || null,
      updatedAt: raw[KEYS.updatedAt] || null,
      completedAt: raw[KEYS.completedAt] || null,
      facts, settings,
    };
  }

  /**
   * Guarda el avance de un paso. Los pasos 2-4 pueden traer datos del perfil
   * (se validan igual que en Configuración y persisten en settings del tenant).
   * Ningún campo es imprescindible para avanzar salvo el nombre del negocio si se envía.
   */
  async saveOnboardingStep(ctx: TenantContext, input: unknown): Promise<ServiceResult<OnboardingState>> {
    if (!hasPermission(ctx.role, 'settings:write')) {
      return fail(403, 'Tu rol no permite configurar la empresa', { code: 'forbidden' });
    }
    if (!isRecord(input)) return fail(400, 'Datos no válidos');
    const errors: FieldErrors = {};
    const step = Number(input.step);
    if (!Number.isInteger(step) || step < 1 || step > 6) errors.step = 'El paso debe estar entre 1 y 6';
    const action = input.action === undefined ? 'next' : input.action;
    if (action !== 'next' && action !== 'pause' && action !== 'skip' && action !== 'complete' && action !== 'restart') {
      errors.action = 'La acción no es válida';
    }
    if (Object.keys(errors).length) return fail(400, 'Revisa los datos', { errors });

    // Datos del perfil que trae el paso: se fusionan sobre los ajustes actuales y se
    // validan con las mismas reglas que Configuración (sin obligar a rellenar todo).
    if (isRecord(input.settings)) {
      const current = await this.d.settings.get();
      const merged = { ...current, ...input.settings };
      if (!merged.businessName) merged.businessName = current.businessName || 'Mi establecimiento';
      const v = validateSettings(merged);
      if (!v.ok) return fail(400, 'Revisa los datos', { errors: v.errors });
      const saved = await this.d.settings.update(v.value);
      if (!saved.ok) return saved;
    }

    const state = await this.onboarding();
    const now = this.now().toISOString();
    const completed = new Set(state.completedSteps);
    let status: OnboardingState['status'] = 'in_progress';
    let nextStep = step;
    if (action === 'restart') {
      completed.clear();
      nextStep = 1;
    } else if (action === 'skip') {
      status = 'skipped';
    } else if (action === 'complete' || (action === 'next' && step === 6)) {
      completed.add(6);
      status = 'completed';
      nextStep = 6;
    } else if (action === 'next') {
      completed.add(step);
      nextStep = Math.min(6, step + 1);
    }
    await this.d.store.setSettings({
      [KEYS.status]: status,
      [KEYS.step]: String(nextStep),
      [KEYS.completed]: JSON.stringify([...completed].sort((a, b) => a - b)),
      [KEYS.startedAt]: state.startedAt ?? now,
      [KEYS.updatedAt]: now,
      [KEYS.completedAt]: status === 'completed' ? now : (state.completedAt ?? ''),
    }, now);
    return ok(await this.onboarding());
  }

  // ───── Notificaciones ─────

  private note(
    dedupeKey: string, kind: NotificationKind, severity: NotificationRecord['severity'],
    title: string, body: string, link: string | null,
  ): NotificationRecord {
    return {
      id: this.newId(), tenantId: '', dedupeKey, kind, severity, title, body, link,
      readAt: null, createdAt: this.now().toISOString(),
    };
  }

  /**
   * Sincroniza notificaciones desde hechos reales del tenant. Idempotente:
   * ejecutar dos veces no duplica (dedupeKey única por empresa).
   */
  async syncNotifications(ctx: TenantContext): Promise<{ created: number }> {
    const notes: NotificationRecord[] = [];
    const [dash, extras] = await Promise.all([
      this.d.kitchen.dashboard(), this.d.purchasing.dashboardExtras(),
    ]);
    for (const a of dash.aboveTarget.slice(0, 10)) {
      notes.push(this.note(
        `food-cost:${a.id}:${a.foodCostPct}`, 'food_cost', 'warn',
        `Food Cost elevado: ${a.name}`,
        `Está en ${a.foodCostPct} % y su objetivo es ${a.targetFoodCostPct} %. Revisa escandallo o precio de venta.`,
        `#/kitchen/recipes/${a.id}`,
      ));
    }
    for (const a of dash.priceAlerts.slice(0, 10)) {
      notes.push(this.note(
        `price:${a.ingredientId ?? a.name}:${a.recordedAt}`, 'finance', 'warn',
        `Subida de precio: ${a.name}`,
        `Ha subido un ${a.changePct} % en los últimos 30 días.`,
        '#/kitchen/ingredients',
      ));
    }
    for (const a of extras.inventory.attention.slice(0, 10)) {
      notes.push(this.note(
        `stock:${a.ingredientId}:${a.locationId ?? ''}:${a.stock}`, 'inventory', a.status === 'out' ? 'bad' : 'warn',
        a.status === 'out' ? `Sin existencias: ${a.name}` : `Stock bajo: ${a.name}`,
        a.status === 'out'
          ? `Este ingrediente está agotado${a.locationName ? ` en ${a.locationName}` : ''}.`
          : `Está en su stock mínimo o por debajo${a.locationName ? ` en ${a.locationName}` : ''}.`,
        '#/inventory',
      ));
    }
    if (extras.purchasing.pendingCount > 0) {
      notes.push(this.note(
        `purchases-pending:${extras.purchasing.pendingCount}`, 'admin', 'info',
        'Compras pendientes de recibir',
        `Tienes ${extras.purchasing.pendingCount} compra${extras.purchasing.pendingCount === 1 ? '' : 's'} pendiente${extras.purchasing.pendingCount === 1 ? '' : 's'} de recibir.`,
        '#/purchases/orders',
      ));
    }
    if (this.d.finance) {
      const summary = await this.d.finance.summary({ months: 2 });
      if (summary.ok) {
        const cur = summary.value.current;
        if (Number(cur.result) < 0 && (cur.incomeCount > 0 || cur.expenseCount > 0)) {
          notes.push(this.note(
            `finance-result:${cur.month}:${cur.result}`, 'finance', 'bad',
            'Resultado del mes en negativo',
            `El resultado de ${cur.month} es ${cur.result} € con los datos registrados hasta ahora.`,
            '#/finance/summary',
          ));
        }
      }
    }
    if (this.d.deposits) {
      for (const a of (await this.d.deposits.dueAlerts()).slice(0, 10)) {
        const who = a.counterparty ? ` (${a.counterparty})` : '';
        notes.push(this.note(
          a.overdue ? `deposit-overdue:${a.id}:${a.dueAt}` : `deposit-due:${a.id}:${a.dueAt}`,
          'finance', a.overdue ? 'bad' : 'warn',
          a.overdue ? `Fianza vencida sin resolver${who}` : `Fianza próxima a vencer${who}`,
          a.overdue
            ? `La fianza de ${a.amount} € venció el ${a.dueAt} y sigue activa. Registra su devolución o su retención.`
            : `La fianza de ${a.amount} € vence el ${a.dueAt} (en ${a.daysToDue} día${a.daysToDue === 1 ? '' : 's'}).`,
          '#/finance/deposits',
        ));
      }
    }
    const invitations = await this.d.store.listInvitations(ctx.tenantId);
    for (const inv of invitations.filter((i) => i.status === 'pending').slice(0, 10)) {
      notes.push(this.note(
        `invitation:${inv.id}`, 'invitation', 'info',
        'Invitación pendiente',
        `${inv.email} aún no ha aceptado la invitación (caduca el ${inv.expiresAt.slice(0, 10)}).`,
        '#/settings/companies',
      ));
    }
    if (this.d.billing) {
      const overview = await this.d.billing.overview(ctx);
      if (overview.ok) {
        const sub = overview.value.subscription;
        if (sub?.paymentFailedAt || sub?.status === 'past_due' || sub?.status === 'unpaid') {
          notes.push(this.note(
            `billing-payment-failed:${sub.paymentFailedAt ?? sub.status}`, 'subscription', 'bad',
            'Pago de la suscripción fallido',
            'Actualiza el método de pago en Facturación para no perder el acceso.',
            '#/settings/billing',
          ));
        }
        const trial = overview.value.trial;
        if (trial && !trial.converted && trial.daysLeft <= 3) {
          notes.push(this.note(
            `billing-trial-ending:${trial.endsAt}`, 'subscription', 'warn',
            'Tu prueba gratuita termina pronto',
            `Quedan ${trial.daysLeft} día${trial.daysLeft === 1 ? '' : 's'} de prueba.`,
            '#/settings/billing',
          ));
        }
        if (sub?.cancelAtPeriodEnd && sub.currentPeriodEnd) {
          notes.push(this.note(
            `billing-cancel-scheduled:${sub.currentPeriodEnd}`, 'subscription', 'warn',
            'Cancelación programada',
            `Tu suscripción se cancelará el ${sub.currentPeriodEnd.slice(0, 10)}. Puedes reactivarla en Facturación.`,
            '#/settings/billing',
          ));
        }
      }
    }
    let created = 0;
    for (const n of notes) {
      if (await this.d.store.createNotification(n)) created++;
    }
    return { created };
  }

  /**
   * Worker en segundo plano: sincroniza las notificaciones de cada empresa
   * activa en su propio contexto (RLS), en serie para no saturar la base de
   * datos ni bloquear peticiones. Solo reutiliza los hechos reales de
   * `syncNotifications`; el dedupe (UNIQUE tenant_id+dedupe_key) evita
   * duplicados entre pasadas y entre instancias. Si una empresa falla, se
   * cuenta y se sigue con las demás.
   */
  async syncNotificationsAllTenants(
    onTenantError?: (tenantId: string, err: unknown) => void,
  ): Promise<{ tenants: number; created: number; failed: number }> {
    const ids = await this.d.store.listActiveTenantIds();
    let created = 0;
    let failed = 0;
    for (const tenantId of ids) {
      const ctx: TenantContext = { tenantId, userId: null, role: 'owner' };
      try {
        const r = await runWithTenant(ctx, () => this.syncNotifications(ctx));
        created += r.created;
      } catch (err) {
        failed++;
        onTenantError?.(tenantId, err);
      }
    }
    return { tenants: ids.length, created, failed };
  }

  async listNotifications(ctx: TenantContext, limit = 50): Promise<{
    notifications: NotificationRecord[]; unread: number;
  }> {
    await this.syncNotifications(ctx);
    const [notifications, unread] = await Promise.all([
      this.d.store.listNotifications(Math.min(100, Math.max(1, limit))),
      this.d.store.countUnreadNotifications(),
    ]);
    return { notifications, unread };
  }

  async markRead(id: string): Promise<ServiceResult<{ unread: number }>> {
    const found = await this.d.store.markNotificationRead(id, this.now().toISOString());
    if (!found) return fail(404, 'La notificación no existe');
    return ok({ unread: await this.d.store.countUnreadNotifications() });
  }

  async markAllRead(): Promise<{ marked: number; unread: number }> {
    const marked = await this.d.store.markAllNotificationsRead(this.now().toISOString());
    return { marked, unread: await this.d.store.countUnreadNotifications() };
  }

  // ───── Dashboard financiero (solo datos reales del tenant) ─────

  async dashboard(ctx: TenantContext, opts: { month?: string; months?: number } = {}) {
    const [kitchen, extras, onboarding, notifications] = await Promise.all([
      this.d.kitchen.dashboard(),
      this.d.purchasing.dashboardExtras(),
      this.onboarding(),
      this.listNotifications(ctx, 5),
    ]);
    let finance = null;
    if (this.d.finance) {
      const summary = await this.d.finance.summary({
        ...(opts.month ? { month: opts.month } : {}),
        months: opts.months ?? 6,
      });
      if (!summary.ok) return summary;
      finance = summary.value;
    }
    const activity = this.d.audit && hasPermission(ctx.role, 'audit:read')
      ? await this.d.audit.list({ limit: 8 })
      : [];
    return ok({
      ...kitchen,
      ...extras,
      finance,
      onboarding: {
        status: onboarding.status, step: onboarding.step,
        completedSteps: onboarding.completedSteps, facts: onboarding.facts,
      },
      notifications,
      activity,
      period: finance
        ? { month: finance.month, months: finance.months.length }
        : { month: opts.month ?? null, months: opts.months ?? 6 },
    });
  }
}
