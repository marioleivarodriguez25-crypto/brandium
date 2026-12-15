import { randomUUID } from 'node:crypto';
import type { AccountsStore } from '../data/accountsStore.ts';
import type { Repository } from '../data/repository.ts';
import type { BetaStore, FeedbackRecord } from '../beta/store.ts';
import {
  ACTIVATION_CRITERIA, ACTIVATION_DEFINITION, BETA_INTERNAL_OBJECTIVES, BETA_REFERENCE_PRICE_EUR,
  FEEDBACK_KINDS, FEEDBACK_MODULES, FEEDBACK_SEVERITIES, FEEDBACK_STATUSES,
  type FeedbackKind, type FeedbackModule, type FeedbackSeverity, type FeedbackStatus,
} from '../shared/beta.ts';
import { hasPermission, type TenantContext } from '../shared/tenancy.ts';
import { isRecord } from '../shared/validation.ts';
import type { FieldErrors } from '../shared/types.ts';
import { fail, ok, type ServiceResult } from './result.ts';
import type { ExperienceService } from './experienceService.ts';
import type { BillingService } from './billingService.ts';

/**
 * Beta privada (S8): feedback de clientes piloto y métricas internas por empresa.
 *
 * - Cualquier miembro puede enviar feedback de SU empresa; solo ve el suyo.
 *   Propietario/administrador ven y gestionan todo el feedback de su empresa.
 *   Nadie ve el feedback de otra empresa (aislamiento por tenant en la BD).
 * - Las métricas se calculan de datos reales ya existentes (Kitchen, compras,
 *   finanzas, actividad, suscripción). Sin analítica externa y sin cifras
 *   inventadas: lo que no se puede medir todavía se dice, no se simula.
 * - El registro comercial de prospectos y las métricas globales de la beta NO
 *   viven aquí: exigirían un rol de plataforma que hoy no existe (ver docs/BETA.md).
 */

export interface BetaDeps {
  beta: BetaStore;
  store: AccountsStore;
  repo: Repository;
  experience?: ExperienceService | undefined;
  billing?: BillingService | undefined;
  now?: () => Date;
  newId?: () => string;
}

const text = (v: unknown, max: number): string | null =>
  typeof v === 'string' && v.trim().length >= 1 && v.trim().length <= max ? v.trim() : null;

export class BetaService {
  private readonly d: BetaDeps;
  private readonly now: () => Date;
  private readonly newId: () => string;

  constructor(deps: BetaDeps) {
    this.d = deps;
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? randomUUID;
  }

  private canManage(ctx: TenantContext): boolean {
    return hasPermission(ctx.role, 'beta:manage');
  }

  // ───── Feedback ─────

  async createFeedback(ctx: TenantContext, input: unknown): Promise<ServiceResult<FeedbackRecord>> {
    if (!ctx.userId) return fail(401, 'Inicia sesión para enviar comentarios');
    if (!isRecord(input)) return fail(400, 'Datos no válidos');
    const errors: FieldErrors = {};
    const kind = input.kind as FeedbackKind;
    if (!FEEDBACK_KINDS.includes(kind)) errors.kind = 'Elige el tipo de comentario';
    const module_ = (input.module ?? 'other') as FeedbackModule;
    if (!FEEDBACK_MODULES.includes(module_)) errors.module = 'Elige el módulo';
    const severity = (input.severity ?? 'medium') as FeedbackSeverity;
    if (!FEEDBACK_SEVERITIES.includes(severity)) errors.severity = 'Elige la prioridad';
    const title = text(input.title, 160);
    if (!title) errors.title = 'Escribe un título breve (máx. 160 caracteres)';
    const details = input.details === undefined || input.details === '' ? '' : text(input.details, 4000);
    if (details === null) errors.details = 'El detalle es demasiado largo (máx. 4000 caracteres)';
    let satisfaction: number | null = null;
    if (input.satisfaction !== undefined && input.satisfaction !== null && input.satisfaction !== '') {
      const n = Number(input.satisfaction);
      if (!Number.isInteger(n) || n < 1 || n > 5) errors.satisfaction = 'La satisfacción va de 1 a 5';
      else satisfaction = n;
    }
    if (Object.keys(errors).length) return fail(400, 'Revisa los datos', { errors });
    const now = this.now().toISOString();
    const record: FeedbackRecord = {
      id: this.newId(), tenantId: ctx.tenantId, authorUserId: ctx.userId,
      kind, severity, module: module_, status: 'open',
      title: title as string, details: details ?? '', satisfaction,
      resolution: null, createdAt: now, updatedAt: now, resolvedAt: null,
    };
    await this.d.beta.createFeedback(record);
    return ok(record);
  }

