import { randomUUID } from 'node:crypto';
import type { AccountsStore } from '../data/accountsStore.ts';
import type { Repository } from '../data/repository.ts';
import type { BillingStore } from '../billing/store.ts';
import type { PrivacyStore } from '../privacy/store.ts';
import type { LocationsStore } from '../locations/store.ts';
import type { SalesStore } from '../sales/store.ts';
import type { ScheduledReportsStore } from '../reports/store.ts';
import type { DepositsStore } from '../deposits/store.ts';
import type { SupplierDirectoryStore } from '../supplier-directory/store.ts';
import type { SmartImportStore } from '../imports/store.ts';
import { SMART_IMPORT_KINDS } from '../imports/definitions.ts';
import type { BetaStore } from '../beta/store.ts';
import { legalDocumentBody } from '../privacy/legalDocuments.ts';
import {
  BREACH_NOTIFICATION_HOURS, COOKIE_INVENTORY, DEFAULT_COOKIE_PREFERENCES, INCIDENT_RISK_LEVELS,
  INCIDENT_STATUSES, LEGAL_DOCUMENTS, PRIVACY_REQUEST_STATUSES, PRIVACY_REQUEST_TYPES,
  RIGHTS_RESPONSE_DAYS, isLegalDocumentId, legalDocument,
  type CookiePreferences, type LegalDocumentId,
} from '../shared/privacy.ts';
import { hasPermission, type TenantContext } from '../shared/tenancy.ts';
import { isRecord } from '../shared/validation.ts';
import { fail, ok, type ServiceResult } from './result.ts';
import type { SettingsService } from './settingsService.ts';

/**
 * Centro de privacidad (S6): documentos legales versionados con aceptación registrada,
 * solicitudes de derechos RGPD, preferencias de cookies, registro de incidentes,
 * exportación de datos de la empresa y solicitud de eliminación con retención legal.
 *
 * Honestidad legal: los documentos son borradores pendientes de revisión jurídica;
 * este servicio implementa la parte técnica, no declara cumplimiento legal definitivo.
 * La eliminación nunca borra automáticamente lo que debe conservarse por obligación
 * legal (contabilidad/facturación) ni promete borrado inmediato de copias de seguridad.
 */

export interface PrivacyDeps {
  store: AccountsStore;
  privacy: PrivacyStore;
  repo: Repository;
  settings: SettingsService;
  billing?: BillingStore | undefined;
  locations?: LocationsStore | undefined;
  sales?: SalesStore | undefined;
  scheduledReports?: ScheduledReportsStore | undefined;
  deposits?: DepositsStore | undefined;
  supplierDirectory?: SupplierDirectoryStore | undefined;
  smartImport?: SmartImportStore | undefined;
  beta?: BetaStore | undefined;
  /** Verifica la contraseña del usuario para acciones sensibles (eliminación). */
  confirmPassword?: ((userId: string, password: string) => Promise<boolean>) | undefined;
  now?: () => Date;
  newId?: () => string;
}

