// Informes: vista previa en pantalla, descarga CSV (Excel) y PDF, y versión
// imprimible. Filtro por local sincronizado con el selector global: un local
// concreto o todos. Las programaciones guardan su propio local (o todos).
import { api, ApiError, selectedLocationId, setSelectedLocationId } from '../api.js';
import { h, clear, money, pct, qty, dateOnly, dateTime, todayYmd } from '../dom.js';
import { select, field, textInput, applyErrors } from '../forms.js';
import { emptyState, errorState, loadingState, toast, confirmDialog } from '../ui.js';

const FORMATTERS = {
  money: (v) => money(v),
  pct: (v) => pct(v),
  qty: (v) => qty(v),
  date: (v) => dateOnly(v),
  int: (v) => v,
  text: (v) => v,
};

function monthBounds(ymd) {
  const [y, m] = ymd.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { from: `${ymd.slice(0, 7)}-01`, to: `${ymd.slice(0, 7)}-${String(last).padStart(2, '0')}` };
}

export function mount(container, reportId) {
  const root = h('div', { class: 'stack' }, loadingState());
  container.append(h('div', { class: 'page-head no-print' }, h('div', null, h('div', { class: 'eyebrow' }, 'Informes'), h('h1', { class: 'page-title' }, 'Tus números, listos para llevar'), h('p', { class: 'page-sub' }, 'Consulta, descarga en CSV para Excel o imprime / guarda como PDF desde el navegador.'))), root);

  const today = todayYmd();
  const state = { ...monthBounds(today), month: today.slice(0, 7), months: '6', locationId: selectedLocationId() };
  let catalog = [];
  let locations = [];

  async function start() {
    try {
      catalog = await api.reportsCatalog();
      try {
        locations = (await api.locations()).locations ?? [];
      } catch { locations = []; }
      // Si el local global ya no existe o está desactivado, se vuelve a «todos».
      if (state.locationId && !locations.some((l) => l.id === state.locationId && l.active)) {
        state.locationId = '';
        setSelectedLocationId('');
      }
      draw();
    } catch (e) {
      clear(root).append(errorState(e, () => { clear(root).append(loadingState()); start(); }));
    }
  }

  const query = (def, extra = {}) => {
    const q = new URLSearchParams(extra);
    if (def.params.includes('range')) { q.set('from', state.from); q.set('to', state.to); }
    if (def.params.includes('month')) { q.set('month', state.month); q.set('months', state.months); }
    if (state.locationId) q.set('locationId', state.locationId);
    return q;
  };

  function draw() {
    clear(root);
    const def = catalog.find((c) => c.id === reportId) ?? catalog[0];
    root.append(h('nav', { class: 'tabs no-print', 'aria-label': 'Informes disponibles' }, catalog.map((c) => h('a', { class: 'tab', href: `#/reports/${c.id}`, 'aria-current': c.id === def.id ? 'page' : null }, c.title))));
    const preview = h('div', { class: 'stack' }, loadingState());
    const csvLink = h('a', { class: 'btn', download: '', href: '#' }, 'Descargar CSV');
    const pdfLink = h('a', { class: 'btn', download: '', href: '#' }, 'Descargar PDF');

    const controls = [];
    const activeLocations = locations.filter((l) => l.active);
    if (activeLocations.length > 1) {
      const locSel = select(
        [{ value: '', label: 'Todos los locales' },
          ...activeLocations.map((l) => ({ value: l.id, label: l.isPrimary ? `${l.name} (principal)` : l.name }))],
        state.locationId,
      );
      locSel.setAttribute('aria-label', 'Local del informe');
      locSel.addEventListener('change', () => {
        state.locationId = locSel.value;
        setSelectedLocationId(state.locationId);
        refresh();
      });
      controls.push(h('label', { class: 'inline-label' }, 'Local', locSel));
    }
    if (def.params.includes('range')) {
      const from = h('input', { class: 'input', type: 'date', value: state.from, 'aria-label': 'Desde' });
      const to = h('input', { class: 'input', type: 'date', value: state.to, 'aria-label': 'Hasta' });
      for (const el of [from, to]) el.addEventListener('change', () => { state.from = from.value; state.to = to.value; refresh(); });
      controls.push(h('label', { class: 'inline-label' }, 'Desde', from), h('label', { class: 'inline-label' }, 'Hasta', to));
    }
    if (def.params.includes('month')) {
      const month = h('input', { class: 'input', type: 'month', value: state.month, 'aria-label': 'Hasta el mes' });
      const months = select([{ value: '3', label: '3 meses' }, { value: '6', label: '6 meses' }, { value: '12', label: '12 meses' }], state.months);
      months.setAttribute('aria-label', 'Número de meses');
      month.addEventListener('change', () => { if (month.value) { state.month = month.value; refresh(); } });
      months.addEventListener('change', () => { state.months = months.value; refresh(); });
      controls.push(h('label', { class: 'inline-label' }, 'Hasta', month), months);
    }
    root.append(
      h('div', { class: 'toolbar no-print' }, h('div', { class: 'toolbar-filters' }, controls.length ? controls : h('span', { class: 'muted' }, def.description)),
        h('div', { class: 'status-line' }, csvLink, pdfLink, h('button', { class: 'btn btn-primary', type: 'button', 'data-ro': '1', onClick: () => window.print() }, 'Imprimir'))),
      preview,
    );
    const scheduledHost = h('div', { class: 'stack no-print' }, loadingState(2));
    root.append(scheduledHost);
    loadScheduled(scheduledHost, () => state.locationId);

    async function refresh() {
      csvLink.setAttribute('href', `/api/reports/${def.id}?${query(def, { format: 'csv' })}`);
      pdfLink.setAttribute('href', `/api/reports/${def.id}?${query(def, { format: 'pdf' })}`);
      clear(preview).append(loadingState());
      try {
        const report = await api.report(def.id, Object.fromEntries(query(def)));
        drawReport(preview, report);
      } catch (e) {
        clear(preview);
        if (e instanceof ApiError && e.status === 400) preview.append(h('div', { class: 'notice warn' }, e.message));
        else preview.append(errorState(e, refresh));
      }
    }
    refresh();
  }

  function drawReport(host, r) {
    clear(host);
    host.append(
      h('div', { class: 'print-head' }, h('div', { class: 'print-brand' }, 'Brandium'), h('div', { class: 'print-meta' }, `Generado el ${dateTime(r.generatedAt)}`)),
      h('div', { class: 'panel report' }, h('div', { class: 'panel-title' }, r.title), h('p', { class: 'panel-sub' }, r.subtitle),
        r.rows.length === 0
          ? emptyState({ title: 'No hay datos para este informe', text: r.locationName ? `No hay datos de ${r.locationName} en este periodo. Prueba con otro local o con «Todos los locales».` : 'Cuando haya información en este periodo aparecerá aquí.' })
          : h('div', { class: 'table-wrap' }, h('table', { class: 'report-table' },
            h('thead', null, h('tr', null, r.columns.map((c) => h('th', { class: ['money', 'pct', 'qty', 'int'].includes(c.type) ? 'r' : '' }, c.label)))),
            h('tbody', null,
              r.rows.map((row) => h('tr', null, r.columns.map((c) => cellEl(c, row[c.key])))),
              r.totals ? h('tr', { class: 'row-total' }, r.columns.map((c) => cellEl(c, r.totals[c.key]))) : null))),
        r.notes.length ? h('ul', { class: 'report-notes' }, r.notes.map((n) => h('li', null, n))) : null),
    );
  }

  function cellEl(c, value) {
    const right = ['money', 'pct', 'qty', 'int'].includes(c.type);
    const neg = c.type === 'money' && value !== null && Number(value) < 0;
    // En la fila de totales una columna de fecha lleva una etiqueta ("Total"), no una fecha.
    const asLabel = c.type === 'date' && typeof value === 'string' && !/^\d{4}-\d{2}-\d{2}$/.test(value);
    const text = value === null || value === undefined || value === '' ? '' : asLabel ? value : FORMATTERS[c.type](value);
    return h('td', { class: `${right ? 'r num' : c.type === 'date' ? 'num' : ''}${neg ? ' neg-text' : ''}` }, text === '' ? h('span', { class: 'muted' }, '—') : text);
  }

  start();
}

