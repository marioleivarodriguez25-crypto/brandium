import type {
  AcceptanceKind, CookiePreferences, IncidentRiskLevel, IncidentStatus, LegalDocumentId,
  PrivacyRequestStatus, PrivacyRequestType,
} from '../shared/privacy.ts';

/**
 * Persistencia de privacidad (S6): aceptaciones documentales versionadas, solicitudes
 * de derechos RGPD con su registro de acciones, decisiones de cookies e incidentes
 * de seguridad. Implementaciones: PostgreSQL (migración 0006, RLS + FORCE), SQLite
 * (v8, aislamiento por tenant_id en consultas) y memoria (demo). Todas las operaciones
 * usan la empresa activa del contexto validado, nunca un tenant elegido por el cliente.
 */

export interface LegalAcceptanceRecord {
  id: string;
  tenantId: string;
  userId: string;
  documentId: LegalDocumentId;
  documentVersion: string;
  /** Aceptación contractual ≠ consentimiento ≠ acuse de lectura: nunca se agrupan. */
  kind: AcceptanceKind;
  method: string;
  /** Evidencia técnica disponible (p. ej. rol, canal). Sin IP ni datos innecesarios. */
  evidence: Record<string, string>;
  acceptedAt: string;
}

export interface PrivacyRequestRecord {
  id: string;
  tenantId: string;
  requesterUserId: string;
  type: PrivacyRequestType;
  status: PrivacyRequestStatus;
  details: string;
  assignedTo: string | null;
  resolution: string | null;
  /** Plazo orientativo de respuesta (un mes, art. 12.3 RGPD). */
  dueAt: string;
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
}

export interface PrivacyRequestEventRecord {
  id: string;
  tenantId: string;
  requestId: string;
  actorUserId: string | null;
  action: string;
  detail: string;
  createdAt: string;
}

export interface CookieConsentRecord {
  id: string;
  tenantId: string;
  userId: string;
  action: 'accept_all' | 'reject_non_essential' | 'configure' | 'withdraw';
  preferences: CookiePreferences;
  policyVersion: string;
  createdAt: string;
}

export interface SecurityIncidentRecord {
  id: string;
  tenantId: string;
  detectedAt: string;
  type: string;
  description: string;
  dataCategories: string;
  affectedUsersCount: number;
  riskLevel: IncidentRiskLevel;
  measures: string;
  status: IncidentStatus;
  /** detectedAt + 72 h: plazo de notificación a la autoridad cuando sea obligatoria. */
  authorityNotificationDueAt: string;
  authorityNotifiedAt: string | null;
  usersNotifiedAt: string | null;
  resolution: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PrivacyStore {
  /** Registra la aceptación si no existe ya esa versión para usuario+empresa. True si se creó. */
  recordLegalAcceptance(a: LegalAcceptanceRecord): Promise<boolean>;
  listLegalAcceptances(): Promise<LegalAcceptanceRecord[]>;

  createPrivacyRequest(r: PrivacyRequestRecord): Promise<void>;
  listPrivacyRequests(): Promise<PrivacyRequestRecord[]>;
  getPrivacyRequest(id: string): Promise<PrivacyRequestRecord | null>;
  updatePrivacyRequest(r: PrivacyRequestRecord): Promise<boolean>;
  addPrivacyRequestEvent(e: PrivacyRequestEventRecord): Promise<void>;
  listPrivacyRequestEvents(requestId: string): Promise<PrivacyRequestEventRecord[]>;

  recordCookieConsent(c: CookieConsentRecord): Promise<void>;
  latestCookieConsent(userId: string): Promise<CookieConsentRecord | null>;
  listCookieConsents(userId: string): Promise<CookieConsentRecord[]>;

  createSecurityIncident(i: SecurityIncidentRecord): Promise<void>;
  listSecurityIncidents(): Promise<SecurityIncidentRecord[]>;
  getSecurityIncident(id: string): Promise<SecurityIncidentRecord | null>;
  updateSecurityIncident(i: SecurityIncidentRecord): Promise<boolean>;
}