const str = (v: unknown, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** Inventario resumido para el panel; el completo vive en docs/PRIVACY.md. */
export const DATA_INVENTORY = [
  { category: 'Cuenta', data: 'Nombre, correo, hash Argon2id, verificación, sesiones hasheadas', purpose: 'Acceso y seguridad', retention: 'Mientras dure la cuenta; sesiones caducan (12 h inactividad / 7 días máximo)' },
  { category: 'Empresa y equipo', data: 'Empresa, membresías, roles, invitaciones, ajustes (razón social, NIF, dirección)', purpose: 'Prestar el servicio multi-empresa', retention: 'Mientras dure la relación contractual' },
  { category: 'Datos del negocio', data: 'Locales (con provincia), proveedores/contactos y propuestas para el directorio, ingredientes e histórico de precios, recetas, compras, inventario y stock por local, finanzas, ventas e historial, fianzas', purpose: 'Gestión financiera del restaurante (encargado)', retention: 'Mientras dure la relación; exportación y eliminación a solicitud' },
  { category: 'Informes e importaciones', data: 'Programaciones e historial de informes (metadatos y destinatarios), trabajos de importación con su trazabilidad, catálogo de productos, mapeos de columnas y borradores de factura (sin la imagen, que no se persiste)', purpose: 'Informes periódicos e importación de datos del negocio', retention: 'Mientras dure la relación; exportación y eliminación a solicitud' },
  { category: 'Feedback beta', data: 'Comentarios de la beta privada con autor, módulo, severidad y resolución', purpose: 'Mejorar el producto durante la beta', retention: 'Mientras dure la relación; exportación y eliminación a solicitud' },
  { category: 'Facturación', data: 'Cliente/suscripción/facturas sincronizados de Stripe', purpose: 'Cobro y obligaciones contables/fiscales', retention: 'Plazos legales contables y fiscales aplicables' },
  { category: 'Actividad y seguridad', data: 'Registro de actividad, eventos de autenticación con claves hasheadas, notificaciones', purpose: 'Seguridad, auditoría y avisos', retention: 'Según política de conservación documentada' },
  { category: 'Privacidad', data: 'Aceptaciones documentales, solicitudes de derechos, decisiones de cookies, incidentes', purpose: 'Demostrar cumplimiento y atender derechos', retention: 'Mientras pueda exigirse responsabilidad' },
] as const;

/** Proveedores reales hoy; sin inventar contratos ni proveedores no contratados. */
export const PROVIDER_INVENTORY = [
  { name: 'Stripe', service: 'Pagos y suscripciones (modo test, sin claves reales todavía)', data: 'Datos de facturación y suscripción', location: '[PENDIENTE: documentar ubicación y transferencias]', transfers: '[PENDIENTE: garantías]', contract: 'Sin activar en producción; contrato/DPA de Stripe pendiente de revisión al activar', status: 'pending_review' },
  { name: 'Proveedor de correo', service: 'Verificación y recuperación (interfaz Resend/Postmark preparada)', data: 'Correo y enlaces con token', location: '[PENDIENTE: contratar]', transfers: '[PENDIENTE]', contract: 'No contratado todavía; no se envía correo real', status: 'not_contracted' },
  { name: 'Hosting y PostgreSQL', service: 'Alojamiento de la aplicación y base de datos', data: 'Todos los datos del servicio', location: '[PENDIENTE: contratar, preferiblemente UE]', transfers: '[PENDIENTE]', contract: 'No contratado todavía', status: 'not_contracted' },
  { name: 'GitHub', service: 'Repositorio de código (público, decisión de Mario pendiente)', data: 'Código fuente, sin datos de clientes', location: 'EE. UU. (Microsoft)', transfers: 'Documentar antes del lanzamiento', contract: 'Cuenta personal; revisar antes de producción', status: 'pending_review' },
] as const;

/** Tope por sección con límite de listado (movimientos, auditoría, historial…). */
export const EXPORT_SECTION_LIMIT = 100000;

/** Secciones de datos (arrays) de la exportación completa, en orden de lectura. */
export const EXPORT_DATA_SECTIONS = [
  'users', 'invitations', 'locations', 'ingredients', 'ingredientPriceHistory',
  'recipes', 'suppliers', 'locationStock', 'inventoryMovements', 'purchases',
  'financeEntries', 'sales', 'saleProductMappings', 'saleHistory', 'deposits',
  'supplierDirectorySuggestions',
  'reportSchedules', 'reportRuns', 'importJobs', 'importJobItems',
  'productCatalog', 'importColumnMappings', 'invoiceDrafts', 'betaFeedback',
  'notifications', 'legalAcceptances', 'privacyRequests', 'privacyRequestEvents',
  'cookieConsents', 'securityIncidents', 'auditLog',
] as const;

/** Qué NO entra en la exportación y por qué (también va en el manifest). */
export const EXPORT_EXCLUSIONS = [
  'Hashes de contraseña y contraseñas: nunca se exportan.',
  'Tokens de sesión, invitación, verificación y recuperación (ni sus hashes): son credenciales.',
  'Claves de Stripe (secretas o publicables), secretos de webhook y cualquier credencial: viven en el entorno del servidor, no en los datos de la empresa. Del 2FA solo se exporta si está activado y desde cuándo: ni el secreto TOTP (cifrado en reposo) ni los códigos de recuperación (ni sus hashes) salen nunca.',
  'Hash del correo de la prueba gratuita (antiabuso) y eventos antiabuso de autenticación (claves hasheadas de correo/IP).',
  'Snapshot completo de cada informe programado generado: se exportan sus metadatos (informe, formato, local, destinatarios, fechas, estado); el contenido es un derivado de los datos ya exportados y puede regenerarse.',
  'Imagen de las facturas importadas: no se persiste en Brandium; se exportan los metadatos y la extracción del borrador.',
  'Configuración interna de la empresa (tenants.config): clave/valor interno sin uso de negocio hoy; los ajustes del negocio sí se exportan en settings.',
  'Datos de otras empresas y cuentas de usuarios que no son miembros de esta empresa.',
  'Fichas del directorio global de proveedores: son datos publicados con permiso del proveedor, no datos de esta empresa; sí se exportan las propuestas que hizo esta empresa y el origen (directoryEntryId) de sus proveedores copiados.',
  'Copias de seguridad e infraestructura: no forman parte de la exportación de la empresa.',
] as const;

/**
 * Claves que nunca salen en una exportación, aunque aparezcan anidadas en
 * registros de módulos futuros. `fileSha256` (huella del fichero importado)
 * no es una credencial y se conserva como metadato de trazabilidad.
 */
const SECRET_KEY = /^(password|passwordhash|token|tokenhash|accesstoken|refreshtoken|sessiontoken|csrftoken|secret|secretciphertext|clientsecret|webhooksecret|stripesecretkey|apikey|totpsecret|twofactorsecret|recoverycode|recoverycodes|privatekey|credentials?|authorization|cookie|emailhash)$/i;
const HASH_KEY = /hash$/i;
const SECRET_VALUE = /\b(?:sk|rk|whsec)_(?:live|test)_[A-Za-z0-9_]+|\$argon2(?:id|i|d)\$[^\s"']+/g;

/**
 * Defensa en profundidad sobre la exportación ya construida: elimina claves
 * de secreto/hash y redacta valores con forma de clave secreta de Stripe o
 * hash Argon2 aunque alguien los hubiera pegado en un campo libre (notas…).
 */
export function scrubExportSecrets(value: unknown): unknown {
  if (typeof value === 'string') return value.replace(SECRET_VALUE, '[redactado]');
  if (Array.isArray(value)) return value.map(scrubExportSecrets);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY.test(key)) continue;
      if (HASH_KEY.test(key) && key !== 'fileSha256') continue;
      out[key] = scrubExportSecrets(v);
    }
    return out;
  }
  return value;
}