  /** Propietario/admin: todo el feedback de la empresa. Resto: solo el propio. */
  async listFeedback(ctx: TenantContext): Promise<{ feedback: FeedbackRecord[]; canManage: boolean }> {
    const all = await this.d.beta.listFeedback();
    const feedback = this.canManage(ctx) ? all : all.filter((f) => f.authorUserId === ctx.userId);
    return { feedback, canManage: this.canManage(ctx) };
  }

  async updateFeedback(ctx: TenantContext, id: string, input: unknown): Promise<ServiceResult<FeedbackRecord>> {
    if (!this.canManage(ctx)) {
      return fail(403, 'Solo el propietario o un administrador gestiona el feedback de la empresa', { code: 'forbidden' });
    }
    if (!isRecord(input)) return fail(400, 'Datos no válidos');
    const current = await this.d.beta.getFeedback(id);
    if (!current) return fail(404, 'El comentario no existe');
    const errors: FieldErrors = {};
    let status = current.status;
    if (input.status !== undefined) {
      if (!FEEDBACK_STATUSES.includes(input.status as FeedbackStatus)) errors.status = 'Estado no válido';
      else status = input.status as FeedbackStatus;
    }
    let severity = current.severity;
    if (input.severity !== undefined) {
      if (!FEEDBACK_SEVERITIES.includes(input.severity as FeedbackSeverity)) errors.severity = 'Prioridad no válida';
      else severity = input.severity as FeedbackSeverity;
    }
    let resolution = current.resolution;
    if (input.resolution !== undefined) {
      resolution = input.resolution === '' || input.resolution === null ? null : text(input.resolution, 2000);
      if (input.resolution && resolution === null) errors.resolution = 'La resolución es demasiado larga';
    }
    if (Object.keys(errors).length) return fail(400, 'Revisa los datos', { errors });
    const now = this.now().toISOString();
    const updated: FeedbackRecord = {
      ...current, status, severity, resolution, updatedAt: now,
      resolvedAt: status === 'resolved' || status === 'closed' ? (current.resolvedAt ?? now) : null,
    };
    if (!await this.d.beta.updateFeedback(updated)) return fail(404, 'El comentario no existe');
    return ok(updated);
  }

  // ───── Métricas internas y activación (solo datos reales de la empresa) ─────

