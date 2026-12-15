import {
  PLAN_IDS, PLANS, type BillingInterval, type PlanDefinition, type PlanId,
} from '../shared/billing.ts';

/**
 * Configuración de facturación (S4): TODO llega por variables de entorno.
 *
 *   STRIPE_SECRET_KEY            clave secreta de Stripe. SOLO modo test en S4:
 *                                una clave de producción (sk_live_/rk_live_) hace
 *                                que la configuración sea inválida y no se cobre nada.
 *   STRIPE_WEBHOOK_SECRET        secreto de firma del endpoint de webhooks.
 *   STRIPE_PRICE_ESENCIAL_MONTH  Price ID del plan Esencial mensual (49 € sin IVA)
 *   STRIPE_PRICE_PROFESIONAL_MONTH / STRIPE_PRICE_GRUPO_MONTH
 *   STRIPE_PRICE_<PLAN>_YEAR     Price IDs anuales (opcionales)
 *   BILLING_ANNUAL_PRICE_CENTS_<PLAN>  precio anual mostrado, en céntimos (opcional;
 *                                por defecto 10 × mensual: dos meses de descuento)
 *   TRIAL_DAYS                   días de prueba gratuita (0 = sin prueba; defecto 14)
 *   BILLING_GRACE_DAYS           días de gracia con pago fallido (defecto 7)
 *   BILLING_GRUPO_PURCHASABLE=1  permite comprar Grupo (defecto: lista de espera)
 *   BILLING_ENFORCE=1            aplica los límites de plan en el servidor (defecto:
 *                                apagado, para no romper instalaciones existentes;
 *                                el entitlement se calcula y se expone siempre)
 *   APP_BASE_URL                 base pública para success/cancel/portal
 *
 * Sin STRIPE_SECRET_KEY la facturación queda «no configurada»: el panel muestra los
 * planes y el estado, pero no se puede pagar y ningún acceso se bloquea. Nunca hay
 * claves en el frontend ni en el repositorio.
 */

export class BillingConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BillingConfigError';
  }
}

export type StripeMode = 'test' | 'unconfigured';

export interface BillingConfig {
  mode: StripeMode;
  /** Solo en el servidor; jamás se serializa a la API ni se escribe en logs. */
  secretKey: string | null;
  webhookSecret: string | null;
  /** Price IDs por plan e intervalo (null = no configurado). */
  priceIds: Record<PlanId, Record<BillingInterval, string | null>>;
  /** Precio anual mostrado por plan, en céntimos sin IVA. */
  annualPriceCents: Record<PlanId, number>;
  trialDays: number;
  graceDays: number;
  grupoPurchasable: boolean;
  enforceLimits: boolean;
  appBaseUrl: string;
  /** Avisos no fatales para el arranque (sin secretos). */
  warnings: string[];
}

const intEnv = (
  env: Record<string, string | undefined>, name: string, fallback: number, min: number, max: number,
): number => {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new BillingConfigError(`${name}="${raw}" no es válido (entero entre ${min} y ${max})`);
  }
  return n;
};

const boolEnv = (env: Record<string, string | undefined>, name: string): boolean =>
  ['1', 'true', 'yes'].includes((env[name] ?? '').trim().toLowerCase());

const priceEnvName = (plan: PlanId, interval: BillingInterval): string =>
  `STRIPE_PRICE_${plan.toUpperCase()}_${interval === 'month' ? 'MONTH' : 'YEAR'}`;