export class PrivacyService {
  private readonly d: PrivacyDeps;
  private readonly now: () => Date;
  private readonly newId: () => string;

  constructor(deps: PrivacyDeps) {
    this.d = deps;
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? randomUUID;
  }

  async overview(ctx: TenantContext) {
    const canManage = hasPermission(ctx.role, 'privacy:manage');
    const [acceptances, requests, cookie, incidents] = await Promise.all([
      this.d.privacy.listLegalAcceptances(),
      this.d.privacy.listPrivacyRequests(),
      ctx.userId ? this.d.privacy.latestCookieConsent(ctx.userId) : Promise.resolve(null),
      canManage ? this.d.privacy.listSecurityIncidents() : Promise.resolve([]),
    ]);
    const mine = acceptances.filter((a) => a.userId === ctx.userId);
    return {
      documents: LEGAL_DOCUMENTS.map((doc) => {
        const accepted = mine.find((a) => a.documentId === doc.id && a.documentVersion === doc.version);
        return { ...doc, acceptedAt: accepted?.acceptedAt ?? null };
      }),
      cookieNotice: {
        essentialOnly: true,
        bannerRequired: false,
        explanation: 'Solo hay cookies técnicas necesarias (sesión y CSRF); sin analítica ni publicidad no procede banner. Tus preferencias quedan registradas y nada no esencial se activa sin tu consentimiento.',
        cookies: COOKIE_INVENTORY,
      },
      cookiePreferences: cookie
        ? { ...cookie.preferences, action: cookie.action, updatedAt: cookie.createdAt }
        : { ...DEFAULT_COOKIE_PREFERENCES, action: null, updatedAt: null },
      // Cada miembro ve sus solicitudes; owner/admin ven todas las de la empresa.
      requests: canManage ? requests : requests.filter((r) => r.requesterUserId === ctx.userId),
      incidents,
      providers: PROVIDER_INVENTORY,
      inventory: DATA_INVENTORY,
      canManage,
      canExport: hasPermission(ctx.role, 'privacy:export'),
      legalNotice: 'Documentos en borrador, pendientes de revisión y aprobación jurídica. Esto no constituye cumplimiento legal definitivo.',
    };
  }

  document(id: unknown): ServiceResult<ReturnType<typeof legalDocumentBody>> {
    if (!isLegalDocumentId(id)) return fail(404, 'Documento no encontrado', { code: 'document_not_found' });
    return ok(legalDocumentBody(id));
  }

  async accept(ctx: TenantContext, input: unknown): Promise<ServiceResult<{ accepted: boolean; alreadyAccepted: boolean }>> {
    if (!ctx.userId) return fail(401, 'Inicia sesión para continuar');
    if (!isRecord(input) || !isLegalDocumentId(input.documentId)) return fail(400, 'Documento no válido');
    const doc = legalDocument(input.documentId);
    // Solo se acepta la versión vigente y con su tipo propio: nada de agrupar
    // aceptación contractual, consentimiento y acuse en una sola casilla.
    if (input.version !== doc.version) {
      return fail(409, 'La versión del documento ha cambiado; revísala de nuevo', { code: 'document_version_changed' });
    }
    if (input.kind !== doc.acceptanceKind) return fail(400, 'Tipo de aceptación no válido para este documento');
    const created = await this.d.privacy.recordLegalAcceptance({
      id: this.newId(), tenantId: ctx.tenantId, userId: ctx.userId,
      documentId: doc.id, documentVersion: doc.version, kind: doc.acceptanceKind,
      method: 'web_checkbox', evidence: { role: ctx.role, channel: 'settings_privacy' },
      acceptedAt: this.now().toISOString(),
    });
    return ok({ accepted: true, alreadyAccepted: !created });
  }

