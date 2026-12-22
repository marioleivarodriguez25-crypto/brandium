/**
 * Planes, precios y entitlements de Brandium (S4) — ÚNICA fuente de verdad comercial.
 *
 * Precios aprobados por Mario el 15 dic 2026 (sustituyen cualquier otro precio):
 * Esencial 49 €/mes, Profesional 79 €/mes (plan a empujar), Grupo 99 €/mes, sin IVA.
 *
 * Este módulo es compartido (servidor + navegador vía web/shared) y NO contiene ningún
 * secreto: los Stripe Price IDs y las claves viven solo en variables de entorno del
 * servidor (ver src/billing/config.ts y docs/BILLING.md). El frontend solo envía el
 * identificador del plan; el importe que se cobra lo fija Stripe con su Price.
 *
 * Multilocal y comparativa entre locales ya existen (incluidos solo en
 * Grupo). OCR sigue sin existir: figura con `available: false` y la UI lo
 * marca «Próximamente». Grupo sigue no comprable por defecto (lista de
 * espera): activarlo es decisión de Mario con BILLING_GRUPO_PURCHASABLE=1.
 *
 * Añadir un plan futuro = añadir una entrada aquí + sus Price IDs por entorno.
 * Ningún otro sitio debe hardcodear precios ni límites.
 */

export const PLAN_IDS = ['esencial', 'profesional', 'grupo'] as const;
export type PlanId = (typeof PLAN_IDS)[number];

export const isPlanId = (v: unknown): v is PlanId =>
  typeof v === 'string' && (PLAN_IDS as readonly string[]).includes(v);

/** Periodicidades soportadas. El anual se configura por entorno (precio y Price ID). */
export const BILLING_INTERVALS = ['month', 'year'] as const;
export type BillingInterval = (typeof BILLING_INTERVALS)[number];

export const isBillingInterval = (v: unknown): v is BillingInterval =>
  typeof v === 'string' && (BILLING_INTERVALS as readonly string[]).includes(v);

/**
 * Capacidades por plan. `available` dice si la funcionalidad existe hoy en el
 * producto; un entitlement puede estar incluido en el plan pero aún no disponible.
 */
export const ENTITLEMENT_KEYS = [
  'kitchen', // escandallos y Food Cost (Brandium Kitchen)
  'purchasing', // ingredientes, proveedores y compras
  'inventory', // inventario básico con alertas de stock
  'finance', // Finanzas: ingresos y gastos
  'reports', // 5 informes completos CSV/PDF
  'ai', // Brandium AI (basada en reglas)
  'notifications', // notificaciones persistentes (S5)
  'deposits', // fianzas: depósitos inmovilizados con avisos de vencimiento (Profesional y Grupo)
  'salesCsvImport', // Brandium Sales: ventas e importación CSV/Excel
  'smartImport', // Importación Inteligente: Excel/CSV por tipo y asistente inicial
  'multiLocation', // varios locales por empresa (solo Grupo)
  'locationComparison', // comparativa entre locales (solo Grupo)
  'ocr', // OCR de albaranes/facturas (aún no existe)
  'scheduledReports', // informes programados CSV/PDF con historial (Profesional y Grupo)
  'supplierDirectory', // directorio de proveedores Descubrir (incluido en los tres planes)
  'prioritySupport', // soporte prioritario
] as const;
export type EntitlementKey = (typeof ENTITLEMENT_KEYS)[number];

export interface PlanEntitlement {
  included: boolean;
  /** false = incluido en el plan pero la funcionalidad aún no existe («Próximamente»). */
  available: boolean;
  label: string;
}

const ent = (label: string, included: boolean, available = true): PlanEntitlement => ({ label, included, available });

export interface PlanDefinition {
  id: PlanId;
  name: string;
  tagline: string;
  /** Precio mensual en céntimos de euro, SIN IVA. El cobro real lo fija el Price de Stripe. */
  monthlyPriceCents: number;
  currency: 'eur';
  /** Plan a empujar comercialmente. */
  highlighted: boolean;
  /** false = no comprable todavía (lista de espera), salvo activación por entorno. */
  purchasable: boolean;
  limits: {
    /** Locales activos incluidos por empresa (multilocal). */
    maxLocations: number;
    /** Usuarios (miembros) incluidos; null = ilimitados. */
    maxUsers: number | null;
  };
  support: string;
  entitlements: Record<EntitlementKey, PlanEntitlement>;
}