export function billingConfigFromEnv(env: Record<string, string | undefined>): BillingConfig {
  const warnings: string[] = [];
  const secretKey = env.STRIPE_SECRET_KEY?.trim() || null;
  const webhookSecret = env.STRIPE_WEBHOOK_SECRET?.trim() || null;

  if (secretKey && /^(sk|rk)_live_/.test(secretKey)) {
    // S4 es solo modo test: con una clave de producción no se activa nada.
    throw new BillingConfigError(
      'STRIPE_SECRET_KEY es una clave de PRODUCCIÓN y S4 solo admite modo test (sk_test_…). '
      + 'No se ha activado ningún cobro. Quita la clave o usa una de test.',
    );
  }
  if (secretKey && !/^(sk|rk)_test_/.test(secretKey)) {
    throw new BillingConfigError('STRIPE_SECRET_KEY no parece una clave de test de Stripe (debe empezar por sk_test_ o rk_test_)');
  }
  if (webhookSecret && !webhookSecret.startsWith('whsec_')) {
    throw new BillingConfigError('STRIPE_WEBHOOK_SECRET no parece un secreto de webhook de Stripe (debe empezar por whsec_)');
  }

  const priceIds = {} as BillingConfig['priceIds'];
  const annualPriceCents = {} as BillingConfig['annualPriceCents'];
  for (const plan of PLAN_IDS) {
    priceIds[plan] = {
      month: env[priceEnvName(plan, 'month')]?.trim() || null,
      year: env[priceEnvName(plan, 'year')]?.trim() || null,
    };
    for (const interval of ['month', 'year'] as const) {
      const v = priceIds[plan][interval];
      if (v && !v.startsWith('price_')) {
        throw new BillingConfigError(`${priceEnvName(plan, interval)} no parece un Price ID de Stripe (debe empezar por price_)`);
      }
    }
    annualPriceCents[plan] = intEnv(
      env, `BILLING_ANNUAL_PRICE_CENTS_${plan.toUpperCase()}`,
      PLANS[plan].monthlyPriceCents * 10, 100, 10_000_000,
    );
  }

  const mode: StripeMode = secretKey ? 'test' : 'unconfigured';
  if (mode === 'test') {
    if (!webhookSecret) {
      warnings.push('Stripe en modo test sin STRIPE_WEBHOOK_SECRET: los webhooks se rechazarán y el estado no se sincronizará.');
    }
    for (const plan of PLAN_IDS) {
      if (PLANS[plan].purchasable && !priceIds[plan].month) {
        warnings.push(`Falta ${priceEnvName(plan, 'month')}: el plan ${PLANS[plan].name} no se podrá comprar.`);
      }
    }
  } else if (webhookSecret || PLAN_IDS.some((p) => priceIds[p].month || priceIds[p].year)) {
    warnings.push('Hay variables de Stripe pero falta STRIPE_SECRET_KEY: la facturación queda sin configurar y no se cobra nada.');
  }

  return {
    mode,
    secretKey,
    webhookSecret,
    priceIds,
    annualPriceCents,
    trialDays: intEnv(env, 'TRIAL_DAYS', 14, 0, 365),
    graceDays: intEnv(env, 'BILLING_GRACE_DAYS', 7, 0, 90),
    grupoPurchasable: boolEnv(env, 'BILLING_GRUPO_PURCHASABLE'),
    enforceLimits: boolEnv(env, 'BILLING_ENFORCE'),
    appBaseUrl: (env.APP_BASE_URL?.trim() || 'http://127.0.0.1:3000').replace(/\/+$/, ''),
    warnings,
  };
}

/** Configuración para la demo en el navegador: planes visibles, pagos imposibles. */
export function demoBillingConfig(): BillingConfig {
  return billingConfigFromEnv({});
}

/** ¿Se puede comprar este plan con esta configuración? (sin mirar Stripe) */
export function planPurchasable(config: BillingConfig, plan: PlanDefinition): boolean {
  if (plan.id === 'grupo') return config.grupoPurchasable;
  return plan.purchasable;
}

/** Price ID configurado para plan+intervalo, o null. Nunca sale del frontend. */
export function priceIdFor(config: BillingConfig, plan: PlanId, interval: BillingInterval): string | null {
  return config.priceIds[plan][interval];
}

/** Plan+intervalo que corresponde a un Price ID conocido, o null si es ajeno. */
export function planForPriceId(
  config: BillingConfig, priceId: string | null | undefined,
): { planId: PlanId; interval: BillingInterval } | null {
  if (!priceId) return null;
  for (const plan of PLAN_IDS) {
    for (const interval of ['month', 'year'] as const) {
      if (config.priceIds[plan][interval] === priceId) return { planId: plan, interval };
    }
  }
  return null;
}