  async saveCookiePreferences(ctx: TenantContext, input: unknown): Promise<ServiceResult<{ preferences: CookiePreferences; action: string }>> {
    if (!ctx.userId) return fail(401, 'Inicia sesión para continuar');
    if (!isRecord(input)) return fail(400, 'Datos no válidos');
    const action = input.action;
    if (action !== 'accept_all' && action !== 'reject_non_essential' && action !== 'configure' && action !== 'withdraw') {
      return fail(400, 'Acción no válida');
    }
    const raw = isRecord(input.preferences) ? input.preferences : {};
    const preferences: CookiePreferences = action === 'accept_all'
      ? { preferences: true, analytics: true, advertising: true }
      : action === 'configure'
        ? { preferences: raw.preferences === true, analytics: raw.analytics === true, advertising: raw.advertising === true }
        : { ...DEFAULT_COOKIE_PREFERENCES };
    // Hoy no existe ninguna tecnología no esencial que activar: la decisión se
    // registra y, si algún día se añade analítica/publicidad, exigirá este consentimiento.
    await this.d.privacy.recordCookieConsent({
      id: this.newId(), tenantId: ctx.tenantId, userId: ctx.userId, action, preferences,
      policyVersion: legalDocument('cookie_policy').version, createdAt: this.now().toISOString(),
    });
    return ok({ preferences, action });
  }

  async createRequest(ctx: TenantContext, input: unknown): Promise<ServiceResult<unknown>> {
    if (!ctx.userId) return fail(401, 'Inicia sesión para continuar');
    if (!isRecord(input) || !(PRIVACY_REQUEST_TYPES as readonly string[]).includes(String(input.type))) {
      return fail(400, 'Tipo de solicitud no válido');
    }
    const now = this.now();
    const request = {
      id: this.newId(), tenantId: ctx.tenantId, requesterUserId: ctx.userId,
      type: input.type as typeof PRIVACY_REQUEST_TYPES[number], status: 'pending' as const,
      details: str(input.details, 2000), assignedTo: null, resolution: null,
      dueAt: new Date(now.getTime() + RIGHTS_RESPONSE_DAYS * 24 * 3600 * 1000).toISOString(),
      createdAt: now.toISOString(), updatedAt: now.toISOString(), resolvedAt: null,
    };
    await this.d.privacy.createPrivacyRequest(request);
    await this.d.privacy.addPrivacyRequestEvent({
      id: this.newId(), tenantId: ctx.tenantId, requestId: request.id, actorUserId: ctx.userId,
      action: 'created', detail: `Solicitud de ${request.type} registrada`, createdAt: now.toISOString(),
    });
    return ok(request);
  }

  async updateRequest(ctx: TenantContext, id: string, input: unknown): Promise<ServiceResult<unknown>> {
    if (!hasPermission(ctx.role, 'privacy:manage')) return fail(403, 'Tu rol no permite gestionar solicitudes', { code: 'forbidden' });
    if (!isRecord(input)) return fail(400, 'Datos no válidos');
    const current = await this.d.privacy.getPrivacyRequest(id);
    if (!current) return fail(404, 'Solicitud no encontrada');
    const status = input.status === undefined ? current.status : input.status;
    if (!(PRIVACY_REQUEST_STATUSES as readonly string[]).includes(String(status))) return fail(400, 'Estado no válido');
    const now = this.now().toISOString();
    const updated = {
      ...current,
      status: status as typeof PRIVACY_REQUEST_STATUSES[number],
      assignedTo: input.assignedTo === undefined ? current.assignedTo : (str(input.assignedTo, 200) || null),
      resolution: input.resolution === undefined ? current.resolution : (str(input.resolution, 2000) || null),
      updatedAt: now,
      resolvedAt: status === 'resolved' || status === 'rejected' ? (current.resolvedAt ?? now) : null,
    };
    if ((status === 'resolved' || status === 'rejected') && !updated.resolution) {
      return fail(400, 'Indica la resolución para cerrar la solicitud');
    }
    // Supresión: nunca se borra automáticamente lo que debe conservarse por
    // obligación legal; la resolución debe dejar constancia de la retención.
    if (current.type === 'erasure' && status === 'resolved'
      && !/conserv|retenci|legal|contab|fiscal/i.test(updated.resolution ?? '')) {
      return fail(400, 'La resolución de supresión debe indicar qué se conserva por obligación legal (o que no aplica)');
    }
    await this.d.privacy.updatePrivacyRequest(updated);
    await this.d.privacy.addPrivacyRequestEvent({
      id: this.newId(), tenantId: ctx.tenantId, requestId: id, actorUserId: ctx.userId,
      action: `status:${updated.status}`, detail: str(input.note, 2000) || updated.resolution || '',
      createdAt: now,
    });
    return ok(updated);
  }

  async requestEvents(ctx: TenantContext, id: string): Promise<ServiceResult<unknown>> {
    const request = await this.d.privacy.getPrivacyRequest(id);
    if (!request) return fail(404, 'Solicitud no encontrada');
    if (!hasPermission(ctx.role, 'privacy:manage') && request.requesterUserId !== ctx.userId) {
      return fail(404, 'Solicitud no encontrada');
    }
    return ok({ request, events: await this.d.privacy.listPrivacyRequestEvents(id) });
  }

  // ───── Incidentes / brechas ─────

