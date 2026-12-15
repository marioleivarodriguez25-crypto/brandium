/**
 * Privacidad y cumplimiento legal (S6): tipos compartidos entre servidor y navegador.
 *
 * Los documentos legales son BORRADORES pendientes de revisión y aprobación jurídica:
 * implementar estas funciones NO significa que Brandium cumpla legalmente el RGPD.
 * La versión documental se incrementa cuando cambie el texto; cada aceptación registra
 * usuario, empresa, documento, versión, fecha, método y evidencia técnica disponible.
 */

export const LEGAL_DOCUMENT_VERSION = '2026-12-15-borrador-1';

export const LEGAL_DOCUMENTS = [
  {
    id: 'privacy_policy',
    title: 'Política de privacidad',
    version: LEGAL_DOCUMENT_VERSION,
    status: 'draft_pending_legal_review',
    summary: 'Qué datos recoge Brandium como responsable, para qué, con qué base jurídica y cómo ejercer tus derechos.',
    acceptanceKind: 'acknowledgement',
  },
  {
    id: 'terms',
    title: 'Términos y condiciones',
    version: LEGAL_DOCUMENT_VERSION,
    status: 'draft_pending_legal_review',
    summary: 'Condiciones de uso del SaaS, planes 49/79/99 €/mes sin IVA, suscripciones recurrentes, cancelación y exportación.',
    acceptanceKind: 'contractual',
  },
  {
    id: 'dpa',
    title: 'Contrato de encargado del tratamiento (art. 28 RGPD)',
    version: LEGAL_DOCUMENT_VERSION,
    status: 'draft_pending_legal_review',
    summary: 'Tratamiento de datos de tu empresa por cuenta tuya: instrucciones, confidencialidad, subencargados, brechas y devolución.',
    acceptanceKind: 'contractual',
  },
  {
    id: 'cookie_policy',
    title: 'Política de cookies',
    version: LEGAL_DOCUMENT_VERSION,
    status: 'draft_pending_legal_review',
    summary: 'Solo cookies técnicas necesarias (sesión y CSRF). Sin analítica ni publicidad.',
    acceptanceKind: 'acknowledgement',
  },
] as const;

export type LegalDocumentId = (typeof LEGAL_DOCUMENTS)[number]['id'];
export type AcceptanceKind = 'contractual' | 'consent' | 'acknowledgement';

export const isLegalDocumentId = (v: unknown): v is LegalDocumentId =>
  typeof v === 'string' && LEGAL_DOCUMENTS.some((d) => d.id === v);

export const legalDocument = (id: LegalDocumentId) => LEGAL_DOCUMENTS.find((d) => d.id === id)!;

/** Derechos RGPD gestionables desde el centro de privacidad. */
export const PRIVACY_REQUEST_TYPES = [
  'access', 'rectification', 'erasure', 'restriction', 'portability', 'objection', 'withdraw_consent',
] as const;
export type PrivacyRequestType = (typeof PRIVACY_REQUEST_TYPES)[number];

export const PRIVACY_REQUEST_LABELS: Record<PrivacyRequestType, string> = {
  access: 'Acceso',
  rectification: 'Rectificación',
  erasure: 'Supresión',
  restriction: 'Limitación del tratamiento',
  portability: 'Portabilidad',
  objection: 'Oposición',
  withdraw_consent: 'Retirada del consentimiento',
};

export const PRIVACY_REQUEST_STATUSES = ['pending', 'in_progress', 'resolved', 'rejected'] as const;
export type PrivacyRequestStatus = (typeof PRIVACY_REQUEST_STATUSES)[number];

export const COOKIE_CATEGORIES = ['technical', 'preferences', 'analytics', 'advertising'] as const;
export type CookieCategory = (typeof COOKIE_CATEGORIES)[number];

/**
 * Auditoría de cookies (S6): Brandium solo usa cookies técnicas necesarias.
 * Sin analítica ni publicidad no procede banner de consentimiento; el panel de
 * preferencias registra la decisión por si en el futuro se añadieran categorías
 * no esenciales, que nunca se activarían antes de un consentimiento válido.
 */
export const COOKIE_INVENTORY = [
  {
    name: 'brandium_session', category: 'technical',
    purpose: 'Mantener la sesión iniciada (HttpOnly, SameSite=Strict; el token en claro solo vive en la cookie).',
    duration: 'Sesión: caducidad por inactividad 12 h, máximo 7 días.',
  },
  {
    name: 'brandium_csrf', category: 'technical',
    purpose: 'Protección CSRF double-submit en mutaciones autenticadas (SameSite=Strict).',
    duration: '12 horas, se reemite con la sesión.',
  },
  {
    name: 'sessionStorage (brandium:notice y avisos de sesión)',
    category: 'technical',
    purpose: 'Avisos transitorios de interfaz en la pestaña. No es una cookie ni sirve para seguimiento.',
    duration: 'Hasta cerrar la pestaña.',
  },
] as const;

export interface CookiePreferences {
  preferences: boolean;
  analytics: boolean;
  advertising: boolean;
}

/** Por defecto, todo lo no esencial rechazado. */
export const DEFAULT_COOKIE_PREFERENCES: CookiePreferences = {
  preferences: false, analytics: false, advertising: false,
};

export const INCIDENT_RISK_LEVELS = ['low', 'medium', 'high', 'critical'] as const;
export type IncidentRiskLevel = (typeof INCIDENT_RISK_LEVELS)[number];
export const INCIDENT_STATUSES = ['detected', 'investigating', 'contained', 'notified', 'resolved'] as const;
export type IncidentStatus = (typeof INCIDENT_STATUSES)[number];

/** Plazo RGPD de notificación a la autoridad de control cuando sea obligatoria: 72 horas. */
export const BREACH_NOTIFICATION_HOURS = 72;
/** Plazo orientativo de respuesta a solicitudes de derechos: un mes (art. 12.3 RGPD). */
export const RIGHTS_RESPONSE_DAYS = 30;
