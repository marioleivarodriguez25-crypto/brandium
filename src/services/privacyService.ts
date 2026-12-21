import { randomUUID } from 'node:crypto';
import type { AccountsStore } from '../data/accountsStore.ts';
import type { Repository } from '../data/repository.ts';
import type { BillingStore } from '../billing/store.ts';
import type { PrivacyStore } from '../privacy/store.ts';
import type { LocationsStore } from '../locations/store.ts';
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
  { category: 'Datos del negocio', data: 'Proveedores/contactos, ingredientes, recetas, compras, inventario, finanzas', purpose: 'Gestión financiera del restaurante (encargado)', retention: 'Mientras dure la relación; exportación y eliminación a solicitud' },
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

  /** Datos exportables de la empresa activa. Nunca hashes, tokens ni secretos. */
  async exportData(ctx: TenantContext): Promise<ServiceResult<Record<string, unknown>>> {
    if (!hasPermission(ctx.role, 'privacy:export')) {
      return fail(403, 'Solo propietario/administrador puede exportar los datos de la empresa', { code: 'forbidden' });
    }
    const [tenant, members, settings, ingredients, recipes, suppliers, movements, purchases, finance, audit] =
      await Promise.all([
        this.d.store.getTenant(ctx.tenantId),
        this.d.store.listMembers(ctx.tenantId),
        this.d.settings.get(),
        this.d.repo.listIngredients(),
        this.d.repo.listRecipes(),
        this.d.repo.listSuppliers(),
        this.d.repo.listMovements({ limit: 100000 }),
        this.d.repo.listPurchases(),
        this.d.repo.listFinanceEntries(),
        this.d.store.listAudit({ limit: 100000 }),
      ]);
    const locations = this.d.locations ? await this.d.locations.listLocations() : [];
    const billing = this.d.billing
      ? {
          customer: await this.d.billing.getBillingCustomer(),
          subscription: await this.d.billing.getCurrentSubscription(),
          payments: await this.d.billing.listPaymentRecords(1000),
        }
      : null;
    return ok({
      exportedAt: this.now().toISOString(),
      tenant: tenant ? { id: tenant.id, name: tenant.name, legalName: tenant.legalName, status: tenant.status, createdAt: tenant.createdAt } : null,
      settings,
      users: members.map((m) => ({ userId: m.userId, name: m.name, email: m.email, role: m.role, active: m.active, memberSince: m.createdAt })),
      locations, ingredients, recipes, suppliers, inventoryMovements: movements, purchases,
      financeEntries: finance, auditLog: audit, billing,
      note: 'Exportación de la empresa activa. No incluye contraseñas, hashes, tokens de sesión ni claves secretas.',
    });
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

export const EXPORT_SECTIONS = ['users', 'ingredients', 'recipes', 'suppliers', 'inventory', 'purchases', 'finance'] as const;

export function exportFiles(data: Record<string, unknown>): Array<{ name: string; content: string }> {
  const rows = (key: string): Array<Record<string, unknown>> =>
    (Array.isArray(data[key]) ? data[key] as Array<Record<string, unknown>> : []);
  return [
    { name: 'brandium-export.json', content: JSON.stringify(data, null, 2) },
    { name: 'usuarios.csv', content: toCsv(rows('users')) },
    { name: 'ingredientes.csv', content: toCsv(rows('ingredients')) },
    { name: 'recetas.csv', content: toCsv(rows('recipes')) },
    { name: 'proveedores.csv', content: toCsv(rows('suppliers')) },
    { name: 'movimientos-inventario.csv', content: toCsv(rows('inventoryMovements')) },
    { name: 'compras.csv', content: toCsv(rows('purchases')) },
    { name: 'finanzas.csv', content: toCsv(rows('financeEntries')) },
    {
      name: 'LEEME.txt',
      content: 'Exportación de datos de tu empresa en Brandium.\n'
        + 'No incluye contraseñas, hashes, tokens de sesión ni claves secretas.\n'
        + 'Los registros contables y de facturación pueden conservarse por obligación legal tras una supresión.\n',
    },
  ];
}