  async createIncident(ctx: TenantContext, input: unknown): Promise<ServiceResult<unknown>> {
    if (!hasPermission(ctx.role, 'privacy:manage')) return fail(403, 'Tu rol no permite registrar incidentes', { code: 'forbidden' });
    if (!isRecord(input) || !str(input.type, 120)) return fail(400, 'Indica el tipo de incidente');
    const detectedAt = typeof input.detectedAt === 'string' && !Number.isNaN(Date.parse(input.detectedAt))
      ? new Date(input.detectedAt) : this.now();
    const risk = (INCIDENT_RISK_LEVELS as readonly string[]).includes(String(input.riskLevel))
      ? input.riskLevel as typeof INCIDENT_RISK_LEVELS[number] : 'medium';
    const now = this.now().toISOString();
    const incident = {
      id: this.newId(), tenantId: ctx.tenantId, detectedAt: detectedAt.toISOString(),
      type: str(input.type, 120), description: str(input.description, 4000),
      dataCategories: str(input.dataCategories, 1000),
      affectedUsersCount: Number.isInteger(input.affectedUsersCount) && Number(input.affectedUsersCount) >= 0
        ? Number(input.affectedUsersCount) : 0,
      riskLevel: risk, measures: str(input.measures, 4000), status: 'detected' as const,
      authorityNotificationDueAt: new Date(detectedAt.getTime() + BREACH_NOTIFICATION_HOURS * 3600 * 1000).toISOString(),
      authorityNotifiedAt: null, usersNotifiedAt: null, resolution: null,
      createdBy: ctx.userId, createdAt: now, updatedAt: now,
    };
    await this.d.privacy.createSecurityIncident(incident);
    return ok(incident);
  }

  async updateIncident(ctx: TenantContext, id: string, input: unknown): Promise<ServiceResult<unknown>> {
    if (!hasPermission(ctx.role, 'privacy:manage')) return fail(403, 'Tu rol no permite gestionar incidentes', { code: 'forbidden' });
    if (!isRecord(input)) return fail(400, 'Datos no válidos');
    const current = await this.d.privacy.getSecurityIncident(id);
    if (!current) return fail(404, 'Incidente no encontrado');
    const status = input.status === undefined ? current.status : input.status;
    if (!(INCIDENT_STATUSES as readonly string[]).includes(String(status))) return fail(400, 'Estado no válido');
    const now = this.now().toISOString();
    const updated = {
      ...current,
      status: status as typeof INCIDENT_STATUSES[number],
      measures: input.measures === undefined ? current.measures : str(input.measures, 4000),
      resolution: input.resolution === undefined ? current.resolution : (str(input.resolution, 4000) || null),
      authorityNotifiedAt: input.authorityNotified === true ? (current.authorityNotifiedAt ?? now) : current.authorityNotifiedAt,
      usersNotifiedAt: input.usersNotified === true ? (current.usersNotifiedAt ?? now) : current.usersNotifiedAt,
      updatedAt: now,
    };
    await this.d.privacy.updateSecurityIncident(updated);
    return ok(updated);
  }

  // ───── Exportación ─────