  async metrics(ctx: TenantContext) {
    const [ingredients, recipes, suppliers, purchases, financeEntries, members, audit, feedback] =
      await Promise.all([
        this.d.repo.listIngredients(),
        this.d.repo.listRecipes(),
        this.d.repo.listSuppliers(),
        this.d.repo.listPurchases(),
        this.d.repo.listFinanceEntries(),
        this.d.store.listMembers(ctx.tenantId),
        this.d.store.listAudit({ limit: 500 }),
        this.d.beta.listFeedback(),
      ]);
    const onboarding = this.d.experience ? await this.d.experience.onboarding() : null;
    const pricedRecipes = recipes.filter((r) => r.sellingPriceGross !== null).length;

    // Actividad: días distintos con registro en la ventana de activación.
    const since = this.now().getTime() - ACTIVATION_CRITERIA.windowDays * 24 * 60 * 60 * 1000;
    const activeDays = new Set(
      audit.filter((a) => new Date(a.at).getTime() >= since).map((a) => a.at.slice(0, 10)),
    );
    const activeUsers = new Set(
      audit.filter((a) => new Date(a.at).getTime() >= since && a.userId).map((a) => a.userId as string),
    );

    const checklist = [
      { id: 'onboarding', label: 'Configuración inicial completada', done: onboarding?.status === 'completed' },
      { id: 'ingredients', label: `Al menos ${ACTIVATION_CRITERIA.minIngredients} ingredientes`, done: ingredients.length >= ACTIVATION_CRITERIA.minIngredients, value: ingredients.length },
      { id: 'priced_recipes', label: `Al menos ${ACTIVATION_CRITERIA.minPricedRecipes} recetas con precio de venta`, done: pricedRecipes >= ACTIVATION_CRITERIA.minPricedRecipes, value: pricedRecipes },
      { id: 'supplier_or_purchase', label: 'Al menos 1 proveedor o compra', done: suppliers.length + purchases.length >= ACTIVATION_CRITERIA.minSuppliersOrPurchases, value: suppliers.length + purchases.length },
      { id: 'finance_entry', label: 'Al menos 1 apunte financiero', done: financeEntries.length >= ACTIVATION_CRITERIA.minFinanceEntries, value: financeEntries.length },
      { id: 'active_days', label: `Actividad en ${ACTIVATION_CRITERIA.minActiveDays} días distintos en ${ACTIVATION_CRITERIA.windowDays} días`, done: activeDays.size >= ACTIVATION_CRITERIA.minActiveDays, value: activeDays.size },
    ];

    let subscription: { status: string; planId: string | null; cancelAtPeriodEnd: boolean } | null = null;
    let trialConverted = false;
    if (this.d.billing) {
      const overview = await this.d.billing.overview(ctx);
      if (overview.ok) {
        const sub = overview.value.subscription;
        subscription = sub
          ? { status: sub.status, planId: sub.planId, cancelAtPeriodEnd: sub.cancelAtPeriodEnd }
          : null;
        trialConverted = overview.value.trial?.converted ?? false;
      }
    }

    const open = feedback.filter((f) => f.status === 'open' || f.status === 'in_progress');
    const resolved = feedback.filter((f) => f.status === 'resolved' || f.status === 'closed');
    const ratings = feedback.map((f) => f.satisfaction).filter((n): n is number => n !== null);

    return {
      definition: ACTIVATION_DEFINITION,
      activated: checklist.every((c) => c.done),
      checklist,
      counts: {
        members: members.length,
        activeUsersWindow: activeUsers.size,
        activeDaysWindow: activeDays.size,
        ingredients: ingredients.length,
        recipes: recipes.length,
        pricedRecipes,
        suppliers: suppliers.length,
        purchases: purchases.length,
        financeEntries: financeEntries.length,
      },
      feedback: {
        total: feedback.length,
        open: open.length,
        resolved: resolved.length,
        openCritical: open.filter((f) => f.severity === 'critical').length,
        satisfactionAvg: ratings.length
          ? Math.round((ratings.reduce((a, b) => a + b, 0) / ratings.length) * 100) / 100
          : null,
        satisfactionCount: ratings.length,
      },
      subscription,
      trialConverted,
      referencePriceEur: BETA_REFERENCE_PRICE_EUR,
      objectives: BETA_INTERNAL_OBJECTIVES,
      notes: [
        'Métricas internas de esta empresa, calculadas de sus datos reales. Sin analítica externa.',
        'El uso de Dashboard/Informes no se registra por pantalla todavía: se aproxima por actividad registrada, no se inventa.',
        'Las métricas globales de la beta (todos los pilotos) requieren un rol de plataforma que aún no existe; ver docs/BETA.md.',
      ],
    };
  }
}