export const PLANS: Record<PlanId, PlanDefinition> = {
  esencial: {
    id: 'esencial',
    name: 'Esencial',
    tagline: 'Para controlar el coste de cada plato en un local.',
    monthlyPriceCents: 4900,
    currency: 'eur',
    highlighted: false,
    purchasable: true,
    limits: { maxLocations: 1, maxUsers: 2 },
    support: 'Soporte por correo',
    entitlements: {
      kitchen: ent('Escandallos y Food Cost (Brandium Kitchen)', true),
      purchasing: ent('Ingredientes, proveedores y compras', true),
      inventory: ent('Inventario básico con alertas de stock', true),
      finance: ent('Finanzas: ingresos y gastos', true),
      reports: ent('5 informes completos en CSV y PDF', false),
      ai: ent('Brandium AI: detecciones, preguntas y simulador', false),
      notifications: ent('Notificaciones', false, false),
      deposits: ent('Fianzas', false, true),
      salesCsvImport: ent('Brandium Sales: ventas e importación CSV/Excel', false, true),
      smartImport: ent('Importación Inteligente desde Excel/CSV', true, true),
      multiLocation: ent('Varios locales', false, true),
      locationComparison: ent('Comparativa entre locales', false, true),
      ocr: ent('OCR de albaranes y facturas', false, false),
      scheduledReports: ent('Informes programados', false, true),
      supplierDirectory: ent('Directorio de proveedores (Descubrir)', true, true),
      prioritySupport: ent('Soporte prioritario', false),
    },
  },
  profesional: {
    id: 'profesional',
    name: 'Profesional',
    tagline: 'Todo Esencial, con informes y Brandium AI para decidir con datos.',
    monthlyPriceCents: 7900,
    currency: 'eur',
    highlighted: true,
    purchasable: true,
    limits: { maxLocations: 1, maxUsers: 5 },
    support: 'Soporte por correo',
    entitlements: {
      kitchen: ent('Escandallos y Food Cost (Brandium Kitchen)', true),
      purchasing: ent('Ingredientes, proveedores y compras', true),
      inventory: ent('Inventario básico con alertas de stock', true),
      finance: ent('Finanzas: ingresos y gastos', true),
      reports: ent('5 informes completos en CSV y PDF', true),
      ai: ent('Brandium AI: detecciones, preguntas y simulador', true),
      notifications: ent('Notificaciones', true, true),
      deposits: ent('Fianzas', true, true),
      salesCsvImport: ent('Brandium Sales: ventas e importación CSV/Excel', true, true),
      smartImport: ent('Importación Inteligente desde Excel/CSV', true, true),
      multiLocation: ent('Varios locales', false, true),
      locationComparison: ent('Comparativa entre locales', false, true),
      ocr: ent('OCR de albaranes y facturas', false, false),
      scheduledReports: ent('Informes programados', true, true),
      supplierDirectory: ent('Directorio de proveedores (Descubrir)', true, true),
      prioritySupport: ent('Soporte prioritario', false),
    },
  },
  grupo: {
    id: 'grupo',
    name: 'Grupo',
    tagline: 'Todo Profesional para grupos de hasta 3 locales.',
    monthlyPriceCents: 9900,
    currency: 'eur',
    highlighted: false,
    // Multilocal ya existe, pero Grupo no se vende por defecto: activarlo
    // (BILLING_GRUPO_PURCHASABLE=1) es decisión de Mario.
    purchasable: false,
    limits: { maxLocations: 3, maxUsers: null },
    support: 'Soporte prioritario',
    entitlements: {
      kitchen: ent('Escandallos y Food Cost (Brandium Kitchen)', true),
      purchasing: ent('Ingredientes, proveedores y compras', true),
      inventory: ent('Inventario básico con alertas de stock', true),
      finance: ent('Finanzas: ingresos y gastos', true),
      reports: ent('5 informes completos en CSV y PDF', true),
      ai: ent('Brandium AI: detecciones, preguntas y simulador', true),
      notifications: ent('Notificaciones', true, true),
      deposits: ent('Fianzas', true, true),
      salesCsvImport: ent('Brandium Sales: ventas e importación CSV/Excel', true, true),
      smartImport: ent('Importación Inteligente desde Excel/CSV', true, true),
      multiLocation: ent('Hasta 3 locales', true, true),
      locationComparison: ent('Comparativa entre locales', true, true),
      ocr: ent('OCR de albaranes y facturas', true, false),
      scheduledReports: ent('Informes programados', true, true),
      supplierDirectory: ent('Directorio de proveedores (Descubrir)', true, true),
      prioritySupport: ent('Soporte prioritario', true),
    },
  },
};

export const planById = (id: PlanId): PlanDefinition => PLANS[id];

/** Estados de suscripción de Stripe que Brandium reconoce (más 'none' = sin suscripción). */
export const SUBSCRIPTION_STATUSES = [
  'trialing', 'active', 'past_due', 'unpaid', 'canceled',
  'incomplete', 'incomplete_expired', 'paused',
] as const;
export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number];

export const isSubscriptionStatus = (v: unknown): v is SubscriptionStatus =>
  typeof v === 'string' && (SUBSCRIPTION_STATUSES as readonly string[]).includes(v);

export const SUBSCRIPTION_STATUS_LABELS: Record<SubscriptionStatus | 'none', string> = {
  none: 'Sin suscripción',
  trialing: 'Prueba gratuita',
  active: 'Activa',
  past_due: 'Pago pendiente',
  unpaid: 'Impagada',
  canceled: 'Cancelada',
  incomplete: 'Pago sin completar',
  incomplete_expired: 'Pago caducado',
  paused: 'Pausada',
};

/** Formato de precio para la UI: 4900 -> «49 €». Sin decimales si es entero. */
export function formatPriceCents(cents: number, currency = 'eur'): string {
  const euros = cents / 100;
  const text = Number.isInteger(euros)
    ? String(euros)
    : euros.toFixed(2).replace('.', ',').replace(/0$/, '');
  return currency === 'eur' ? `${text} €` : `${text} ${currency.toUpperCase()}`;
}