  /**
   * Exportación completa de la empresa activa (solo owner/admin, permiso
   * `privacy:export`). Incluye todos los módulos con datos de la empresa:
   * cuenta/equipo/invitaciones, ajustes, locales, Kitchen (ingredientes,
   * histórico de precios, recetas), proveedores, stock por local y
   * movimientos, compras, finanzas, ventas (con borrados suaves,
   * correspondencias e historial), fianzas, informes programados
   * (programaciones e historial con metadatos, sin el snapshot del informe),
   * Importación Inteligente (trabajos, trazabilidad, catálogo, mapeos y
   * borradores de factura), feedback beta, notificaciones, privacidad
   * (aceptaciones, solicitudes y eventos, cookies, incidentes), facturación
   * sincronizada y auditoría.
   *
   * Nunca incluye secretos: sin hashes de contraseña, tokens de
   * sesión/invitación/verificación/recuperación (ni sus hashes), claves de
   * Stripe, secretos 2FA ni credenciales. Además de no leerlos, el resultado
   * pasa por `scrubExportSecrets` como defensa en profundidad. Todo se lee
   * con el contexto de la empresa activa (RLS en PostgreSQL): nunca datos de
   * otra empresa. Ver docs/PRIVACY.md §9 para el detalle y los límites.
   */
  async exportData(ctx: TenantContext): Promise<ServiceResult<Record<string, unknown>>> {
    if (!hasPermission(ctx.role, 'privacy:export')) {
      return fail(403, 'Solo propietario/administrador puede exportar los datos de la empresa', { code: 'forbidden' });
    }
    const LIMIT = EXPORT_SECTION_LIMIT;
    const unavailable: string[] = [];
    const optional = async <T>(name: string, present: boolean, load: () => Promise<T>, empty: T): Promise<T> => {
      if (!present) { unavailable.push(name); return empty; }
      return load();
    };
    const [tenant, members, settings, ingredients, priceHistory, recipes, suppliers,
      locationStock, movements, purchases, finance, audit, invitations, notifications,
      legalAcceptances, privacyRequests, securityIncidents] = await Promise.all([
      this.d.store.getTenant(ctx.tenantId),
      this.d.store.listMembers(ctx.tenantId),
      this.d.settings.get(),
      this.d.repo.listIngredients(),
      this.d.repo.listAllPriceHistory(),
      this.d.repo.listRecipes(),
      this.d.repo.listSuppliers(),
      this.d.repo.listLocationStock(),
      this.d.repo.listMovements({ limit: LIMIT }),
      this.d.repo.listPurchases(),
      this.d.repo.listFinanceEntries(),
      this.d.store.listAudit({ limit: LIMIT }),
      this.d.store.listInvitations(ctx.tenantId),
      this.d.store.listNotifications(LIMIT),
      this.d.privacy.listLegalAcceptances(),
      this.d.privacy.listPrivacyRequests(),
      this.d.privacy.listSecurityIncidents(),
    ]);
    // Datos de cuenta de cada miembro (sin passwordHash: se construye campo a campo).
    const users = await Promise.all(members.map(async (m) => {
      const u = await this.d.store.getUser(m.userId);
      // Del 2FA solo el estado (activado y desde cuándo): el secreto cifrado y
      // los códigos de recuperación hasheados no se leen para exportar.
      const twoFactor = await this.d.store.getTwoFactor(m.userId);
      return {
        userId: m.userId, name: m.name, email: m.email, role: m.role, active: m.active,
        memberSince: m.createdAt,
        accountCreatedAt: u?.createdAt ?? null, accountUpdatedAt: u?.updatedAt ?? null,
        emailVerifiedAt: u?.emailVerifiedAt ?? null, lastLoginAt: u?.lastLoginAt ?? null,
        twoFactorEnabled: twoFactor?.status === 'enabled',
        twoFactorConfirmedAt: twoFactor?.status === 'enabled' ? twoFactor.confirmedAt : null,
      };
    }));
    const [privacyRequestEvents, cookieConsents] = await Promise.all([
      Promise.all(privacyRequests.map((r) => this.d.privacy.listPrivacyRequestEvents(r.id)))
        .then((lists) => lists.flat()),
      Promise.all(members.map((m) => this.d.privacy.listCookieConsents(m.userId)))
        .then((lists) => lists.flat()),
    ]);
    const locations = await optional('locations', !!this.d.locations,
      () => this.d.locations!.listLocations(), []);
    const sales = await optional('sales', !!this.d.sales, async () => ({
      sales: await this.d.sales!.listSales({ includeDeleted: true }),
      saleProductMappings: await this.d.sales!.listMappings(),
      saleHistory: await this.d.sales!.listHistory(),
    }), { sales: [], saleProductMappings: [], saleHistory: [] });
    const scheduled = await optional('scheduledReports', !!this.d.scheduledReports, async () => ({
      reportSchedules: await this.d.scheduledReports!.listSchedules(),
      // Historial con metadatos: el snapshot completo del informe no se
      // incluye (es un derivado de los datos exportados; ver docs/PRIVACY.md).
      reportRuns: (await this.d.scheduledReports!.listRuns(LIMIT))
        .map(({ report: _report, ...run }) => run),
    }), { reportSchedules: [], reportRuns: [] });
    // Fianzas con su vínculo a proveedor (supplierId; el proveedor va en su
    // sección). Se normaliza a null para que JSON y CSV lo lleven siempre,
    // también en fianzas antiguas de solo texto libre.
    const deposits = await optional('deposits', !!this.d.deposits,
      async () => (await this.d.deposits!.listDeposits())
        .map((d) => ({ ...d, supplierId: d.supplierId ?? null })), []);
    const supplierDirectorySuggestions = await optional('supplierDirectory', !!this.d.supplierDirectory,
      () => this.d.supplierDirectory!.listDirectorySuggestions(), []);
    const imports = await optional('smartImport', !!this.d.smartImport, async () => {
      const importJobs = await this.d.smartImport!.listImportJobs(LIMIT);
      const [importJobItems, productCatalog, invoiceDrafts, mappings] = await Promise.all([
        Promise.all(importJobs.map((j) => this.d.smartImport!.listImportJobItems(j.id)))
          .then((lists) => lists.flat()),
        this.d.smartImport!.listProducts(),
        this.d.smartImport!.listInvoiceDrafts(LIMIT),
        Promise.all(SMART_IMPORT_KINDS.map((k) => this.d.smartImport!.listColumnMappings(k)))
          .then((lists) => lists.flat()),
      ]);
      return { importJobs, importJobItems, productCatalog, invoiceDrafts, importColumnMappings: mappings };
    }, { importJobs: [], importJobItems: [], productCatalog: [], invoiceDrafts: [], importColumnMappings: [] });
    const betaFeedback = await optional('beta', !!this.d.beta,
      () => this.d.beta!.listFeedback(), []);
    const billing = await optional('billing', !!this.d.billing, async () => {
      const trial = await this.d.billing!.getTrial();
      return {
        customer: await this.d.billing!.getBillingCustomer(),
        subscription: await this.d.billing!.getCurrentSubscription(),
        payments: await this.d.billing!.listPaymentRecords(LIMIT),
        // Prueba gratuita sin el hash del correo (antiabuso, no es dato exportable).
        trial: trial ? {
          planId: trial.planId, startedAt: trial.startedAt, endsAt: trial.endsAt,
          convertedAt: trial.convertedAt, createdAt: trial.createdAt, updatedAt: trial.updatedAt,
        } : null,
        // Los eventos de webhook son globales: solo los de esta empresa.
        events: (await this.d.billing!.listBillingEvents(LIMIT))
          .filter((e) => e.tenantId === ctx.tenantId),
      };
    }, null);

    const data: Record<string, unknown> = {
      exportedAt: this.now().toISOString(),
      exportVersion: 2,
      tenant: tenant ? {
        id: tenant.id, name: tenant.name, legalName: tenant.legalName,
        status: tenant.status, createdAt: tenant.createdAt, updatedAt: tenant.updatedAt,
      } : null,
      settings,
      users,
      // Invitaciones sin tokenHash (campo a campo).
      invitations: invitations.map((i) => ({
        id: i.id, email: i.email, role: i.role, status: i.status, invitedBy: i.invitedBy,
        expiresAt: i.expiresAt, acceptedAt: i.acceptedAt, createdAt: i.createdAt, updatedAt: i.updatedAt,
      })),
      locations, ingredients, ingredientPriceHistory: priceHistory, recipes, suppliers,
      locationStock, inventoryMovements: movements, purchases, financeEntries: finance,
      sales: sales.sales, saleProductMappings: sales.saleProductMappings, saleHistory: sales.saleHistory,
      deposits, supplierDirectorySuggestions,
      reportSchedules: scheduled.reportSchedules, reportRuns: scheduled.reportRuns,
      importJobs: imports.importJobs, importJobItems: imports.importJobItems,
      productCatalog: imports.productCatalog, importColumnMappings: imports.importColumnMappings,
      invoiceDrafts: imports.invoiceDrafts,
      betaFeedback, notifications,
      legalAcceptances, privacyRequests, privacyRequestEvents, cookieConsents, securityIncidents,
      billing, auditLog: audit,
      note: 'Exportación completa de la empresa activa. No incluye contraseñas, hashes, tokens de sesión/invitación/recuperación, claves secretas ni credenciales. Ver manifest para secciones, exclusiones y límites.',
    };
    const scrubbed = scrubExportSecrets(data) as Record<string, unknown>;
    scrubbed.manifest = {
      sections: Object.fromEntries(EXPORT_DATA_SECTIONS.map((key) => [
        key, Array.isArray(scrubbed[key]) ? (scrubbed[key] as unknown[]).length : null,
      ])),
      unavailableModules: unavailable,
      sectionLimit: LIMIT,
      excluded: EXPORT_EXCLUSIONS,
    };
    return ok(scrubbed);
  }

