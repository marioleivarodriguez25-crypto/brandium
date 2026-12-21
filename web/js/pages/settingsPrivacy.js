// Privacidad (S6): documentos legales, cookies, derechos RGPD, exportación,
// proveedores, inventario de datos, incidentes y eliminación de la cuenta.
// Los textos legales son borradores pendientes de revisión jurídica; cada
// documento se acepta por separado, nunca con una casilla genérica.
import { api, ApiError } from '../api.js';
import { clear, dateTime, h } from '../dom.js';
import { applyErrors, field, select, textInput } from '../forms.js';
import { canTenant, session } from '../session.js';
import { confirmDialog, emptyState, errorState, loadingState, openDialog, toast } from '../ui.js';

const DOC_STATUS = {
  draft: ['Borrador pendiente de revisión jurídica', 'warn'],
  draft_pending_legal_review: ['Borrador pendiente de revisión jurídica', 'warn'],
  published: ['Publicado', 'info'],
  active: ['Vigente', 'good'],
};
const DOC_KIND = { contractual: 'Aceptación contractual', acknowledgement: 'Acuse de lectura', consent: 'Consentimiento' };
const COOKIE_CATEGORY = { technical: 'Técnica necesaria', preferences: 'Preferencias', analytics: 'Analítica', advertising: 'Publicidad' };
const PROVIDER_STATUS = { pending_review: 'Pendiente de revisión', not_contracted: 'No contratado', active: 'Activo' };
const REQUEST_TYPES = {
  access: 'Acceso',
  rectification: 'Rectificación',
  erasure: 'Supresión',
  restriction: 'Limitación del tratamiento',
  portability: 'Portabilidad',
  objection: 'Oposición',
  withdraw_consent: 'Retirada del consentimiento',
};
const REQUEST_STATUS = {
  pending: ['Pendiente', 'warn'],
  in_progress: ['En curso', 'info'],
  resolved: ['Resuelta', 'good'],
  rejected: ['Rechazada', 'bad'],
};
const COOKIE_ACTION = {
  accept_all: 'Aceptaste todas',
  reject_non_essential: 'Rechazaste las no esenciales',
  configure: 'Configuración guardada',
  withdraw: 'Preferencias retiradas',
};
const RISK = {
  low: ['Bajo', 'good'],
  medium: ['Medio', 'warn'],
  high: ['Alto', 'bad'],
  critical: ['Crítico', 'bad'],
};
const INCIDENT_STATUS = {
  detected: ['Detectado', 'bad'],
  investigating: ['En investigación', 'warn'],
  contained: ['Contenido', 'info'],
  notified: ['Notificado', 'info'],
  resolved: ['Resuelto', 'good'],
};
const CSV_SECTIONS = [
  ['users', 'Usuarios'],
  ['invitations', 'Invitaciones'],
  ['locations', 'Locales'],
  ['ingredients', 'Ingredientes'],
  ['price-history', 'Histórico de precios'],
  ['recipes', 'Recetas'],
  ['suppliers', 'Proveedores'],
  ['location-stock', 'Stock por local'],
  ['inventory', 'Movimientos de inventario'],
  ['purchases', 'Compras'],
  ['finance', 'Finanzas'],
  ['sales', 'Ventas'],
  ['deposits', 'Fianzas'],
  ['report-schedules', 'Informes programados'],
  ['report-runs', 'Historial de informes'],
  ['imports', 'Importaciones'],
  ['products', 'Catálogo de productos'],
  ['feedback', 'Feedback beta'],
  ['notifications', 'Notificaciones'],
  ['audit', 'Actividad'],
];

const badge = (map, value) => {
  const [label, tone] = map[value] ?? [value ?? '—', ''];
  return h('span', { class: `badge ${tone}` }, label);
};
const errToast = (err, fallback) => toast(err instanceof ApiError ? err.message : fallback, 'error');
const asText = (v) => (Array.isArray(v) ? v.join(', ') : v ?? '—');
const textarea = (value = '', attrs = {}) => h('textarea', { class: 'textarea', maxlength: '4000', ...attrs }, value);
const section = (title, sub, ...children) =>
  h('section', { class: 'panel stack' }, h('div', null, h('h2', { class: 'panel-title' }, title), sub ? h('p', { class: 'panel-sub', style: 'margin-bottom:0' }, sub) : null), ...children);
