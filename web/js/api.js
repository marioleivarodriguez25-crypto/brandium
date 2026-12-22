// Cliente de la API. Los errores de validación (400) llegan como ApiError con .fields.

export class ApiError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.fields = extra.errors ?? {};
    this.code = extra.code ?? null;
    this.recipes = extra.recipes ?? [];
    this.items = extra.items ?? [];
  }
}

// CSRF (S3): la cookie brandium_csrf es legible a propósito; su valor viaja como
// cabecera en las mutaciones. La sesión sigue en cookie HttpOnly: ningún token en
// localStorage/sessionStorage.
export function csrfToken() {
  const m = /(?:^|;\s*)brandium_csrf=([^;]+)/.exec(document.cookie);
  return m ? decodeURIComponent(m[1]) : null;
}

// Local activo global (multilocal): '' = todos los locales. Si hay un local
// elegido, los listados operativos se filtran por él y los registros nuevos
// (ventas, compras, finanzas, fianzas, movimientos) se asignan a él. Sin
// elegir, los nuevos van al local principal. Editar no mueve registros.
const LOCATION_KEY = 'brandium_location_id';
export const selectedLocationId = () => {
  try { return localStorage.getItem(LOCATION_KEY) || ''; } catch { return ''; }
};
export const setSelectedLocationId = (id) => {
  try { if (id) localStorage.setItem(LOCATION_KEY, id); else localStorage.removeItem(LOCATION_KEY); } catch { /* sin almacenamiento */ }
};
const LOCATION_GET = [/^\/api\/sales(\/|\?|$)/, /^\/api\/purchases(\?|$)/, /^\/api\/finance\/(entries|summary)/,
  /^\/api\/deposits(\?|$)/, /^\/api\/inventory(\?|$)/, /^\/api\/inventory\/movements/, /^\/api\/ingredients\/[^/]+\/movements/];
const LOCATION_POST = [/^\/api\/sales$/, /^\/api\/sales\/import/, /^\/api\/purchases$/, /^\/api\/finance\/entries$/,
  /^\/api\/deposits$/, /^\/api\/ingredients\/[^/]+\/movements$/];

async function request(method, path, body) {
  const loc = selectedLocationId();
  if (loc && method === 'GET' && LOCATION_GET.some((re) => re.test(path)) && !path.includes('locationId=')) {
    path += `${path.includes('?') ? '&' : '?'}locationId=${encodeURIComponent(loc)}`;
  }
  if (loc && method === 'POST' && body && typeof body === 'object' && body.locationId === undefined
    && LOCATION_POST.some((re) => re.test(path))) {
    body = { ...body, locationId: loc };
  }
  let res;
  const csrf = method === 'GET' ? null : csrfToken();
  try {
    res = await fetch(path, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(csrf ? { 'x-csrf-token': csrf } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, 'No se pudo conectar con el servidor. Comprueba que Brandium sigue en marcha.');
  }
  if (res.status === 204) return null;
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* respuesta sin cuerpo JSON */
  }
  if (!res.ok) {
    // Sesión caducada o sin iniciar: la aplicación vuelve a la pantalla de acceso.
    if (res.status === 401 && data?.code) window.dispatchEvent(new CustomEvent('brandium:auth', { detail: { code: data.code } }));
    throw new ApiError(res.status, data?.error ?? `Error ${res.status}`, data ?? {});
  }
  return data;
}

/** Sube un fichero binario (restauración de copia de seguridad). */
async function upload(path, file) {
  let res;
  try {
    const csrf = csrfToken();
    res = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', ...(csrf ? { 'x-csrf-token': csrf } : {}) },
      body: file,
    });
  } catch {
    throw new ApiError(0, 'No se pudo conectar con el servidor.');
  }
  let data = null;
  try { data = await res.json(); } catch { /* sin cuerpo */ }
  if (!res.ok) throw new ApiError(res.status, data?.error ?? `Error ${res.status}`, data ?? {});
  return data;
}

