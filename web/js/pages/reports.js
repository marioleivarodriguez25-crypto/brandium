// Informes: vista previa en pantalla, descarga CSV (Excel) y versión imprimible (Guardar como PDF).
import { api, ApiError } from '../api.js';
import { h, clear, money, pct, qty, dateOnly, dateTime, todayYmd } from '../dom.js';
import { select } from '../forms.js';
import { emptyState, errorState, loadingState } from '../ui.js';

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
  const state = { ...monthBounds(today), month: today.slice(0, 7), months: '6' };
  let catalog = [];

  async function start() {
    try {
      catalog = await api.reportsCatalog();
      draw();
    } catch (e) {
      clear(root).append(errorState(e, () => { clear(root).append(loadingState()); start(); }));
    }
  }

  const query = (def, extra = {}) => {
    const q = new URLSearchParams(extra);
    if (def.params.includes('range')) { q.set('from', state.from); q.set('to', state.to); }
    if (def.params.includes('month')) { q.set('month', state.month); q.set('months', state.months); }
    return q;
  };

  function draw() {
    clear(root);
    const def = catalog.find((c) => c.id === reportId) ?? catalog[0];
    root.append(h('nav', { class: 'tabs no-print', 'aria-label': 'Informes disponibles' }, catalog.map((c) => h('a', { class: 'tab', href: `#/reports/${c.id}`, 'aria-current': c.id === def.id ? 'page' : null }, c.title))));
    const preview = h('div', { class: 'stack' }, loadingState());
    const csvLink = h('a', { class: 'btn', download: '', href: '#' }, 'Descargar CSV');

    const controls = [];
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
        h('div', { class: 'status-line' }, csvLink, h('button', { class: 'btn btn-primary', type: 'button', 'data-ro': '1', onClick: () => window.print() }, 'Imprimir / Guardar PDF'))),
      preview,
    );

    async function refresh() {
      csvLink.setAttribute('href', `/api/reports/${def.id}?${query(def, { format: 'csv' })}`);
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
          ? emptyState({ title: 'No hay datos para este informe', text: 'Cuando haya información en este periodo aparecerá aquí.' })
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