const table = (headers, rows) =>
  h('div', { class: 'table-wrap' }, h('table', null,
    h('thead', null, h('tr', null, headers.map((x) => h('th', null, x)))),
    h('tbody', null, rows.map((cells) => h('tr', null, cells.map((c) => h('td', null, c)))))));

/** Ejecuta una acción deshabilitando el botón mientras dura. */
async function run(btn, fn) {
  if (btn.disabled) return;
  btn.disabled = true;
  try {
    await fn();
  } finally {
    btn.disabled = false;
  }
}

export function mount(container) {
  const root = h('div', { class: 'stack' }, loadingState(4));
  container.append(root);
  let data = null;

  async function load() {
    clear(root).append(loadingState(4));
    try {
      data = await api.privacy();
      draw();
    } catch (e) {
      clear(root).append(errorState(e, load));
    }
  }

  /** Recarga silenciosa tras una acción, sin perder el sitio en la página. */
  async function refresh() {
    try {
      data = await api.privacy();
      draw();
    } catch (e) {
      errToast(e, 'No se pudo actualizar el panel de privacidad');
    }
  }

  // ───────── Documentos legales ─────────

  async function viewDocument(doc, btn) {
    await run(btn, async () => {
      try {
        const full = await api.privacyDocument(doc.id);
        const body = h('div', { class: 'stack' },
          h('div', { class: 'status-line' },
            h('span', { class: 'badge' }, `Versión ${full.version ?? doc.version ?? '—'}`),
            badge(DOC_STATUS, full.status ?? doc.status)),
          h('p', { class: 'muted small' }, 'Borrador pendiente de revisión jurídica: el texto puede cambiar antes de su publicación definitiva.'),
          // Texto plano como nodo de texto, nunca innerHTML.
          h('pre', { class: 'privacy-doc' }, full.body ?? 'Este documento aún no tiene texto.'));
        openDialog({ title: full.title ?? doc.title, body });
      } catch (e) {
        errToast(e, 'No se pudo cargar el documento');
      }
    });
  }

  function documentItem(doc) {
    const kind = doc.kind ?? doc.acceptanceKind;
    const viewBtn = h('button', { class: 'btn btn-sm', type: 'button', 'data-ro': '1' }, 'Ver documento');
    viewBtn.addEventListener('click', () => viewDocument(doc, viewBtn));
    const actions = [viewBtn];
    if (doc.acceptedAt) {
      actions.push(h('span', { class: 'badge good' }, `Aceptado el ${dateTime(doc.acceptedAt)}`));
    } else {
      const label = kind === 'acknowledgement' ? 'Confirmar lectura' : kind === 'consent' ? 'Dar mi consentimiento' : 'Aceptar este documento';
      const acceptBtn = h('button', { class: 'btn btn-sm btn-primary', type: 'button', 'data-ro': '1' }, label);
      acceptBtn.addEventListener('click', () => run(acceptBtn, async () => {
        try {
          await api.acceptPrivacyDocument({ documentId: doc.id, version: doc.version, kind });
          toast(`«${doc.title}» registrado`);
          await refresh();
        } catch (e) {
          errToast(e, 'No se pudo registrar la aceptación');
        }
      }));
      actions.push(acceptBtn);
    }
    return h('article', { class: 'notice stack' },
      h('div', { class: 'status-line' },
        h('strong', null, doc.title),
        h('span', { class: 'badge' }, `Versión ${doc.version ?? '—'}`),
        badge(DOC_STATUS, doc.status),
        DOC_KIND[kind] ? h('span', { class: 'badge info' }, DOC_KIND[kind]) : null),
      doc.summary ? h('p', null, doc.summary) : null,
      h('div', { class: 'privacy-actions' }, actions));
  }

  function documentsSection() {
    const docs = data.documents ?? [];
    return section('Documentos legales',
      'Cada documento se lee y se acepta por separado. Todos son borradores pendientes de revisión jurídica.',
      docs.length ? h('div', { class: 'stack' }, docs.map(documentItem))
        : h('p', { class: 'muted' }, 'Todavía no hay documentos legales publicados.'));
  }

  // ───────── Cookies ─────────

  function cookiesSection() {
    const notice = data.cookieNotice ?? {};
    const cookies = notice.cookies ?? [];
    const prefs = data.cookiePreferences?.action ? data.cookiePreferences : null;
    const chk = (label, hint, checked) => {
      const input = h('input', { type: 'checkbox', checked: Boolean(checked) });
      return { input, el: h('label', { class: 'chk' }, input, h('span', null, h('strong', null, label), h('span', { class: 'account-link-text' }, hint))) };
    };
    const boxes = {
      preferences: chk('Preferencias', 'Recordar ajustes de la interfaz. Hoy no se usa ninguna cookie de este tipo.', prefs?.preferences),
      analytics: chk('Analítica', 'Medir el uso de la aplicación. Hoy no hay analítica instalada.', prefs?.analytics),
      advertising: chk('Publicidad', 'Anuncios o seguimiento publicitario. Hoy no hay publicidad ni rastreadores.', prefs?.advertising),
    };
    const values = () => Object.fromEntries(Object.entries(boxes).map(([k, b]) => [k, b.input.checked]));
    const save = (btn, action, preferences, message) => run(btn, async () => {
      try {
        await api.saveCookiePreferences({ action, preferences });
        toast(message);
        await refresh();
      } catch (e) {
        errToast(e, 'No se pudieron guardar las preferencias de cookies');
      }
    });
    const all = (v) => ({ preferences: v, analytics: v, advertising: v });
    const mkBtn = (label, cls, fn) => {
      const btn = h('button', { class: `btn btn-sm ${cls}`, type: 'button', 'data-ro': '1' }, label);
      btn.addEventListener('click', () => fn(btn));
      return btn;
    };

    return section('Cookies',
      notice.explanation ?? 'Solo hay cookies técnicas necesarias (sesión y protección CSRF). No hay cookies de analítica ni de publicidad, por eso no verás ningún banner: no hay nada no esencial que consentir. Lo que guardes aquí queda registrado, pero no activa nada no esencial.',
      cookies.length
        ? table(['Cookie', 'Categoría', 'Finalidad', 'Duración'],
            cookies.map((c) => [h('strong', null, c.name), COOKIE_CATEGORY[c.category] ?? c.category ?? '—', c.purpose ?? '—', c.duration ?? '—']))
        : h('p', { class: 'muted' }, 'No consta ninguna cookie en el inventario.'),
      prefs
        ? h('p', { class: 'muted small' },
            `Tu última elección: ${COOKIE_ACTION[prefs.action] ?? prefs.action ?? 'registrada'} · ${dateTime(prefs.updatedAt)} · `,
            `preferencias ${prefs.preferences ? 'sí' : 'no'}, analítica ${prefs.analytics ? 'sí' : 'no'}, publicidad ${prefs.advertising ? 'sí' : 'no'}.`)
        : h('p', { class: 'muted small' }, 'Aún no has registrado ninguna preferencia de cookies.'),
      h('div', { class: 'stack' }, Object.values(boxes).map((b) => b.el)),
      h('div', { class: 'privacy-actions' },
        mkBtn('Aceptar todas', 'btn-primary', (b) => save(b, 'accept_all', all(true), 'Preferencias registradas: todas aceptadas (sin cookies no esenciales que activar)')),
        mkBtn('Rechazar no esenciales', '', (b) => save(b, 'reject_non_essential', all(false), 'Preferencias registradas: solo cookies técnicas necesarias')),
        mkBtn('Guardar configuración', '', (b) => save(b, 'configure', values(), 'Configuración de cookies guardada')),
        mkBtn('Retirar preferencias', 'btn-ghost', (b) => save(b, 'withdraw', all(false), 'Preferencias de cookies retiradas'))));
  }

  // ───────── Solicitudes de derechos ─────────

  function requestItem(req) {
    const children = [
      h('div', { class: 'status-line' },
        h('strong', null, REQUEST_TYPES[req.type] ?? req.type),
        badge(REQUEST_STATUS, req.status),
        h('span', { class: 'muted small' }, `Creada el ${dateTime(req.createdAt)}`),
        req.dueAt ? h('span', { class: 'muted small' }, `Plazo: ${dateTime(req.dueAt)}`) : null),
      req.details ? h('p', null, req.details) : null,
      req.assignedTo ? h('p', { class: 'muted small' }, `Asignada a: ${req.assignedTo}`) : null,
      req.resolution ? h('p', null, h('strong', null, 'Resolución: '), req.resolution) : null,
      req.resolvedAt ? h('p', { class: 'muted small' }, `Resuelta el ${dateTime(req.resolvedAt)}`) : null,
    ];
    if (data.canManage) children.push(manageRequestForm(req));
    return h('article', { class: 'notice stack' }, children);
  }

  function manageRequestForm(req) {
    const f = {
      status: field({ label: 'Estado', control: select(Object.entries(REQUEST_STATUS).map(([value, [label]]) => ({ value, label })), req.status) }),
      assignedTo: field({ label: 'Asignada a', hint: 'Nombre o identificador de quien la gestiona.', control: textInput(req.assignedTo ?? '', { maxlength: '160' }) }),
      resolution: field({ label: 'Resolución', control: textarea(req.resolution ?? '', { maxlength: '2000' }) }),
      note: field({ label: 'Nota interna', control: textInput('', { maxlength: '500' }) }),
    };
    const saveBtn = h('button', { class: 'btn btn-sm btn-primary', type: 'submit' }, 'Guardar cambios');
    const form = h('form', { novalidate: true, class: 'stack' },
      h('div', { class: 'form-grid' }, f.status.el, f.assignedTo.el),
      f.resolution.el, f.note.el, h('div', null, saveBtn));
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      if (['resolved', 'rejected'].includes(f.status.control.value) && !f.resolution.control.value.trim()) {
        f.resolution.setError('Indica la resolución para cerrar la solicitud.');
        f.resolution.control.focus();
        return;
      }
      f.resolution.setError(null);
      run(saveBtn, async () => {
        try {
          await api.updatePrivacyRequest(req.id, {
            status: f.status.control.value,
            assignedTo: f.assignedTo.control.value.trim() || null,
            resolution: f.resolution.control.value.trim() || null,
            note: f.note.control.value.trim() || null,
          });
          toast('Solicitud actualizada');
          await refresh();
        } catch (err) {
          if (err instanceof ApiError && applyErrors(f, err.fields)) return;
          errToast(err, 'No se pudo actualizar la solicitud');
        }
      });
    });
    return h('details', { class: 'faq-item' }, h('summary', null, 'Gestionar solicitud'), form);
  }

  function requestsSection() {
    const f = {
      type: field({
        label: 'Derecho que quieres ejercer',
        control: select(Object.entries(REQUEST_TYPES).map(([value, label]) => ({ value, label })), 'access'),
      }),
      details: field({
        label: 'Detalles',
        hint: 'Cuéntanos qué necesitas; por ejemplo, qué datos quieres rectificar o suprimir.',
        control: textarea('', { maxlength: '2000', placeholder: 'Describe tu solicitud…' }),
      }),
    };
    const sendBtn = h('button', { class: 'btn btn-primary', type: 'submit', 'data-ro': '1' }, 'Enviar solicitud');
    const form = h('form', { novalidate: true, class: 'stack' }, f.type.el, f.details.el, h('div', null, sendBtn));
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const details = f.details.control.value.trim();
      if (!details) {
        f.details.setError('Describe tu solicitud para poder tramitarla.');
        f.details.control.focus();
        return;
      }
      run(sendBtn, async () => {
        try {
          await api.createPrivacyRequest({ type: f.type.control.value, details });
          toast('Solicitud registrada. Te avisaremos de su estado.');
          await refresh();
        } catch (err) {
          if (err instanceof ApiError && applyErrors(f, err.fields)) return;
          errToast(err, 'No se pudo registrar la solicitud');
        }
      });
    });

    const requests = data.requests ?? [];
    return section(data.canManage ? 'Solicitudes de derechos' : 'Mis solicitudes de derechos',
      data.canManage
        ? 'Solicitudes RGPD de la empresa: puedes asignarlas, cambiar su estado y registrar la resolución.'
        : 'Ejerce tus derechos de acceso, rectificación, supresión, limitación, portabilidad u oposición, o retira un consentimiento.',
      form,
      requests.length
        ? h('div', { class: 'stack' }, requests.map(requestItem))
        : h('p', { class: 'muted' }, data.canManage ? 'No hay solicitudes registradas.' : 'Aún no has enviado ninguna solicitud.'));
  }

  // ───────── Exportación ─────────

  function exportSection() {
    if (!data.canExport) {
      return section('Exportar datos', null,
        h('p', { class: 'muted' }, 'La exportación completa de los datos de la empresa solo puede hacerla el propietario o un administrador. Si necesitas una copia, pídesela a uno de ellos o ejerce tu derecho de portabilidad con una solicitud en la sección anterior.'));
    }
    const link = (label, format, sectionName) =>
      h('a', { class: 'btn btn-sm', href: api.privacyExportUrl(format, sectionName), download: '' }, label);
    return section('Exportar datos',
      'Descarga una copia completa de los datos de la empresa: equipo, locales, cocina, stock por local, compras, finanzas, ventas, fianzas, informes programados, importaciones, feedback, notificaciones, privacidad, facturación y actividad. Nunca incluye contraseñas, tokens ni claves secretas. Contiene datos personales y de negocio: guárdala en un sitio seguro y no la compartas sin necesidad.',
      h('div', { class: 'privacy-actions' }, link('Exportar todo (JSON)', 'json'), link('Exportar todo (ZIP)', 'zip')),
      h('p', { class: 'muted small' }, 'O por secciones, en CSV:'),
      h('div', { class: 'privacy-actions' }, CSV_SECTIONS.map(([id, label]) => link(`CSV · ${label}`, 'csv', id))));
  }

  // ───────── Proveedores e inventario ─────────

  function providersSection() {
    const providers = data.providers ?? [];
    return section('Proveedores que tratan datos',
      'Empresas que prestan servicios a Brandium y pueden tratar datos por cuenta de tu negocio.',
      providers.length
        ? table(['Proveedor', 'Servicio', 'Datos', 'Ubicación', 'Transferencias', 'Contrato', 'Estado'],
            providers.map((p) => [h('strong', null, p.name), p.service ?? '—', asText(p.data), p.location ?? '—', asText(p.transfers), p.contract ?? '—', PROVIDER_STATUS[p.status] ?? p.status ?? '—']))
        : h('p', { class: 'muted' }, 'No hay proveedores registrados.'));
  }

  function inventorySection() {
    const inventory = data.inventory ?? [];
    return section('Inventario resumido de datos',
      'Qué categorías de datos se tratan, para qué y cuánto tiempo se conservan.',
      inventory.length
        ? table(['Categoría', 'Datos', 'Finalidad', 'Conservación'],
            inventory.map((i) => [h('strong', null, i.category), asText(i.data), i.purpose ?? '—', i.retention ?? '—']))
        : h('p', { class: 'muted' }, 'No hay inventario de datos registrado.'));
  }

  // ───────── Incidentes (solo gestión) ─────────

  function incidentDeadline(inc) {
    const raw = inc.authorityNotificationDueAt ?? inc.dueAt ?? inc.notificationDueAt ?? inc.authorityDueAt;
    if (raw) return new Date(raw);
    const created = new Date(inc.detectedAt ?? inc.createdAt);
    return Number.isNaN(created.getTime()) ? null : new Date(created.getTime() + 72 * 3600 * 1000);
  }

  function incidentItem(inc) {
    const due = incidentDeadline(inc);
    const closed = inc.status === 'resolved';
    const overdue = due && !closed && due.getTime() < Date.now();
    const f = {
      status: field({ label: 'Estado', control: select(Object.entries(INCIDENT_STATUS).map(([value, [label]]) => ({ value, label })), inc.status ?? 'detected') }),
      measures: field({ label: 'Medidas adoptadas', control: textarea(inc.measures ?? '', { maxlength: '2000' }) }),
      resolution: field({ label: 'Resolución', control: textarea(inc.resolution ?? '', { maxlength: '2000' }) }),
    };
    const authority = h('input', { type: 'checkbox', checked: Boolean(inc.authorityNotified ?? inc.authorityNotifiedAt) });
    const users = h('input', { type: 'checkbox', checked: Boolean(inc.usersNotified ?? inc.usersNotifiedAt) });
    const saveBtn = h('button', { class: 'btn btn-sm btn-primary', type: 'submit' }, 'Guardar cambios');
    const form = h('form', { novalidate: true, class: 'stack' },
      f.status.el, f.measures.el, f.resolution.el,
      h('label', { class: 'chk' }, authority, h('span', null, 'Autoridad de control notificada')),
      h('label', { class: 'chk' }, users, h('span', null, 'Personas afectadas notificadas')),
      h('div', null, saveBtn));
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      run(saveBtn, async () => {
        try {
          await api.updatePrivacyIncident(inc.id, {
            status: f.status.control.value,
            measures: f.measures.control.value.trim() || null,
            resolution: f.resolution.control.value.trim() || null,
            authorityNotified: authority.checked,
            usersNotified: users.checked,
          });
          toast('Incidente actualizado');
          await refresh();
        } catch (err) {
          if (err instanceof ApiError && applyErrors(f, err.fields)) return;
          errToast(err, 'No se pudo actualizar el incidente');
        }
      });
    });

    return h('article', { class: 'notice stack' },
      h('div', { class: 'status-line' },
        h('strong', null, inc.type ?? 'Incidente'),
        badge(INCIDENT_STATUS, inc.status ?? 'detected'),
        h('span', null, 'Riesgo ', badge(RISK, inc.riskLevel)),
        h('span', { class: 'muted small' }, `Detectado el ${dateTime(inc.detectedAt ?? inc.createdAt)}`)),
      inc.description ? h('p', null, inc.description) : null,
      h('p', { class: 'muted small' },
        `Categorías afectadas: ${asText(inc.dataCategories)} · Personas afectadas: ${inc.affectedUsersCount ?? '—'} · `,
        `Autoridad notificada: ${(inc.authorityNotified ?? inc.authorityNotifiedAt) ? 'sí' : 'no'} · Personas notificadas: ${(inc.usersNotified ?? inc.usersNotifiedAt) ? 'sí' : 'no'}`),
      due
        ? h('p', { class: overdue ? 'neg-text small' : 'muted small' },
            `Plazo de notificación (72 h): ${dateTime(due.toISOString())}${overdue ? ' — plazo vencido' : ''}`)
        : null,
      inc.measures ? h('p', null, h('strong', null, 'Medidas: '), inc.measures) : null,
      inc.resolution ? h('p', null, h('strong', null, 'Resolución: '), inc.resolution) : null,
      h('details', { class: 'faq-item' }, h('summary', null, 'Gestionar incidente'), form));
  }

  function incidentsSection() {
    const f = {
      type: field({ label: 'Tipo de incidente', hint: 'Por ejemplo: acceso no autorizado, pérdida de un dispositivo, envío a un destinatario erróneo.', control: textInput('', { maxlength: '160' }) }),
      description: field({ label: 'Descripción', control: textarea('', { maxlength: '2000' }) }),
      dataCategories: field({ label: 'Categorías de datos afectadas', hint: 'Separadas por comas; por ejemplo: correos, facturas, datos de empleados.', control: textInput('', { maxlength: '500' }) }),
      affectedUsersCount: field({ label: 'Personas afectadas (aprox.)', control: h('input', { class: 'input num', type: 'number', min: '0', step: '1', value: '0' }) }),
      riskLevel: field({ label: 'Nivel de riesgo', control: select(Object.entries(RISK).map(([value, [label]]) => ({ value, label })), 'medium') }),
      measures: field({ label: 'Medidas adoptadas', control: textarea('', { maxlength: '2000' }) }),
    };
    const createBtn = h('button', { class: 'btn btn-primary', type: 'submit' }, 'Registrar incidente');
    const form = h('form', { novalidate: true, class: 'stack' },
      h('div', { class: 'form-grid' }, f.type.el, f.riskLevel.el),
      f.description.el,
      h('div', { class: 'form-grid' }, f.dataCategories.el, f.affectedUsersCount.el),
      f.measures.el,
      h('div', null, createBtn));
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      let valid = true;
      if (!f.type.control.value.trim()) { f.type.setError('Indica el tipo de incidente.'); valid = false; } else f.type.setError(null);
      if (!f.description.control.value.trim()) { f.description.setError('Describe qué ha pasado.'); valid = false; } else f.description.setError(null);
      const count = Number(f.affectedUsersCount.control.value);
      if (!Number.isInteger(count) || count < 0) { f.affectedUsersCount.setError('Debe ser un número entero mayor o igual que 0.'); valid = false; } else f.affectedUsersCount.setError(null);
      if (!valid) return;
      run(createBtn, async () => {
        try {
          await api.createPrivacyIncident({
            type: f.type.control.value.trim(),
            description: f.description.control.value.trim(),
            dataCategories: f.dataCategories.control.value.trim(),
            affectedUsersCount: count,
            riskLevel: f.riskLevel.control.value,
            measures: f.measures.control.value.trim() || null,
          });
          toast('Incidente registrado. Recuerda el plazo de 72 horas para notificarlo si procede.');
          await refresh();
        } catch (err) {
          if (err instanceof ApiError && applyErrors(f, err.fields)) return;
          errToast(err, 'No se pudo registrar el incidente');
        }
      });
    });

    const incidents = data.incidents ?? [];
    return section('Incidentes de seguridad',
      'Registro interno de brechas de datos. Si hay riesgo para las personas, la autoridad de control debe notificarse sin dilación y, si es posible, en 72 horas.',
      form,
      incidents.length
        ? h('div', { class: 'stack' }, incidents.map(incidentItem))
        : h('p', { class: 'muted' }, 'No hay incidentes registrados.'));
  }

  // ───────── Eliminar cuenta/empresa (solo propietario) ─────────

  function deleteSection() {
    const tenantName = session.tenant?.name ?? session.settings.businessName ?? '';
    const f = {
      confirmName: field({
        label: tenantName ? `Escribe el nombre exacto de la empresa para confirmar: ${tenantName}` : 'Escribe el nombre exacto de la empresa para confirmar',
        control: textInput('', { maxlength: '160', autocomplete: 'off', placeholder: tenantName }),
      }),
      password: field({
        label: 'Tu contraseña',
        control: h('input', { class: 'input', type: 'password', autocomplete: 'current-password', maxlength: '200' }),
      }),
    };
    const deleteBtn = h('button', { class: 'btn btn-danger', type: 'button', disabled: true }, 'Eliminar cuenta y empresa');
    const sync = () => {
      deleteBtn.disabled = !(tenantName && f.confirmName.control.value.trim() === tenantName && f.password.control.value);
      f.confirmName.setError(null);
    };
    f.confirmName.control.addEventListener('input', sync);
    f.password.control.addEventListener('input', sync);
    deleteBtn.addEventListener('click', async () => {
      const ok = await confirmDialog({
        title: 'Eliminar cuenta y empresa',
        message: [
          `Se eliminará la empresa «${tenantName}» y perderás el acceso de inmediato. Esta acción no se puede deshacer.`,
          'Algunos datos pueden conservarse el tiempo que exija la ley (por ejemplo, facturación) y las copias de seguridad no se borran al instante: desaparecen al rotar.',
          'Si quieres una copia de tus datos, expórtalos antes desde la sección «Exportar datos».',
        ],
        confirmLabel: 'Sí, eliminar definitivamente',
        danger: true,
      });
      if (!ok) return;
      await run(deleteBtn, async () => {
        try {
          await api.privacyDeleteAccount({ confirmName: f.confirmName.control.value.trim(), password: f.password.control.value });
          toast('Cuenta y empresa eliminadas.');
          // Sin sesión, la recarga muestra la pantalla de acceso.
          location.hash = '#/';
          location.reload();
        } catch (err) {
          if (err instanceof ApiError && applyErrors(f, err.fields)) return;
          errToast(err, 'No se pudo eliminar la cuenta');
        } finally {
          sync();
        }
      });
    });

    return h('section', { class: 'panel danger-zone stack' },
      h('div', null,
        h('h2', { class: 'panel-title' }, 'Eliminar cuenta y empresa'),
        h('p', { class: 'panel-sub', style: 'margin-bottom:0' },
          'Solo el propietario puede hacerlo. La eliminación es definitiva: exporta antes tus datos si los necesitas. Algunos datos pueden retenerse por obligación legal y las copias de seguridad tardan en desaparecer al rotar; no es un borrado inmediato de todas las copias.')),
      h('div', { class: 'stack', style: 'max-width:460px' }, f.confirmName.el, f.password.el),
      h('div', null, deleteBtn));
  }

  function draw() {
    clear(root);
    if (!data || typeof data !== 'object') {
      root.append(emptyState({ title: 'Sin datos de privacidad', text: 'El servidor no ha devuelto información de privacidad para tu cuenta.' }));
      return;
    }
    root.append(
      h('div', { class: 'notice warn' },
        h('strong', null, 'Documentos en borrador. '),
        data.legalNotice ?? 'Los textos legales de esta página son borradores pendientes de revisión jurídica; pueden cambiar antes de su publicación definitiva.'),
      documentsSection(),
      cookiesSection(),
      requestsSection(),
      exportSection(),
      providersSection(),
      inventorySection(),
    );
    if (data.canManage) root.append(incidentsSection());
    if (canTenant('owner')) root.append(deleteSection());
  }

  load();
}