  // ───── Eliminación ─────

  /**
   * Solicitud de eliminación de cuenta/empresa: confirmación por nombre exacto y
   * contraseña, registro como solicitud de supresión y suspensión del acceso.
   * No borra datos al instante: la conservación legal y la purga de copias siguen
   * el procedimiento documentado en docs/PRIVACY.md.
   */
  async requestDeletion(
    ctx: TenantContext, input: unknown, tenantName: string, businessName: string,
  ): Promise<ServiceResult<{ requestId: string; status: string; retentionNotice: string }>> {
    if (ctx.role !== 'owner') return fail(403, 'Solo el propietario puede solicitar la eliminación', { code: 'forbidden' });
    if (!ctx.userId || !isRecord(input)) return fail(400, 'Datos no válidos');
    const confirmName = str(input.confirmName, 200);
    if (![tenantName, businessName].includes(confirmName)) {
      return fail(400, 'Escribe el nombre exacto de la empresa para confirmar', { code: 'confirm_name' });
    }
    const password = typeof input.password === 'string' ? input.password : '';
    if (!password || !this.d.confirmPassword || !(await this.d.confirmPassword(ctx.userId, password))) {
      return fail(401, 'Contraseña no válida', { code: 'invalid_password' });
    }
    const created = await this.createRequest(ctx, {
      type: 'erasure',
      details: 'Eliminación de cuenta/empresa solicitada por el propietario con confirmación por nombre y contraseña. '
        + 'Conservar registros contables/fiscales y de facturación durante los plazos legales; copias de seguridad '
        + 'purgadas en su ciclo de rotación, sin borrado inmediato garantizado de todas las copias.',
    });
    if (!created.ok) return created;
    const request = created.value as { id: string };
    const tenant = await this.d.store.getTenant(ctx.tenantId);
    if (tenant) {
      await this.d.store.updateTenant({ ...tenant, status: 'suspended', updatedAt: this.now().toISOString() });
    }
    await this.d.store.deleteUserSessions(ctx.userId);
    return ok({
      requestId: request.id, status: 'suspended_pending_erasure',
      retentionNotice: 'Acceso suspendido y solicitud registrada. Se conservará lo exigido por obligaciones legales; las copias de seguridad se purgan en su ciclo de rotación.',
    });
  }
}

