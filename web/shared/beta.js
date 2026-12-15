/**
 * Beta privada (S8): feedback de clientes piloto, definición de establecimiento
 * activado y objetivos internos de la beta.
 *
 * Todo el feedback vive dentro de la empresa (tenant) que lo crea: un cliente
 * nunca ve el feedback privado de otro. Las métricas son internas y se calculan
 * de datos ya existentes; no se envía información financiera a analítica externa.
 */
export const FEEDBACK_KINDS = ['problem', 'technical_error', 'feature_request', 'usability', 'improvement', 'rating'];
export const FEEDBACK_KIND_LABELS = {
    problem: 'Problema encontrado',
    technical_error: 'Error técnico',
    feature_request: 'Funcionalidad solicitada',
    usability: 'Dificultad de uso',
    improvement: 'Mejora propuesta',
    rating: 'Valoración general',
};
/** Clasificación de incidencias de la beta (S8 §4). */
export const FEEDBACK_SEVERITIES = ['critical', 'high', 'medium', 'low'];
export const FEEDBACK_SEVERITY_LABELS = {
    critical: 'Crítica',
    high: 'Alta',
    medium: 'Media',
    low: 'Baja',
};
export const FEEDBACK_STATUSES = ['open', 'in_progress', 'resolved', 'closed'];
export const FEEDBACK_STATUS_LABELS = {
    open: 'Abierta',
    in_progress: 'En curso',
    resolved: 'Resuelta',
    closed: 'Cerrada',
};
/** Módulos a los que puede referirse un comentario de la beta. */
export const FEEDBACK_MODULES = [
    'dashboard', 'kitchen', 'inventory', 'purchases', 'finance', 'reports', 'ai',
    'onboarding', 'notifications', 'settings', 'billing', 'privacy', 'help', 'other',
];
export const FEEDBACK_MODULE_LABELS = {
    dashboard: 'Dashboard',
    kitchen: 'Brandium Kitchen',
    inventory: 'Inventario',
    purchases: 'Compras y proveedores',
    finance: 'Finanzas',
    reports: 'Informes',
    ai: 'Brandium AI',
    onboarding: 'Configuración inicial',
    notifications: 'Notificaciones',
    settings: 'Configuración',
    billing: 'Facturación',
    privacy: 'Privacidad',
    help: 'Ayuda',
    other: 'Otro',
};
/**
 * Definición medible de «establecimiento activado» en la beta (S8 §5).
 * No basta registrarse: el establecimiento ha configurado su negocio, ha metido
 * datos reales suficientes para ver Food Cost y resultado, y ha vuelto otro día.
 */
export const ACTIVATION_CRITERIA = {
    minIngredients: 5,
    minPricedRecipes: 3,
    minSuppliersOrPurchases: 1,
    minFinanceEntries: 1,
    /** Días distintos con actividad registrada dentro de la ventana. */
    minActiveDays: 2,
    windowDays: 14,
};
export const ACTIVATION_DEFINITION = 'Establecimiento activado: configuración inicial completada, al menos 5 ingredientes, ' +
    'al menos 3 recetas con precio de venta, al menos 1 proveedor o compra, al menos 1 apunte ' +
    'financiero y actividad en al menos 2 días distintos dentro de 14 días.';
/**
 * Objetivos INTERNOS de la beta privada (S8 §5). Son metas de Brandium para
 * decidir si hay demanda, no referencias universales del sector.
 */
export const BETA_INTERNAL_OBJECTIVES = [
    { id: 'pilots', label: 'Establecimientos piloto incorporados', target: '5-10' },
    { id: 'activated', label: 'Pilotos activados en 14 días', target: '≥ 60 % de los incorporados' },
    { id: 'weekly_use', label: 'Pilotos con uso semanal (actividad ≥ 1 día/semana)', target: '≥ 50 % de los activados' },
    { id: 'critical', label: 'Incidencias críticas abiertas > 48 h', target: '0' },
    { id: 'satisfaction', label: 'Satisfacción media declarada (1-5)', target: '≥ 4' },
    { id: 'conversion', label: 'Conversión de beta a suscripción de pago (49 €/mes referencia)', target: '≥ 3 establecimientos' },
];
/** Precio comercial de referencia de la beta; no activa cambios de precio. */
export const BETA_REFERENCE_PRICE_EUR = 49;