export const api = {
  dashboard: (params = {}) => {
    const q = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== ''));
    return request('GET', `/api/dashboard${q.size ? `?${q}` : ''}`);
  },
  // Experiencia SaaS (S5): onboarding, notificaciones y cuenta
  onboarding: () => request('GET', '/api/onboarding'),
  saveOnboarding: (body) => request('PUT', '/api/onboarding', body),
  notifications: (limit) => request('GET', `/api/notifications${limit ? `?limit=${encodeURIComponent(limit)}` : ''}`),
  markNotificationRead: (id) => request('POST', `/api/notifications/${encodeURIComponent(id)}/read`, {}),
  markAllNotificationsRead: () => request('POST', '/api/notifications/read-all', {}),
  // Beta privada (S8): feedback por empresa y métricas de activación
  betaFeedback: () => request('GET', '/api/beta/feedback'),
  createBetaFeedback: (body) => request('POST', '/api/beta/feedback', body),
  updateBetaFeedback: (id, body) => request('PUT', `/api/beta/feedback/${encodeURIComponent(id)}`, body),
  betaMetrics: () => request('GET', '/api/beta/metrics'),
  updateProfile: (name) => request('PUT', '/api/auth/profile', { name }),
  closeAccount: (confirmName) => request('POST', '/api/account/close', { confirmName }),
  ingredients: () => request('GET', '/api/ingredients'),
  createIngredient: (body) => request('POST', '/api/ingredients', body),
  priceHistory: (id) => request('GET', `/api/ingredients/${id}/history`),
  updateIngredient: (id, body) => request('PUT', `/api/ingredients/${id}`, body),
  deleteIngredient: (id) => request('DELETE', `/api/ingredients/${id}`),
  recipes: () => request('GET', '/api/recipes'),
  recipe: (id) => request('GET', `/api/recipes/${id}`),
  createRecipe: (body) => request('POST', '/api/recipes', body),
  updateRecipe: (id, body) => request('PUT', `/api/recipes/${id}`, body),
  deleteRecipe: (id) => request('DELETE', `/api/recipes/${id}`),
  // Inventario
  // locationId '' = todos los locales (explícito, ignora el selector global).
  inventory: (locationId) => request('GET', locationId === undefined ? '/api/inventory' : `/api/inventory?locationId=${encodeURIComponent(locationId)}`),
  recentMovements: () => request('GET', '/api/inventory/movements'),
  movements: (ingredientId) => request('GET', `/api/ingredients/${ingredientId}/movements`),
  registerMovement: (ingredientId, body) => request('POST', `/api/ingredients/${ingredientId}/movements`, body),
  setMinStock: (ingredientId, body) => request('PUT', `/api/ingredients/${ingredientId}/min-stock`, body),
  // Brandium AI
  aiInsights: () => request('GET', '/api/ai/insights'),
  aiAsk: (question) => request('POST', '/api/ai/ask', { question }),
  aiScenario: (body) => request('POST', '/api/ai/scenario', body),
  // Brandium Sales (ventas): lectura para todos los roles; escritura solo
  // gestor en adelante (el servidor responde 403 al empleado).
  sales: (filters = {}) => {
    const q = new URLSearchParams(Object.entries(filters).filter(([, v]) => v !== '' && v !== null && v !== undefined));
    return request('GET', `/api/sales${q.size ? `?${q}` : ''}`);
  },
  createSale: (body) => request('POST', '/api/sales', body),
  updateSale: (id, body) => request('PUT', `/api/sales/${encodeURIComponent(id)}`, body),
  deleteSale: (id) => request('DELETE', `/api/sales/${encodeURIComponent(id)}`),
  linkSale: (id, recipeId) => request('POST', `/api/sales/${encodeURIComponent(id)}/link`, { recipeId }),
  saleHistory: (id) => request('GET', `/api/sales/${encodeURIComponent(id)}/history`),
  salesSummary: (params = {}) => {
    const q = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== '' && v !== null && v !== undefined));
    return request('GET', `/api/sales/summary${q.size ? `?${q}` : ''}`);
  },
  salesProducts: (params = {}) => {
    const q = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== '' && v !== null && v !== undefined));
    return request('GET', `/api/sales/products${q.size ? `?${q}` : ''}`);
  },
  salesMappings: () => request('GET', '/api/sales/mappings'),
  putSalesMappings: (mappings) => request('PUT', '/api/sales/mappings', { mappings }),
  salesImportPreview: (body) => request('POST', '/api/sales/import/preview', body),
  salesImport: (body) => request('POST', '/api/sales/import', body),
  salesTemplateUrl: (format) => `/api/sales/template.${format}`,
  salesReportUrl: (type, params = {}) => {
    const q = new URLSearchParams({ type, ...Object.fromEntries(Object.entries(params).filter(([, v]) => v !== '' && v !== null && v !== undefined)) });
    return `/api/sales/report.csv?${q}`;
  },
  // Importación Inteligente: asistente inicial, CSV/Excel por tipo con
  // mapeo de columnas y vista previa editable, historial/reversión y
  // facturas por foto (OCR solo si hay proveedor configurado).
  smartImportOverview: () => request('GET', '/api/import'),
  smartImportPreview: (body) => request('POST', '/api/import/preview', body),
  smartImportValidate: (body) => request('POST', '/api/import/validate', body),
  smartImportConfirm: (body) => request('POST', '/api/import/confirm', body),
  smartImportJobs: () => request('GET', '/api/import/jobs'),
  smartImportJob: (id) => request('GET', `/api/import/jobs/${encodeURIComponent(id)}`),
  smartImportRevert: (id) => request('POST', `/api/import/jobs/${encodeURIComponent(id)}/revert`, {}),
  smartImportProducts: () => request('GET', '/api/import/products'),
  smartImportTemplateUrl: (kind, format) => `/api/import/templates/${kind}.${format}`,
  smartImportInvoices: () => request('GET', '/api/import/invoices'),
  smartImportUploadInvoice: (body) => request('POST', '/api/import/invoices', body),
  smartImportReviewInvoice: (id, reviewed) => request('PUT', `/api/import/invoices/${encodeURIComponent(id)}/review`, { reviewed }),
  smartImportConfirmInvoice: (id, body) => request('POST', `/api/import/invoices/${encodeURIComponent(id)}/confirm`, body),
  // Informes
  reportsCatalog: () => request('GET', '/api/reports'),
  report: (id, params = {}) => {
    const q = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== ''));
    return request('GET', `/api/reports/${id}${q.size ? `?${q}` : ''}`);
  },
  // Informes programados: programaciones, historial y descarga
  scheduledReports: () => request('GET', '/api/reports/schedules'),
  createSchedule: (body) => request('POST', '/api/reports/schedules', body),
  updateSchedule: (id, body) => request('PUT', `/api/reports/schedules/${encodeURIComponent(id)}`, body),
  deleteSchedule: (id) => request('DELETE', `/api/reports/schedules/${encodeURIComponent(id)}`),
  runScheduleNow: (id) => request('POST', `/api/reports/schedules/${encodeURIComponent(id)}/run`, {}),
  // Finanzas
  financeSummary: (month, months) => {
    const q = new URLSearchParams();
    if (month) q.set('month', month);
    if (months) q.set('months', String(months));
    return request('GET', `/api/finance/summary${q.size ? `?${q}` : ''}`);
  },
  financeEntries: (filters = {}) => {
    const q = new URLSearchParams(Object.entries(filters).filter(([, v]) => v !== undefined && v !== null && v !== ''));
    return request('GET', `/api/finance/entries${q.size ? `?${q}` : ''}`);
  },
  createFinanceEntry: (body) => request('POST', '/api/finance/entries', body),
  updateFinanceEntry: (id, body) => request('PUT', `/api/finance/entries/${id}`, body),
  deleteFinanceEntry: (id) => request('DELETE', `/api/finance/entries/${id}`),
  deposits: (filters = {}) => {
    const q = new URLSearchParams(Object.entries(filters).filter(([, v]) => v !== undefined && v !== null && v !== ''));
    return request('GET', `/api/deposits${q.size ? `?${q}` : ''}`);
  },
  // Locales (multilocal)
  locations: () => request('GET', '/api/locations'),
  createLocation: (body) => request('POST', '/api/locations', body),
  updateLocation: (id, body) => request('PATCH', `/api/locations/${encodeURIComponent(id)}`, body),
  locationsComparison: (params = {}) => {
    const q = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== '' && v !== null && v !== undefined));
    return request('GET', `/api/locations/comparison${q.size ? `?${q}` : ''}`);
  },
  createDeposit: (body) => request('POST', '/api/deposits', body),
  updateDeposit: (id, body) => request('PUT', `/api/deposits/${id}`, body),
  closeDeposit: (id, body) => request('POST', `/api/deposits/${id}/close`, body),
  reopenDeposit: (id) => request('POST', `/api/deposits/${id}/reopen`),
  deleteDeposit: (id) => request('DELETE', `/api/deposits/${id}`),
  // Proveedores
  suppliers: () => request('GET', '/api/suppliers'),
  supplier: (id) => request('GET', `/api/suppliers/${id}`),
  createSupplier: (body) => request('POST', '/api/suppliers', body),
  updateSupplier: (id, body) => request('PUT', `/api/suppliers/${id}`, body),
  deleteSupplier: (id) => request('DELETE', `/api/suppliers/${id}`),
  // Directorio de proveedores (Descubrir): fichas verificadas por
  // provincia/categoría, añadir en un toque y propuestas propias.
  supplierDirectory: (filters = {}) => {
    const q = new URLSearchParams(Object.entries(filters).filter(([, v]) => v !== '' && v !== null && v !== undefined));
    return request('GET', `/api/supplier-directory${q.size ? `?${q}` : ''}`);
  },
  supplierDirectoryEntry: (id) => request('GET', `/api/supplier-directory/${encodeURIComponent(id)}`),
  addSupplierFromDirectory: (id) => request('POST', `/api/supplier-directory/${encodeURIComponent(id)}/add`, {}),
  supplierDirectorySuggestions: () => request('GET', '/api/supplier-directory/suggestions'),
  createSupplierDirectorySuggestion: (body) => request('POST', '/api/supplier-directory/suggestions', body),
  // Compras
  purchases: (filters = {}) => {
    const q = new URLSearchParams(Object.entries(filters).filter(([, v]) => v !== '' && v !== null && v !== undefined));
    return request('GET', `/api/purchases${q.size ? `?${q}` : ''}`);
  },
  purchase: (id) => request('GET', `/api/purchases/${id}`),
  createPurchase: (body) => request('POST', '/api/purchases', body),
  updatePurchase: (id, body) => request('PUT', `/api/purchases/${id}`, body),
  deletePurchase: (id) => request('DELETE', `/api/purchases/${id}`),
  receivePurchase: (id) => request('POST', `/api/purchases/${id}/receive`, {}),
  voidPurchase: (id, body) => request('POST', `/api/purchases/${id}/void`, body),
  // Comparador
  compareIngredient: (id) => request('GET', `/api/ingredients/${id}/compare`),
  compareOffers: (offers) => request('POST', '/api/compare', { offers }),
  // Cuentas y administración
  authStatus: () => request('GET', '/api/auth/status'),
  login: (body) => request('POST', '/api/auth/login', body),
  setup: (body) => request('POST', '/api/auth/setup', body),
  register: (body) => request('POST', '/api/auth/register', body),
  verifyEmail: (token) => request('POST', '/api/auth/verify-email', { token }),
  resendVerification: (email) => request('POST', '/api/auth/resend-verification', { email }),
  forgotPassword: (email) => request('POST', '/api/auth/forgot-password', { email }),
  resetPassword: (token, newPassword) => request('POST', '/api/auth/reset-password', { token, newPassword }),
  logout: () => request('POST', '/api/auth/logout', {}),
  logoutAll: () => request('POST', '/api/auth/logout-all', {}),
  sessions: () => request('GET', '/api/auth/sessions'),
  revokeSession: (id) => request('DELETE', `/api/auth/sessions/${id}`),
  changePassword: (body) => request('POST', '/api/auth/password', body),
  // Verificación en dos pasos (2FA TOTP) de la propia cuenta
  twoFactorStatus: () => request('GET', '/api/auth/two-factor'),
  twoFactorSetup: (body) => request('POST', '/api/auth/two-factor/setup', body),
  twoFactorConfirm: (body) => request('POST', '/api/auth/two-factor/confirm', body),
  twoFactorDisable: (body) => request('POST', '/api/auth/two-factor/disable', body),
  twoFactorRecoveryCodes: (body) => request('POST', '/api/auth/two-factor/recovery-codes', body),
  settings: () => request('GET', '/api/settings'),
  saveSettings: (body) => request('PUT', '/api/settings', body),
  users: () => request('GET', '/api/users'),
  createUser: (body) => request('POST', '/api/users', body),
  updateUser: (id, body) => request('PUT', `/api/users/${id}`, body),
  resetUserPassword: (id, body) => request('POST', `/api/users/${id}/password`, body),
  // Empresas y miembros (S2)
  tenants: () => request('GET', '/api/tenants'),
  createTenant: (body) => request('POST', '/api/tenants', body),
  switchTenant: (tenantId) => request('POST', '/api/tenants/switch', { tenantId }),
  updateTenant: (body) => request('PUT', '/api/tenants/current', body),
  members: () => request('GET', '/api/tenants/current/members'),
  changeMemberRole: (userId, role) => request('PUT', `/api/tenants/current/members/${userId}`, { role }),
  removeMember: (userId) => request('DELETE', `/api/tenants/current/members/${userId}`),
  invitations: () => request('GET', '/api/tenants/current/invitations'),
  invite: (body) => request('POST', '/api/tenants/current/invitations', body),
  revokeInvitation: (id) => request('DELETE', `/api/tenants/current/invitations/${id}`),
  acceptInvitation: (token) => request('POST', '/api/invitations/accept', { token }),
  audit: (params = {}) => {
    const q = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== ''));
    return request('GET', `/api/audit${q.size ? `?${q}` : ''}`);
  },
  // Facturación (S4): el navegador solo envía plan e intervalo; importes y claves, en el servidor.
  billing: () => request('GET', '/api/billing'),
  billingCheckout: (body) => request('POST', '/api/billing/checkout', body),
  billingChangePlan: (body) => request('POST', '/api/billing/change-plan', body),
  billingPortal: () => request('POST', '/api/billing/portal', {}),
  billingCancel: () => request('POST', '/api/billing/cancel', {}),
  billingReactivate: () => request('POST', '/api/billing/reactivate', {}),
  billingTrial: (body) => request('POST', '/api/billing/trial', body),
  billingInvoices: () => request('GET', '/api/billing/invoices'),
  billingPaymentMethods: () => request('GET', '/api/billing/payment-methods'),
  // Privacidad y RGPD (S6)
  privacy: () => request('GET', '/api/privacy'),
  privacyDocument: (document) => request('GET', `/api/privacy/document?document=${encodeURIComponent(document)}`),
  acceptPrivacyDocument: (body) => request('POST', '/api/privacy/accept', body),
  saveCookiePreferences: (body) => request('POST', '/api/privacy/cookie-preferences', body),
  createPrivacyRequest: (body) => request('POST', '/api/privacy/requests', body),
  updatePrivacyRequest: (id, body) => request('PUT', `/api/privacy/requests/${encodeURIComponent(id)}`, body),
  createPrivacyIncident: (body) => request('POST', '/api/privacy/incidents', body),
  updatePrivacyIncident: (id, body) => request('PUT', `/api/privacy/incidents/${encodeURIComponent(id)}`, body),
  privacyDeleteAccount: (body) => request('POST', '/api/privacy/delete-account', body),
  privacyExportUrl: (format, section) => `/api/privacy/export?format=${encodeURIComponent(format)}${section ? `&section=${encodeURIComponent(section)}` : ''}`,
  backupStatus: () => request('GET', '/api/backup/status'),
  stageRestore: (file) => upload('/api/restore', file),
  cancelRestore: () => request('DELETE', '/api/restore'),
  loadDemo: () => request('POST', '/api/demo'),
  deleteDemo: () => request('DELETE', '/api/demo'),
};