// ───── CSV / ZIP sin dependencias ─────

const csvCell = (v: unknown): string => {
  const s = v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
  return /[",\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function toCsv(rows: Array<Record<string, unknown>>): string {
  if (rows.length === 0) return '';
  const headers = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  return [headers.join(','), ...rows.map((r) => headers.map((h) => csvCell(r[h])).join(','))].join('\n') + '\n';
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

const crc32 = (data: Uint8Array): number => {
  let crc = 0xffffffff;
  for (const byte of data) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
};

/** ZIP sin compresión (store), suficiente para paquetes de exportación. */
export function buildZip(files: Array<{ name: string; content: string }>): Uint8Array {
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const file of files) {
    const name = encoder.encode(file.name);
    const data = encoder.encode(file.content);
    const crc = crc32(data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true); // UTF-8
    local.setUint32(14, crc, true);
    local.setUint32(18, data.length, true);
    local.setUint32(22, data.length, true);
    local.setUint16(26, name.length, true);
    chunks.push(new Uint8Array(local.buffer), name, data);
    const cen = new DataView(new ArrayBuffer(46));
    cen.setUint32(0, 0x02014b50, true);
    cen.setUint16(4, 20, true);
    cen.setUint16(6, 20, true);
    cen.setUint16(8, 0x0800, true);
    cen.setUint32(16, crc, true);
    cen.setUint32(20, data.length, true);
    cen.setUint32(24, data.length, true);
    cen.setUint16(28, name.length, true);
    cen.setUint32(42, offset, true);
    central.push(new Uint8Array(cen.buffer), name);
    offset += 30 + name.length + data.length;
  }
  const centralSize = central.reduce((n, c) => n + c.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);
  const all = [...chunks, ...central, new Uint8Array(end.buffer)];
  const out = new Uint8Array(all.reduce((n, c) => n + c.length, 0));
  let pos = 0;
  for (const c of all) { out.set(c, pos); pos += c.length; }
  return out;
}

/**
 * Secciones CSV descargables (`?format=csv&section=…`): nombre público →
 * clave de la exportación. Los nombres históricos (inventory, finance) se
 * mantienen; el resto usa el nombre de la sección en la exportación.
 */
export const EXPORT_CSV_SECTIONS: Record<string, string> = {
  users: 'users', invitations: 'invitations', locations: 'locations',
  ingredients: 'ingredients', 'price-history': 'ingredientPriceHistory',
  recipes: 'recipes', suppliers: 'suppliers', 'location-stock': 'locationStock',
  inventory: 'inventoryMovements', purchases: 'purchases', finance: 'financeEntries',
  sales: 'sales', 'sale-mappings': 'saleProductMappings', 'sale-history': 'saleHistory',
  deposits: 'deposits', 'supplier-directory-suggestions': 'supplierDirectorySuggestions',
  'report-schedules': 'reportSchedules', 'report-runs': 'reportRuns',
  imports: 'importJobs', 'import-items': 'importJobItems', products: 'productCatalog',
  'import-mappings': 'importColumnMappings', 'invoice-drafts': 'invoiceDrafts',
  feedback: 'betaFeedback', notifications: 'notifications',
  'legal-acceptances': 'legalAcceptances', 'privacy-requests': 'privacyRequests',
  'privacy-request-events': 'privacyRequestEvents', 'cookie-consents': 'cookieConsents',
  'security-incidents': 'securityIncidents', audit: 'auditLog',
};

export const EXPORT_SECTIONS = Object.keys(EXPORT_CSV_SECTIONS);

/** Ficheros del ZIP: JSON completo + un CSV por sección + LEEME. */
export function exportFiles(data: Record<string, unknown>): Array<{ name: string; content: string }> {
  const rows = (key: string): Array<Record<string, unknown>> =>
    (Array.isArray(data[key]) ? data[key] as Array<Record<string, unknown>> : []);
  const csvFiles = Object.entries(EXPORT_CSV_SECTIONS)
    .map(([section, key]) => ({ name: `${section}.csv`, content: toCsv(rows(key)) }));
  const manifest = (data.manifest ?? {}) as { excluded?: string[] };
  return [
    { name: 'brandium-export.json', content: JSON.stringify(data, null, 2) },
    ...csvFiles,
    {
      name: 'LEEME.txt',
      content: 'Exportación completa de datos de tu empresa en Brandium (JSON + un CSV por sección).\n'
        + 'No incluye contraseñas, hashes, tokens de sesión/invitación/recuperación, claves secretas ni credenciales.\n'
        + 'El manifest dentro del JSON detalla secciones, recuentos, exclusiones y límites.\n'
        + (manifest.excluded?.length ? `Excluido:\n${manifest.excluded.map((e) => `- ${e}`).join('\n')}\n` : '')
        + 'Los registros contables y de facturación pueden conservarse por obligación legal tras una supresión.\n',
    },
  ];
}
