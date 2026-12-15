import {
  PLANS, type EntitlementKey, type PlanDefinition, type PlanId, type SubscriptionStatus,
} from '../shared/billing.ts';
import type { SubscriptionRecord, TrialRecord } from './store.ts';

/**
 * Entitlement centralizado (S4): qué puede usar una empresa según su suscripción.
 *
 * Política (decidida aquí, en un solo sitio):
 *  - trialing / active            -> acceso completo al plan.
 *  - past_due                     -> acceso durante el periodo de gracia
 *                                    (BILLING_GRACE_DAYS desde el primer fallo);
 *                                    pasado ese plazo, acceso restringido.
 *  - incomplete                   -> el primer pago no se completó: acceso
 *                                    restringido, pero con aviso para reintentar
 *                                    (Stripe lo pasa a incomplete_expired en ~23 h).
 *  - unpaid / canceled / incomplete_expired / paused -> acceso restringido.
 *  - sin suscripción              -> acceso restringido salvo prueba local vigente.
 *  - cancelación programada (cancelAtPeriodEnd) con estado active/trialing ->
 *    acceso completo hasta el fin del periodo (currentPeriodEnd).
 *
 * «Restringido» NO borra ni oculta datos: significa que, con BILLING_ENFORCE=1,
 * los límites del plan dejan de ampliarse (no más usuarios/locales de los del
 * plan base) y la UI avisa. Nunca se bloquea por un simple retraso de
 * sincronización: si el estado local es active/trialing se respeta aunque el
 * periodo parezca vencido por poco (margen de sincronización de 72 h) hasta que
 * un webhook diga lo contrario.
 */

export type AccessLevel = 'full' | 'grace' | 'restricted';