// ───── Informes programados ─────
const FREQ_LABEL = { daily: 'Cada día', weekly: 'Cada semana', monthly: 'Cada mes' };
const DOW_LABEL = ['', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado', 'domingo'];
const RUN_LABEL = {
  generated: 'Generado', sent: 'Generado y enviado por correo',
  email_unavailable: 'Generado (sin envío: correo no configurado)', failed: 'Falló',
};

function scheduleText(sc, catalog) {
  const title = catalog.find((c) => c.id === sc.reportId)?.title ?? sc.reportId;
  const when = sc.frequency === 'weekly' ? `los ${DOW_LABEL[sc.dayOfWeek]}`
    : sc.frequency === 'monthly' ? `el día ${sc.dayOfMonth}` : 'cada día';
  const where = sc.locationId ? (sc.locationName ?? 'Local elegido') : 'Todos los locales';
  return `${title} · ${where} · ${sc.format.toUpperCase()} · ${FREQ_LABEL[sc.frequency]} ${when} a las ${sc.timeOfDay} (${sc.timezone})`;
}

async function loadScheduled(host, currentLocationId = () => '') {
  let data;
  try {
    data = await api.scheduledReports();
  } catch (e) {
    clear(host).append(errorState(e, () => loadScheduled(host, currentLocationId)));
    return;
  }
  drawScheduled(host, data, null, currentLocationId);
}

function drawScheduled(host, data, editing, currentLocationId = () => '') {
  clear(host);
  const { catalog, schedules, runs, canManage, emailConfigured } = data;
  host.append(
    h('div', { class: 'panel' },
      h('div', { class: 'panel-title' }, 'Informes programados'),
      h('p', { class: 'panel-sub' },
        'Brandium genera el informe con tus datos reales al vencimiento y lo deja en el historial para descargar. '
        + (emailConfigured
          ? 'Si añades destinatarios, se les envía por correo con el fichero adjunto.'
          : 'El correo aún no está configurado en este servidor: no se envía nada, el informe queda aquí para descargar.')),
      schedules.length === 0
        ? emptyState({ title: 'Sin programaciones', text: canManage ? 'Crea la primera con el formulario de abajo.' : 'El propietario o un administrador puede crearlas.' })
        : h('div', { class: 'table-wrap' }, h('table', { class: 'report-table' },
          h('thead', null, h('tr', null, ['Programación', 'Destinatarios', 'Estado', 'Última', 'Próxima', ''].map((t) => h('th', null, t)))),
          h('tbody', null, schedules.map((sc) => h('tr', null,
            h('td', null, scheduleText(sc, catalog)),
            h('td', null, sc.recipients.length ? sc.recipients.join(', ') : '—'),
            h('td', null, sc.active ? 'Activa' : 'Pausada'),
            h('td', null, sc.lastRunAt ? dateTime(sc.lastRunAt) : '—'),
            h('td', null, sc.active && sc.nextRunAt ? dateTime(sc.nextRunAt) : '—'),
            h('td', null, canManage ? h('div', { class: 'status-line' },
              h('button', { class: 'btn', type: 'button', onClick: () => drawScheduled(host, data, sc, currentLocationId) }, 'Editar'),
              h('button', { class: 'btn', type: 'button', onClick: async () => {
                try { await api.updateSchedule(sc.id, { active: !sc.active }); toast(sc.active ? 'Programación pausada' : 'Programación activada'); loadScheduled(host, currentLocationId); }
                catch (e) { toast(e.message, 'error'); }
              } }, sc.active ? 'Pausar' : 'Activar'),
              h('button', { class: 'btn', type: 'button', onClick: async () => {
                try { await api.runScheduleNow(sc.id); toast('Informe generado'); loadScheduled(host, currentLocationId); }
                catch (e) { toast(e.message, 'error'); }
              } }, 'Generar ahora'),
              h('button', { class: 'btn', type: 'button', onClick: async () => {
                if (!await confirmDialog({ title: 'Eliminar programación', message: 'Se elimina la programación. El historial ya generado se conserva.', confirmLabel: 'Eliminar', danger: true })) return;
                try { await api.deleteSchedule(sc.id); toast('Programación eliminada'); loadScheduled(host, currentLocationId); }
                catch (e) { toast(e.message, 'error'); }
              } }, 'Eliminar'),
            ) : null),
          ))))),
      canManage ? scheduleForm(host, data, editing, currentLocationId) : null,
    ),
    h('div', { class: 'panel' },
      h('div', { class: 'panel-title' }, 'Historial de informes generados'),
      runs.length === 0
        ? emptyState({ title: 'Todavía no se ha generado ninguno', text: 'Al primer vencimiento aparecerá aquí, listo para descargar.' })
        : h('div', { class: 'table-wrap' }, h('table', { class: 'report-table' },
          h('thead', null, h('tr', null, ['Informe', 'Local', 'Generado', 'Estado', ''].map((t) => h('th', null, t)))),
          h('tbody', null, runs.map((r) => h('tr', null,
            h('td', null, `${catalog.find((c) => c.id === r.reportId)?.title ?? r.reportId} · ${r.format.toUpperCase()}`),
            h('td', null, r.locationId ? (r.locationName ?? 'Local elegido') : 'Todos los locales'),
            h('td', null, dateTime(r.generatedAt)),
            h('td', null, RUN_LABEL[r.status] ?? r.status, r.errorMessage ? h('div', { class: 'muted' }, r.errorMessage) : null),
            h('td', null, r.status === 'failed' ? null
              : h('a', { class: 'btn', download: '', href: `/api/reports/runs/${r.id}/download` }, 'Descargar')),
          ))))),
    ),
  );
}

function scheduleForm(host, data, editing, currentLocationId = () => '') {
  const sc = editing ?? {};
  const allLocations = data.locations ?? [];
  const locationOptions = [{ value: '', label: 'Todos los locales' },
    ...allLocations
      .filter((l) => l.active || l.id === sc.locationId)
      .map((l) => ({
        value: l.id,
        label: `${l.name}${l.isPrimary ? ' (principal)' : ''}${l.active ? '' : ' (desactivado)'}`,
      }))];
  const fields = {
    reportId: field({ label: 'Informe', control: select(data.catalog.map((c) => ({ value: c.id, label: c.title })), sc.reportId ?? data.catalog[0].id) }),
    format: field({ label: 'Formato', control: select([{ value: 'csv', label: 'CSV (Excel)' }, { value: 'pdf', label: 'PDF' }], sc.format ?? 'csv') }),
    frequency: field({ label: 'Frecuencia', control: select([
      { value: 'daily', label: 'Diaria' }, { value: 'weekly', label: 'Semanal' }, { value: 'monthly', label: 'Mensual' },
    ], sc.frequency ?? 'weekly') }),
    dayOfWeek: field({ label: 'Día de la semana', control: select(DOW_LABEL.slice(1).map((label, i) => ({ value: String(i + 1), label })), String(sc.dayOfWeek ?? 1)) }),
    dayOfMonth: field({ label: 'Día del mes (1-28)', control: textInput(String(sc.dayOfMonth ?? 1), { inputmode: 'numeric' }) }),
    timeOfDay: field({ label: 'Hora', control: h('input', { class: 'input', type: 'time', value: sc.timeOfDay ?? '08:00' }) }),
    locationId: field({
      label: 'Local',
      hint: 'Un local concreto o todos. Si el local se desactiva, se sigue generando su informe histórico.',
      control: select(locationOptions, editing ? (sc.locationId ?? '') : (currentLocationId() || '')),
    }),
    recipients: field({
      label: 'Destinatarios (opcional)', span2: true,
      hint: data.emailConfigured ? 'Correos separados por comas. Recibirán el informe adjunto.' : 'Sin correo configurado no se enviará nada; quedará para descargar.',
      control: textInput((sc.recipients ?? []).join(', '), { placeholder: 'gestoria@ejemplo.es' }),
    }),
  };
  const sync = () => {
    fields.dayOfWeek.el.hidden = fields.frequency.control.value !== 'weekly';
    fields.dayOfMonth.el.hidden = fields.frequency.control.value !== 'monthly';
  };
  fields.frequency.control.addEventListener('change', sync);
  sync();
  const submit = h('button', { class: 'btn btn-primary', type: 'submit' }, editing ? 'Guardar cambios' : 'Crear programación');
  const form = h('form', { class: 'form-grid' },
    Object.values(fields).map((f) => f.el),
    h('div', { class: 'status-line' }, submit,
      editing ? h('button', { class: 'btn', type: 'button', onClick: () => drawScheduled(host, data, null, currentLocationId) }, 'Cancelar') : null),
  );
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    submit.disabled = true;
    const body = {
      reportId: fields.reportId.control.value,
      format: fields.format.control.value,
      frequency: fields.frequency.control.value,
      dayOfWeek: Number(fields.dayOfWeek.control.value),
      dayOfMonth: Number(fields.dayOfMonth.control.value),
      timeOfDay: fields.timeOfDay.control.value,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Europe/Madrid',
      recipients: fields.recipients.control.value,
      locationId: fields.locationId.control.value || null,
      active: editing ? editing.active : true,
    };
    try {
      if (editing) await api.updateSchedule(editing.id, body);
      else await api.createSchedule(body);
      toast(editing ? 'Programación guardada' : 'Programación creada');
      loadScheduled(host, currentLocationId);
    } catch (e) {
      submit.disabled = false;
      if (!(e instanceof ApiError) || !applyErrors(fields, e.fields ?? {})) toast(e.message, 'error');
    }
  });
  return h('div', { class: 'stack' }, h('div', { class: 'panel-title' }, editing ? 'Editar programación' : 'Nueva programación'), form);
}