export interface Entitlement {
  access: AccessLevel;
  /** Plan efectivo para límites/entitlements (null = ninguno: límites base). */
  planId: PlanId | null;
  status: SubscriptionStatus | 'none';
  reason: string;
  /** Fin del acceso garantizado conocido (fin de periodo, de prueba o de gracia). */
  accessUntil: string | null;
  trialDaysLeft: number | null;
  inTrial: boolean;
  cancelAtPeriodEnd: boolean;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** Margen si un webhook de renovación tarda: no bloquear por retraso de sincronización. */
export const SYNC_SLACK_MS = 72 * 60 * 60 * 1000;

export interface EntitlementInput {
  subscription: SubscriptionRecord | null;
  trial: TrialRecord | null;
  graceDays: number;
  now: Date;
}

const daysLeft = (untilIso: string, now: Date): number =>
  Math.max(0, Math.ceil((new Date(untilIso).getTime() - now.getTime()) / DAY_MS));

export function computeEntitlement(input: EntitlementInput): Entitlement {
  const { subscription: sub, trial, graceDays, now } = input;
  const nowMs = now.getTime();

  const trialActive = trial !== null && trial.convertedAt === null
    && new Date(trial.endsAt).getTime() > nowMs;

  if (!sub) {
    if (trialActive && trial) {
      return {
        access: 'full', planId: trial.planId, status: 'trialing',
        reason: 'Prueba gratuita en curso', accessUntil: trial.endsAt,
        trialDaysLeft: daysLeft(trial.endsAt, now), inTrial: true, cancelAtPeriodEnd: false,
      };
    }
    return {
      access: 'restricted', planId: null, status: 'none',
      reason: trial ? 'La prueba gratuita ha terminado' : 'Sin suscripción',
      accessUntil: null, trialDaysLeft: trial ? 0 : null, inTrial: false, cancelAtPeriodEnd: false,
    };
  }

  const base = {
    planId: sub.planId, status: sub.status, cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
    inTrial: sub.status === 'trialing',
    trialDaysLeft: sub.status === 'trialing' && sub.trialEnd ? daysLeft(sub.trialEnd, now) : null,
  };

  switch (sub.status) {
    case 'trialing':
    case 'active': {
      const until = sub.status === 'trialing' ? (sub.trialEnd ?? sub.currentPeriodEnd) : sub.currentPeriodEnd;
      // Periodo vencido hace mucho sin webhook que lo explique: restringido.
      // Vencido por poco: probablemente un retraso de sincronización, no bloquear.
      if (until && new Date(until).getTime() + SYNC_SLACK_MS < nowMs && !sub.cancelAtPeriodEnd) {
        return {
          ...base, access: 'restricted',
          reason: 'El periodo pagado terminó y no consta renovación',
          accessUntil: until,
        };
      }
      return {
        ...base, access: 'full',
        reason: sub.cancelAtPeriodEnd
          ? 'Cancelación programada: acceso hasta el fin del periodo'
          : sub.status === 'trialing' ? 'Prueba gratuita en curso' : 'Suscripción activa',
        accessUntil: until,
      };
    }
    case 'past_due': {
      const failedAt = sub.paymentFailedAt ?? sub.currentPeriodEnd ?? sub.updatedAt;
      const graceUntil = new Date(new Date(failedAt).getTime() + graceDays * DAY_MS);
      if (graceUntil.getTime() > nowMs) {
        return {
          ...base, access: 'grace',
          reason: `Pago fallido: periodo de gracia hasta el ${graceUntil.toISOString().slice(0, 10)}`,
          accessUntil: graceUntil.toISOString(),
        };
      }
      return {
        ...base, access: 'restricted',
        reason: 'Pago fallido y periodo de gracia agotado',
        accessUntil: graceUntil.toISOString(),
      };
    }
    case 'incomplete':
      return {
        ...base, access: 'restricted',
        reason: 'El primer pago no se ha completado',
        accessUntil: null,
      };
    case 'unpaid':
      return { ...base, access: 'restricted', reason: 'Suscripción impagada', accessUntil: sub.currentPeriodEnd };
    case 'canceled':
      return { ...base, access: 'restricted', reason: 'Suscripción cancelada', accessUntil: sub.currentPeriodEnd };
    case 'incomplete_expired':
      return { ...base, access: 'restricted', reason: 'El pago inicial caducó sin completarse', accessUntil: null };
    case 'paused':
      return { ...base, access: 'restricted', reason: 'Suscripción pausada', accessUntil: sub.currentPeriodEnd };
    default:
      return { ...base, access: 'restricted', reason: 'Estado de suscripción desconocido', accessUntil: null };
  }
}

/** Definición del plan efectivo; sin plan, los límites base son los de Esencial. */
export function effectivePlan(entitlement: Entitlement): PlanDefinition {
  return PLANS[entitlement.planId ?? 'esencial'];
}

/** ¿La empresa tiene esta capacidad incluida y disponible hoy? */
export function hasEntitlement(entitlement: Entitlement, key: EntitlementKey): boolean {
  if (entitlement.access === 'restricted' && entitlement.planId === null) {
    // Sin plan no hay capacidades de pago; las básicas del producto se rigen por
    // los límites base y por BILLING_ENFORCE (ver docs/BILLING.md).
    return false;
  }
  const e = effectivePlan(entitlement).entitlements[key];
  return e.included && e.available;
}

export interface LimitCheck {
  allowed: boolean;
  limit: number | null;
  current: number;
  message: string | null;
}

/** Límite de usuarios del plan efectivo frente a los miembros actuales. */
export function checkUserLimit(entitlement: Entitlement, currentMembers: number): LimitCheck {
  const plan = effectivePlan(entitlement);
  const limit = plan.limits.maxUsers;
  if (limit === null || currentMembers < limit) {
    return { allowed: true, limit, current: currentMembers, message: null };
  }
  return {
    allowed: false, limit, current: currentMembers,
    message: `Tu plan ${plan.name} incluye hasta ${limit} usuarios y ya hay ${currentMembers}. `
      + 'Amplía el plan en Configuración → Facturación para añadir más personas.',
  };
}

/** Límite de locales: hoy cada empresa es un local; se aplica al crear empresas. */
export function checkLocationLimit(entitlement: Entitlement, currentLocations: number): LimitCheck {
  const plan = effectivePlan(entitlement);
  const limit = plan.limits.maxLocations;
  if (currentLocations < limit) {
    return { allowed: true, limit, current: currentLocations, message: null };
  }
  return {
    allowed: false, limit, current: currentLocations,
    message: `Tu plan ${plan.name} incluye ${limit} local${limit === 1 ? '' : 'es'} y ya tienes ${currentLocations}.`,
  };
}
