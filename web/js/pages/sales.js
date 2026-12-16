// Ventas (Brandium Sales): registro manual, importación del TPV (CSV/XLSX con
// vista previa) y rentabilidad por plato con coste histórico (snapshot).
// El margen es BRUTO estimado (base imponible − materia prima estimada),
// nunca beneficio neto. El IVA va siempre separado. El empleado consulta;
// registrar/editar/vincular/importar exige gestor en adelante (403 si no).
import { api, ApiError } from '../api.js';
import { h, clear, icon, money, pct, qty, dateOnly, dateTime, todayYmd } from '../dom.js';
import { field, textInput, decimalInput, select, norm, applyErrors } from '../forms.js';
import { barChart, confirmDialog, emptyState, errorState, kpi, loadingState, openDialog, toast } from '../ui.js';
import { canTenant, session } from '../session.js';

const KIND_LABELS = { sale: 'Venta', return: 'Devolución' };
const SOURCE_LABELS = { manual: 'Manual', csv: 'CSV', xlsx: 'Excel' };
const HISTORY_LABELS = { create: 'Registrada', update: 'Editada', delete: 'Eliminada', import: 'Importada', link: 'Vinculada a receta' };
const VAT_RATES = ['0', '4', '10', '21'];
const REPORT_TYPES = [
  { type: 'sales', label: 'Ventas del periodo' },
  { type: 'products', label: 'Rentabilidad por plato' },
  { type: 'evolution', label: 'Evolución de ingresos' },
  { type: 'contribution', label: 'Contribución al margen' },
  { type: 'low-performance', label: 'Bajo rendimiento' },
];
const CLASSIFICATIONS = [
  { key: 'bestSellers', title: 'Más vendidos', metric: (e) => `${qty(e.netUnits)} uds netas` },
  { key: 'mostProfitablePerUnit', title: 'Más rentables por unidad', metric: (e) => `${money(e.marginPerUnit)} de margen/ud` },
  { key: 'highestContribution', title: 'Mayor contribución al margen', metric: (e) => `${money(e.grossMargin)} de margen estimado` },
  { key: 'lowestPerformance', title: 'Menor rendimiento', metric: (e) => `${money(e.grossMargin)} de margen estimado` },
  { key: 'highVolumeLowMargin', title: 'Muchas ventas, poco margen', metric: (e) => `${qty(e.netUnits)} uds · margen ${pct(e.grossMarginPct)}` },
  { key: 'lowVolume', title: 'Poco volumen', metric: (e) => `${qty(e.netUnits)} uds netas` },
];
const MAX_PREVIEW_ROWS = 200;

const dec = (v) => (v === null || v === undefined ? '' : String(v).replace('.', ','));
const signed = (fmt, v) => (v === null || v === undefined ? '—' : (Number(v) > 0 ? `+${fmt(v)}` : fmt(v)));
const normalizeName = (s) => String(s ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

function monthRange(offsetMonths) {
  const now = new Date();
  const first = new Date(now.getFullYear(), now.getMonth() + offsetMonths, 1);
  const last = new Date(now.getFullYear(), now.getMonth() + offsetMonths + 1, 0);
  const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return { from: ymd(first), to: offsetMonths === 0 ? todayYmd() : ymd(last) };
}

function lastDaysRange(days) {
  const end = new Date();
  const start = new Date(end.getFullYear(), end.getMonth(), end.getDate() - (days - 1));
  const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return { from: ymd(start), to: ymd(end) };
}

function periodLabel(period, groupBy) {
  if (groupBy === 'month') {
    const [y, m] = period.split('-').map(Number);
    return new Date(y, m - 1, 1).toLocaleDateString('es-ES', { month: 'short', year: 'numeric' });
  }
  return groupBy === 'week' ? `Sem. del ${dateOnly(period)}` : dateOnly(period);
}

/** Nota de comparativa con el periodo anterior equivalente (mismos días). */
function deltaNote(delta, fmt, { invert = false, points = false } = {}) {
  if (!delta || (delta.absolute === null && delta.pct === null)) return 'Sin comparativa: falta dato en algún periodo';
  const up = Number(delta.absolute) > 0;
  const flat = Number(delta.absolute) === 0;
  const arrow = flat ? '→' : up ? '▲' : '▼';
  const abs = points ? `${signed((v) => `${dec(Number(v).toFixed(1))} puntos`, delta.absolute)}` : signed(fmt, delta.absolute);
  const rel = delta.pct === null ? '' : ` (${signed(pct, delta.pct)})`;
  void invert;
  return `${arrow} ${abs}${rel} vs periodo anterior`;
}

export function mount(container) {
  const writable = canTenant('manager');
  container.append(
    h('div', { class: 'page-head' },
      h('div', null,
        h('div', { class: 'eyebrow' }, 'Brandium Sales'),
        h('h1', { class: 'page-title' }, 'Ventas y rentabilidad por plato'),
        h('p', { class: 'page-sub' },
          'Registra ventas a mano o importa el fichero de tu TPV. Cada venta vinculada a una receta congela su coste de ingredientes: ',
          'el margen que ves es bruto estimado, nunca beneficio neto.'))),
  );
  const root = h('div', { class: 'stack' }, loadingState(3));
  container.append(root);

  const state = { ...monthRange(0), groupBy: 'day' };
  let data = null; // { summary, products, sales, count, pendingCount, recipes, mappings }
  let loadSeq = 0;
  const recordFilter = { q: '', pendingOnly: false };
  // Estado de importación: sobrevive a las recargas del periodo.
  const imp = { payload: null, filename: '', preview: null, chosen: new Map(), error: null, result: null, busy: false };

  async function load() {
    const seq = ++loadSeq;
    clear(root).append(loadingState(3));
    if (!state.from || !state.to || state.from > state.to) {
      clear(root).append(h('div', { class: 'notice warn', role: 'alert' }, 'Elige un periodo válido: la fecha inicial no puede ser posterior a la final.'));
      root.prepend(toolbar());
      return;
    }
    try {
      const params = { from: state.from, to: state.to, groupBy: state.groupBy };
      const [summary, products, sales, recipes, mappings] = await Promise.all([
        api.salesSummary(params),
        api.salesProducts(params),
        api.sales({ from: state.from, to: state.to, limit: 5000 }),
        api.recipes(),
        api.salesMappings(),
      ]);
      if (seq !== loadSeq) return;
      data = {
        summary, products,
        sales: sales.sales ?? [], count: sales.count ?? 0, pendingCount: sales.pendingCount ?? 0,
        recipes: [...recipes].sort((a, b) => a.name.localeCompare(b.name, 'es')),
        mappings: mappings.mappings ?? [],
      };
      draw();
    } catch (e) {
      if (seq !== loadSeq) return;
      clear(root).append(toolbar(), errorState(e, load));
    }
  }

  function toolbar() {
    const from = h('input', { class: 'input', type: 'date', value: state.from, max: todayYmd(), 'aria-label': 'Desde' });
    const to = h('input', { class: 'input', type: 'date', value: state.to, max: todayYmd(), 'aria-label': 'Hasta' });
    for (const el of [from, to]) {
      el.addEventListener('change', () => { state.from = from.value; state.to = to.value; load(); });
    }
    const groupBy = select([
      { value: 'day', label: 'Evolución diaria' },
      { value: 'week', label: 'Evolución semanal' },
      { value: 'month', label: 'Evolución mensual' },
    ], state.groupBy);
    groupBy.setAttribute('aria-label', 'Agrupación de la evolución');
    groupBy.addEventListener('change', () => { state.groupBy = groupBy.value; load(); });
    const shortcut = (label, range) => h('button', {
      class: 'btn btn-sm btn-ghost', type: 'button',
      onClick: () => { Object.assign(state, range()); load(); },
    }, label);
    return h('div', { class: 'toolbar no-print' },
      h('div', { class: 'toolbar-filters' },
        h('label', { class: 'inline-label' }, 'Desde', from),
        h('label', { class: 'inline-label' }, 'Hasta', to),
        groupBy,
        shortcut('Mes actual', () => monthRange(0)),
        shortcut('Mes anterior', () => monthRange(-1)),
        shortcut('Últimos 30 días', () => lastDaysRange(30))),
      writable
        ? h('button', { class: 'btn btn-primary', type: 'button', onClick: () => openSaleForm(null) }, icon('plus', { size: 16, cls: '' }), 'Registrar venta')
        : null);
  }

  function draw() {
    clear(root);
    root.append(toolbar());
    if (!writable) {
      root.append(h('div', { class: 'notice' },
        'Tu rol en esta empresa es de solo lectura en Ventas: puedes consultar el análisis, el historial y descargar plantillas e informes. ',
        'Registrar, editar, vincular e importar requiere rol de gestor o superior.'));
    }
    const { summary } = data;
    for (const w of summary.warnings ?? []) root.append(h('div', { class: 'notice warn', role: 'alert' }, w));
    if (summary.totals.records === 0) {
      root.append(emptyState({
        title: 'Sin ventas en este periodo',
        text: 'Registra la primera venta a mano o importa el fichero CSV/Excel de tu TPV. Al vincular cada plato a su receta de Kitchen verás coste y margen estimado.',
        actions: writable ? [
          h('button', { class: 'btn btn-primary', type: 'button', onClick: () => openSaleForm(null) }, 'Registrar venta'),
          h('a', { class: 'btn', href: '#sales-import', onClick: (e) => { e.preventDefault(); document.getElementById('sales-import')?.scrollIntoView({ behavior: 'smooth' }); } }, 'Importar del TPV'),
        ] : [],
      }));
    } else {
      root.append(kpiGrid(), evolutionPanel(), productsPanel(), classificationsPanel());
    }
    root.append(recordsPanel(), importPanel(), reportsPanel());
    root.append(h('section', { class: 'panel' },
      h('h2', { class: 'panel-title' }, 'Cómo leer estas cifras'),
      h('ul', { class: 'report-notes' }, (summary.notes ?? []).map((n) => h('li', null, n)))));
  }

  function kpiGrid() {
    const t = data.summary.totals;
    const d = data.summary.deltas;
    const marginTone = t.grossMargin === null ? undefined : Number(t.grossMargin) < 0 ? 'bad' : 'good';
    return h('div', { class: 'grid grid-kpi' },
      kpi({ label: 'Facturación bruta (con IVA)', value: money(t.grossRevenue), note: deltaNote(d.grossRevenue, money) }),
      kpi({ label: 'Base imponible (sin IVA)', value: money(t.netBase), note: deltaNote(d.netBase, money) }),
      kpi({ label: 'IVA repercutido', value: money(t.vatAmount), note: deltaNote(d.vatAmount, money) }),
      kpi({ label: 'Unidades netas', value: qty(t.netUnits), note: `${qty(t.unitsSold)} vendidas · ${qty(t.unitsReturned)} devueltas. ${deltaNote(d.netUnits, qty)}` }),
      kpi({ label: 'Precio medio bruto', value: money(t.averagePriceGross), note: deltaNote(d.averagePriceGross, money) }),
      kpi({ label: 'Coste estimado de ingredientes', value: money(t.estimatedCost), note: t.estimatedCost === null ? 'Sin registros vinculados con coste' : deltaNote(d.estimatedCost, money, { invert: true }) }),
      kpi({ label: 'Margen bruto estimado', value: money(t.grossMargin), tone: marginTone, note: t.grossMargin === null ? 'Vincula ventas a recetas para calcularlo' : deltaNote(d.grossMargin, money) }),
      kpi({ label: 'Margen bruto estimado %', value: pct(t.grossMarginPct), tone: marginTone, note: `Sobre la base de registros con coste. ${deltaNote(d.grossMarginPct, pct, { points: true })}` }));
  }

  function evolutionPanel() {
    const { summary } = data;
    const buckets = summary.evolution ?? [];
    const groupBy = summary.groupBy;
    return h('section', { class: 'panel' },
      h('h2', { class: 'panel-title' }, 'Evolución de ingresos'),
      h('p', { class: 'panel-sub' },
        `Facturación bruta por ${groupBy === 'day' ? 'día' : groupBy === 'week' ? 'semana (desde el lunes)' : 'mes'}, del ${dateOnly(summary.period.from)} al ${dateOnly(summary.period.to)}. `,
        `Comparativa: periodo anterior equivalente, del ${dateOnly(summary.previousPeriod.from)} al ${dateOnly(summary.previousPeriod.to)}.`),
      barChart(buckets.map((b) => ({
        label: periodLabel(b.period, groupBy),
        value: Math.max(0, Number(b.grossRevenue)),
        valueText: money(b.grossRevenue),
      }))),
      h('div', { class: 'table-wrap' }, h('table', null,
        h('thead', null, h('tr', null,
          ['Periodo', 'Uds netas', 'Bruto', 'Base', 'IVA', 'Coste estimado', 'Margen estimado', 'Margen %', 'Sin vincular']
            .map((x, i) => h('th', { class: i > 0 ? 'r' : '' }, x)))),
        h('tbody', null, buckets.map((b) => h('tr', null,
          h('td', { class: 'num' }, periodLabel(b.period, groupBy)),
          h('td', { class: 'r num' }, qty(b.netUnits)),
          h('td', { class: 'r num' }, money(b.grossRevenue)),
          h('td', { class: 'r num' }, money(b.netBase)),
          h('td', { class: 'r num muted' }, money(b.vatAmount)),
          h('td', { class: 'r num' }, money(b.estimatedCost)),
          h('td', { class: `r num${b.grossMargin !== null && Number(b.grossMargin) < 0 ? ' neg-text' : ''}` }, money(b.grossMargin)),
          h('td', { class: 'r num' }, pct(b.grossMarginPct)),
          h('td', { class: 'r num' }, b.unlinkedRecords > 0 ? h('span', { class: 'badge warn' }, String(b.unlinkedRecords)) : '0')))))));
  }

  function productsPanel() {
    const products = data.products.products ?? [];
    return h('section', { class: 'panel' },
      h('h2', { class: 'panel-title' }, 'Rentabilidad por plato'),
      h('p', { class: 'panel-sub' },
        'Ordenado por base imponible. Coste y margen son estimados con el coste histórico congelado en cada venta; ',
        'los productos pendientes de vincular no tienen coste ni margen (no se inventa un cero).'),
      products.length === 0
        ? h('div', { class: 'notice' }, 'No hay productos con ventas en el periodo.')
        : h('div', { class: 'table-wrap' }, h('table', null,
          h('thead', null, h('tr', null,
            ['Plato / producto', 'Uds netas', 'Ingresos brutos', 'Base', 'Precio medio', 'Coste estimado', 'Margen estimado', 'Margen %', 'Margen/ud', 'Contribución']
              .map((x, i) => h('th', { class: i > 0 ? 'r' : '' }, x)))),
          h('tbody', null, products.map((p) => h('tr', null,
            h('td', null,
              h('span', { class: 'name-cell' }, p.productName),
              p.pendingLink ? h('span', { class: 'sub' }, h('span', { class: 'badge warn' }, 'Pendiente de vincular')) : null),
            h('td', { class: 'r num' }, qty(p.netUnits)),
            h('td', { class: 'r num' }, money(p.grossRevenue)),
            h('td', { class: 'r num' }, money(p.netBase)),
            h('td', { class: 'r num' }, money(p.averagePriceGross)),
            h('td', { class: 'r num' }, money(p.estimatedCost)),
            h('td', { class: `r num${p.grossMargin !== null && Number(p.grossMargin) < 0 ? ' neg-text' : ''}` }, money(p.grossMargin)),
            h('td', { class: 'r num' }, pct(p.grossMarginPct)),
            h('td', { class: 'r num' }, money(p.marginPerUnit)),
            h('td', { class: 'r num' }, pct(p.contributionPct))))))));
  }

  function classificationsPanel() {
    const c = data.products.classifications ?? {};
    const rules = data.products.classificationRules ?? {};
    return h('section', { class: 'panel' },
      h('h2', { class: 'panel-title' }, 'Clasificaciones del periodo'),
      h('p', { class: 'panel-sub' }, 'Reglas fijas y transparentes sobre los datos del periodo; sin ventas o sin coste, la lista queda vacía en vez de inventar un ranking.'),
      h('div', { class: 'grid grid-2' }, CLASSIFICATIONS.map(({ key, title, metric }) => {
        const entries = c[key] ?? [];
        return h('div', { class: 'panel' },
          h('h3', { class: 'panel-title' }, title),
          rules[key] ? h('p', { class: 'panel-sub' }, rules[key]) : null,
          entries.length === 0
            ? h('p', { class: 'muted' }, 'Sin datos suficientes en este periodo.')
            : h('ol', { class: 'help-steps' }, entries.map((e) => h('li', null,
              h('strong', null, e.productName), ` — ${metric(e)}`,
              e.recipeId === null ? ' (pendiente de vincular)' : ''))));
      })));
  }

  // ───── Registros del periodo ─────

  function recordsPanel() {
    const host = h('div', { class: 'stack' });
    const search = h('input', { class: 'input', type: 'search', placeholder: 'Buscar producto', 'aria-label': 'Buscar producto', value: recordFilter.q });
    let timer = null;
    search.addEventListener('input', () => {
      clearTimeout(timer);
      timer = setTimeout(() => { recordFilter.q = search.value.trim(); drawRecords(host); }, 250);
    });
    const pending = h('input', { type: 'checkbox', checked: recordFilter.pendingOnly ? true : null });
    pending.addEventListener('change', () => { recordFilter.pendingOnly = pending.checked; drawRecords(host); });
    const panel = h('section', { class: 'panel' },
      h('h2', { class: 'panel-title' }, 'Registros del periodo'),
      h('p', { class: 'panel-sub' },
        `${data.count} registro(s) entre el ${dateOnly(state.from)} y el ${dateOnly(state.to)}`,
        data.pendingCount > 0 ? ` · ${data.pendingCount} pendiente(s) de vincular a una receta` : ' · todos vinculados',
        data.count > data.sales.length ? `. Se muestran los ${data.sales.length} más recientes: acota el periodo para ver el resto.` : '.'),
      h('div', { class: 'toolbar no-print' },
        h('div', { class: 'toolbar-filters' }, search,
          h('label', { class: 'chk' }, pending, 'Solo pendientes de vincular')),
        writable
          ? h('button', { class: 'btn btn-primary', type: 'button', onClick: () => openSaleForm(null) }, icon('plus', { size: 16, cls: '' }), 'Registrar venta')
          : null),
      host);
    drawRecords(host);
    return panel;
  }

  function drawRecords(host) {
    clear(host);
    const q = normalizeName(recordFilter.q);
    const rows = data.sales.filter((s) =>
      (!recordFilter.pendingOnly || s.pendingLink)
      && (!q || normalizeName(s.productName).includes(q)));
    if (rows.length === 0) {
      host.append(h('div', { class: 'notice' },
        data.sales.length === 0
          ? 'Todavía no hay registros en este periodo.'
          : 'Ningún registro coincide con el filtro.'));
      return;
    }
    host.append(h('div', { class: 'table-wrap' }, h('table', null,
      h('thead', null, h('tr', null,
        ['Fecha', 'Producto', 'Uds', 'Precio bruto', 'Bruto', 'Base', 'Coste estimado', 'Margen estimado', '']
          .map((x, i) => h('th', { class: i >= 2 && i <= 7 ? 'r' : '' }, x)))),
      h('tbody', null, rows.map((s) => h('tr', null,
        h('td', { class: 'num' }, dateOnly(s.date)),
        h('td', null,
          h('span', { class: 'name-cell' }, s.productName),
          h('span', { class: 'sub' },
            h('span', { class: `badge ${s.kind === 'return' ? 'warn' : 'good'}` }, KIND_LABELS[s.kind] ?? s.kind),
            ' ', SOURCE_LABELS[s.source] ?? s.source,
            s.pendingLink ? h('span', null, ' ', h('span', { class: 'badge warn' }, 'Pendiente')) : null,
            s.externalId ? ` · id ${s.externalId}` : '')),
        h('td', { class: 'r num' }, qty(s.amounts.signedQuantity)),
        h('td', { class: 'r num' }, money(s.unitPriceGross),
          Number(s.discountPct) > 0 ? h('span', { class: 'sub' }, `dto. ${pct(s.discountPct)}`) : null),
        h('td', { class: 'r num' }, money(s.amounts.gross)),
        h('td', { class: 'r num' }, money(s.amounts.netBase)),
        h('td', { class: 'r num' }, money(s.amounts.estimatedCost)),
        h('td', { class: `r num${s.amounts.grossMargin !== null && Number(s.amounts.grossMargin) < 0 ? ' neg-text' : ''}` },
          money(s.amounts.grossMargin),
          s.amounts.grossMarginPct !== null ? h('span', { class: 'sub' }, pct(s.amounts.grossMarginPct)) : null),
        h('td', null, h('div', { class: 'row-actions' },
          writable && s.pendingLink
            ? h('button', { class: 'btn btn-sm', type: 'button', onClick: () => openLinkDialog(s) }, 'Vincular')
            : null,
          h('button', { class: 'btn btn-sm btn-ghost', type: 'button', onClick: () => openHistoryDialog(s) }, 'Historial'),
          writable
            ? h('button', { class: 'btn btn-sm btn-ghost', type: 'button', 'aria-label': `Editar ${s.productName}`, onClick: () => openSaleForm(s) }, icon('edit', { size: 16, cls: '' }))
            : null,
          writable
            ? h('button', { class: 'btn btn-sm btn-ghost', type: 'button', 'aria-label': `Eliminar ${s.productName}`, onClick: () => removeSale(s) }, icon('trash', { size: 16, cls: '' }))
            : null))))))));
  }

  async function removeSale(s) {
    const ok = await confirmDialog({
      title: 'Eliminar registro',
      message: `¿Eliminar ${s.kind === 'return' ? 'la devolución' : 'la venta'} de ${qty(s.quantity)} uds de «${s.productName}» del ${dateOnly(s.date)} (${money(s.amounts.gross)} brutos)? Dejará de contar en el análisis; el historial conservará la trazabilidad.`,
      confirmLabel: 'Eliminar',
      danger: true,
    });
    if (!ok) return;
    try {
      await api.deleteSale(s.id);
      toast('Registro eliminado');
      load();
    } catch (e) {
      toast(e.message, 'error');
    }
  }

  function recipeOptions(includeFreeLabel) {
    return [
      ...(includeFreeLabel ? [{ value: '', label: includeFreeLabel }] : []),
      ...data.recipes.map((r) => ({ value: r.id, label: r.name })),
    ];
  }

  function openSaleForm(existing) {
    const v = existing ?? {
      date: todayYmd(), kind: 'sale', recipeId: null, productName: '', quantity: '1',
      unitPriceGross: '', vatRatePct: session.settings.defaultVatPct ?? '10',
      discountPct: '0', externalId: null, notes: '',
    };
    const vatOptions = [...new Set([...VAT_RATES, String(v.vatRatePct)])]
      .sort((a, b) => Number(a) - Number(b))
      .map((r) => ({ value: r, label: `${r} %` }));
    const recipeSel = select(recipeOptions('Producto libre (pendiente de vincular)'), v.recipeId ?? '');
    const nameInput = textInput(existing ? v.productName : '', { maxlength: '160', placeholder: 'Nombre del producto tal como se vendió' });
    const priceInput = decimalInput(dec(v.unitPriceGross), { placeholder: '0,00' });
    const vatSel = select(vatOptions, String(v.vatRatePct));
    let lastRecipeName = data.recipes.find((r) => r.id === v.recipeId)?.name ?? null;
    recipeSel.addEventListener('change', () => {
      const recipe = data.recipes.find((r) => r.id === recipeSel.value);
      if (!recipe) { lastRecipeName = null; return; }
      // Propuesta desde Kitchen: PVP e IVA de la receta (editable antes de guardar).
      if (!existing || priceInput.value.trim() === '') {
        if (recipe.sellingPriceGross !== null) priceInput.value = dec(recipe.sellingPriceGross);
      }
      vatSel.value = String(recipe.vatRatePct);
      if (nameInput.value.trim() === '' || nameInput.value.trim() === lastRecipeName) nameInput.value = recipe.name;
      lastRecipeName = recipe.name;
    });
    const f = {
      date: field({ label: 'Fecha', hint: 'Hoy o una fecha pasada; nunca futura.', control: h('input', { class: 'input', type: 'date', value: v.date, max: todayYmd() }) }),
      kind: field({ label: 'Tipo', control: select([{ value: 'sale', label: 'Venta' }, { value: 'return', label: 'Devolución' }], v.kind) }),
      recipeId: field({
        label: 'Plato de Kitchen',
        hint: data.recipes.length === 0
          ? 'Aún no hay recetas: guarda como producto libre y vincúlalo cuando crees la receta.'
          : 'Al vincular, el coste por ración vigente queda congelado en este registro (coste histórico). Sin receta queda pendiente, sin coste ni margen.',
        control: recipeSel, span2: true,
      }),
      productName: field({ label: 'Producto', hint: 'Obligatorio si no eliges receta. Con receta puedes dejar el nombre del plato.', control: nameInput, span2: true }),
      quantity: field({ label: 'Unidades', control: decimalInput(dec(v.quantity), { placeholder: '1' }) }),
      unitPriceGross: field({ label: 'Precio bruto unitario (con IVA)', control: priceInput, addon: '€' }),
      vatRatePct: field({ label: 'IVA', control: vatSel }),
      discountPct: field({ label: 'Descuento', control: decimalInput(dec(v.discountPct), { placeholder: '0' }), addon: '%' }),
      externalId: field({ label: 'Id externo (opcional)', hint: 'Id del TPV: si se repite, Brandium avisa de duplicado.', control: textInput(v.externalId ?? '', { maxlength: '120' }) }),
      notes: field({ label: 'Notas (opcional)', control: textInput(v.notes ?? '', { maxlength: '1000' }) }),
    };
    const form = h('form', { id: 'sale-form', novalidate: true },
      h('div', { class: 'form-grid' }, Object.values(f).map((x) => x.el)),
      existing
        ? h('p', { class: 'muted help-text' }, 'Editar fecha, unidades o precio conserva el coste histórico congelado; solo se recaptura si cambias la receta vinculada.')
        : null);
    const save = h('button', { class: 'btn btn-primary', type: 'submit', form: 'sale-form' }, existing ? 'Guardar cambios' : 'Registrar');
    const { close } = openDialog({
      title: existing ? 'Editar registro' : 'Registrar venta',
      body: form,
      footer: [h('button', { class: 'btn', type: 'button', onClick: () => close() }, 'Cancelar'), save],
    });
    f.quantity.control.focus();
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const body = {
        date: f.date.control.value,
        kind: f.kind.control.value,
        recipeId: recipeSel.value || null,
        productName: nameInput.value.trim(),
        quantity: norm(f.quantity.control.value),
        unitPriceGross: norm(priceInput.value),
        vatRatePct: vatSel.value,
        discountPct: norm(f.discountPct.control.value) || '0',
        externalId: f.externalId.control.value.trim() || null,
        notes: f.notes.control.value.trim(),
      };
      applyErrors(f, {});
      save.disabled = true;
      try {
        if (existing) await api.updateSale(existing.id, body);
        else await api.createSale(body);
        close();
        toast(existing ? 'Registro actualizado' : (body.recipeId ? 'Venta registrada y vinculada' : 'Venta registrada como pendiente de vincular'));
        load();
      } catch (err) {
        save.disabled = false;
        if (err instanceof ApiError && Object.keys(err.fields).length) {
          applyErrors(f, err.fields);
          form.querySelector('.invalid')?.focus();
        } else toast(err.message, 'error');
      }
    });
  }

  function openLinkDialog(s) {
    if (data.recipes.length === 0) {
      toast('Todavía no hay recetas en Kitchen: crea primero el plato y luego vincúlalo.', 'error');
      return;
    }
    const recipeSel = select(recipeOptions('Elige la receta…'), '');
    const f = field({
      label: 'Receta de Kitchen',
      hint: 'Se congela el coste por ración vigente ahora y se guarda la correspondencia nombre → receta para futuras importaciones del TPV.',
      control: recipeSel,
    });
    const form = h('form', { id: 'sale-link-form', novalidate: true },
      h('p', { class: 'muted help-text' }, `«${s.productName}» · ${dateOnly(s.date)} · ${qty(s.quantity)} uds · ${money(s.amounts.gross)} brutos. Hasta ahora cuenta en facturación, pero no en coste ni margen.`),
      f.el);
    const save = h('button', { class: 'btn btn-primary', type: 'submit', form: 'sale-link-form' }, 'Vincular');
    const { close } = openDialog({
      title: 'Vincular a una receta',
      body: form,
      footer: [h('button', { class: 'btn', type: 'button', onClick: () => close() }, 'Cancelar'), save],
    });
    recipeSel.focus();
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (!recipeSel.value) { f.setError('Elige la receta'); return; }
      save.disabled = true;
      try {
        await api.linkSale(s.id, recipeSel.value);
        close();
        toast('Registro vinculado: ya cuenta en coste y margen estimado');
        load();
      } catch (err) {
        save.disabled = false;
        if (err instanceof ApiError && err.fields.recipeId) f.setError(err.fields.recipeId);
        else toast(err.message, 'error');
      }
    });
  }

  async function openHistoryDialog(s) {
    const body = h('div', { class: 'stack' }, loadingState(2));
    openDialog({ title: `Historial · ${s.productName}`, body, footer: null });
    try {
      const entries = await api.saleHistory(s.id);
      clear(body);
      if (!entries.length) {
        body.append(h('p', { class: 'muted' }, 'Sin movimientos registrados.'));
        return;
      }
      const recipeName = (id) => data.recipes.find((r) => r.id === id)?.name ?? (id ? 'receta vinculada' : 'sin vincular');
      const diff = (before, after) => {
        if (!before || !after) return null;
        const parts = [];
        const cmp = (label, a, b) => { if (String(a ?? '') !== String(b ?? '')) parts.push(`${label}: ${a ?? '—'} → ${b ?? '—'}`); };
        cmp('Fecha', dateOnly(before.date), dateOnly(after.date));
        cmp('Producto', before.productName, after.productName);
        cmp('Tipo', KIND_LABELS[before.kind], KIND_LABELS[after.kind]);
        cmp('Unidades', qty(before.quantity), qty(after.quantity));
        cmp('Precio bruto', money(before.unitPriceGross), money(after.unitPriceGross));
        cmp('Descuento', pct(before.discountPct), pct(after.discountPct));
        cmp('IVA', pct(before.vatRatePct), pct(after.vatRatePct));
        cmp('Receta', recipeName(before.recipeId), recipeName(after.recipeId));
        cmp('Coste/ración congelado', money(before.costPerServingSnapshot), money(after.costPerServingSnapshot));
        return parts.length ? parts.join(' · ') : 'Sin cambios en los campos principales';
      };
      body.append(h('ul', { class: 'help-steps' }, entries.map((e) => h('li', null,
        h('strong', null, HISTORY_LABELS[e.action] ?? e.action),
        ` · ${dateTime(e.createdAt)}`,
        diff(e.before, e.after) ? h('span', { class: 'sub' }, diff(e.before, e.after)) : null))));
    } catch (e) {
      clear(body).append(errorState(e, () => openHistoryDialog(s)));
    }
  }

  // ───── Importación del TPV ─────

  let impHost = null;

  function importPanel() {
    impHost = h('div', { class: 'stack' });
    const panel = h('section', { class: 'panel', id: 'sales-import' },
      h('h2', { class: 'panel-title' }, 'Importar ventas del TPV'),
      h('p', { class: 'panel-sub' },
        'Descarga la plantilla, rellénala o exporta de tu TPV con las mismas columnas y sube el fichero CSV o Excel (.xlsx). ',
        'Primero verás una vista previa con errores, duplicados y productos pendientes: no se importa nada hasta que confirmes. ',
        'Límites: 2 MB y 5.000 filas por fichero.'),
      h('div', { class: 'quick-actions no-print' },
        h('a', { class: 'btn btn-sm', href: api.salesTemplateUrl('csv'), download: '' }, 'Plantilla CSV'),
        h('a', { class: 'btn btn-sm', href: api.salesTemplateUrl('xlsx'), download: '' }, 'Plantilla Excel (.xlsx)')),
      h('p', { class: 'muted help-text' },
        'Columnas: fecha, producto, unidades, precio (bruto con IVA), iva, descuento_pct, tipo (venta/devolucion), id_externo y receta. ',
        'Solo fecha, producto, unidades y precio son obligatorias. En la demo en navegador, un XLSX comprimido puede no poder leerse: ',
        'si ocurre verás el error exacto del servidor y podrás importar el mismo fichero guardado como CSV.'),
      impHost);
    drawImport();
    return panel;
  }

  function drawImport() {
    if (!impHost) return;
    clear(impHost);
    if (imp.result) {
      const r = imp.result;
      impHost.append(h('div', { class: 'notice', role: 'status' },
        h('strong', null, 'Importación terminada. '),
        `${r.imported} fila(s) importada(s), ${r.rejected} rechazada(s) por error, ${r.duplicates} duplicada(s) omitida(s). `,
        `De las importadas, ${r.linked} quedaron vinculadas a una receta y ${r.pending} pendientes de vincular (cuentan en facturación, aún no en coste ni margen).`));
    }
    if (!writable) {
      impHost.append(h('div', { class: 'notice' }, 'Tu rol puede descargar las plantillas, pero importar requiere rol de gestor o superior.'));
      return;
    }
    const fileInput = h('input', { class: 'input', type: 'file', accept: '.csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'aria-label': 'Fichero de ventas CSV o Excel' });
    fileInput.addEventListener('change', () => onFileChosen(fileInput.files?.[0]));
    impHost.append(h('div', { class: 'toolbar-filters no-print' },
      h('label', { class: 'inline-label' }, 'Fichero CSV/XLSX', fileInput),
      imp.filename ? h('span', { class: 'muted' }, imp.filename) : null,
      imp.payload
        ? h('button', { class: 'btn btn-sm', type: 'button', disabled: imp.busy ? true : null, onClick: runPreview }, imp.busy ? 'Analizando…' : 'Analizar de nuevo')
        : null));
    if (imp.error) impHost.append(h('div', { class: 'notice bad', role: 'alert' }, imp.error));
    if (imp.busy && !imp.preview) impHost.append(loadingState(2));
    if (imp.preview) impHost.append(previewBlock());
    impHost.append(savedMappingsBlock());
  }

  async function onFileChosen(file) {
    if (!file) return;
    imp.result = null;
    imp.error = null;
    imp.preview = null;
    imp.chosen.clear();
    imp.filename = file.name;
    const lower = file.name.toLowerCase();
    if (!lower.endsWith('.csv') && !lower.endsWith('.xlsx')) {
      imp.payload = null;
      imp.error = 'El fichero debe ser CSV (.csv) o Excel (.xlsx).';
      drawImport();
      return;
    }
    if (file.size > 2 * 1024 * 1024) {
      imp.payload = null;
      imp.error = `«${file.name}» supera el límite de 2 MB por fichero. Divídelo en periodos más cortos.`;
      drawImport();
      return;
    }
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      let binary = '';
      for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      }
      imp.payload = {
        filename: file.name,
        format: lower.endsWith('.xlsx') ? 'xlsx' : 'csv',
        contentBase64: btoa(binary),
      };
    } catch {
      imp.payload = null;
      imp.error = 'No se pudo leer el fichero en el navegador. Vuelve a elegirlo.';
      drawImport();
      return;
    }
    runPreview();
  }

  const importBody = () => ({ ...imp.payload, mappings: [...imp.chosen.values()] });

  async function runPreview() {
    if (!imp.payload || imp.busy) return;
    imp.busy = true;
    imp.error = null;
    drawImport();
    try {
      imp.preview = await api.salesImportPreview(importBody());
    } catch (e) {
      // El error del servidor se muestra tal cual (p. ej. XLSX no legible en demo).
      imp.preview = null;
      imp.error = e.message;
    } finally {
      imp.busy = false;
      drawImport();
    }
  }

  async function confirmImport() {
    if (!imp.payload || !imp.preview || imp.busy || imp.preview.valid === 0) return;
    imp.busy = true;
    imp.error = null;
    drawImport();
    try {
      imp.result = await api.salesImport(importBody());
      imp.preview = null;
      imp.payload = null;
      imp.filename = '';
      imp.chosen.clear();
      toast(`Importadas ${imp.result.imported} venta(s)`);
      imp.busy = false;
      await load(); // refresca análisis y registros; el resumen queda visible
    } catch (e) {
      imp.busy = false;
      imp.error = e.message;
      drawImport();
    }
  }

  function previewBlock() {
    const p = imp.preview;
    const pendingNames = [];
    const seen = new Set();
    for (const row of p.rows) {
      if (row.status === 'valid' && row.pendingLink && row.data) {
        const key = normalizeName(row.data.productName);
        if (!seen.has(key)) { seen.add(key); pendingNames.push(row.data.productName); }
      }
    }
    const statusBadge = (row) => row.status === 'valid'
      ? h('span', { class: `badge ${row.pendingLink ? 'warn' : 'good'}` }, row.pendingLink ? 'Válida · pendiente' : 'Válida · vinculada')
      : row.status === 'duplicate'
        ? h('span', { class: 'badge warn' }, 'Duplicada')
        : h('span', { class: 'badge bad' }, 'Error');
    const shown = p.rows.slice(0, MAX_PREVIEW_ROWS);
    return h('div', { class: 'stack' },
      h('div', { class: 'status-line', role: 'status' },
        h('span', { class: 'badge info' }, `${p.total} fila(s) en el fichero (${p.format === 'xlsx' ? 'Excel' : 'CSV'})`),
        h('span', { class: 'badge good' }, `${p.valid} válida(s)`),
        h('span', { class: 'badge' }, `${p.linked} vinculada(s) a receta`),
        h('span', { class: `badge ${p.pending > 0 ? 'warn' : ''}` }, `${p.pending} pendiente(s) de vincular`),
        h('span', { class: `badge ${p.duplicates > 0 ? 'warn' : ''}` }, `${p.duplicates} duplicada(s)`),
        h('span', { class: `badge ${p.errors > 0 ? 'bad' : ''}` }, `${p.errors} con error`)),
      imp.chosen.size > 0
        ? h('div', { class: 'notice' },
          h('strong', null, 'Correspondencias elegidas para esta importación: '),
          [...imp.chosen.entries()].map(([key, m]) => h('span', null,
            `«${m.externalName}» → ${data.recipes.find((r) => r.id === m.recipeId)?.name ?? 'receta'} `,
            h('button', {
              class: 'btn btn-sm btn-ghost', type: 'button', disabled: imp.busy ? true : null,
              'aria-label': `Quitar correspondencia de ${m.externalName}`,
              onClick: () => { imp.chosen.delete(key); runPreview(); },
            }, 'Quitar'),
            ' ')),
          'Se guardarán al confirmar para futuras importaciones.')
        : null,
      pendingNames.length > 0
        ? h('div', { class: 'stack' },
          h('h3', { class: 'panel-title' }, 'Productos del TPV sin receta asignada'),
          h('p', { class: 'panel-sub' },
            'Asigna cada producto a su plato de Kitchen antes de confirmar, o déjalo pendiente y vincúlalo después desde Registros. ',
            'Pulsa «Aplicar correspondencias» para revisar la vista previa con tu elección.'),
          pendingNames.map((name) => {
            const key = normalizeName(name);
            const sel = select(recipeOptions('Dejar pendiente'), imp.chosen.get(key)?.recipeId ?? '');
            sel.setAttribute('aria-label', `Receta para ${name}`);
            sel.addEventListener('change', () => {
              if (sel.value) imp.chosen.set(key, { externalName: name, recipeId: sel.value });
              else imp.chosen.delete(key);
            });
            return h('div', { class: 'toolbar-filters' },
              h('span', { class: 'name-cell' }, name), sel);
          }),
          h('div', { class: 'quick-actions no-print' },
            h('button', { class: 'btn btn-sm', type: 'button', disabled: imp.busy ? true : null, onClick: runPreview },
              imp.busy ? 'Analizando…' : 'Aplicar correspondencias y revisar')))
        : null,
      h('div', { class: 'table-wrap' }, h('table', null,
        h('thead', null, h('tr', null,
          ['Fila', 'Estado', 'Fecha', 'Producto', 'Tipo', 'Uds', 'Precio bruto', 'Receta', 'Errores / avisos']
            .map((x, i) => h('th', { class: i === 5 || i === 6 ? 'r' : '' }, x)))),
        h('tbody', null, shown.map((row) => h('tr', null,
          h('td', { class: 'num' }, String(row.row)),
          h('td', null, statusBadge(row)),
          h('td', { class: 'num' }, row.data ? dateOnly(row.data.date) : '—'),
          h('td', null, row.data?.productName ?? '—'),
          h('td', null, row.data ? (KIND_LABELS[row.data.kind] ?? row.data.kind) : '—'),
          h('td', { class: 'r num' }, row.data ? qty(row.data.quantity) : '—'),
          h('td', { class: 'r num' }, row.data ? money(row.data.unitPriceGross) : '—'),
          h('td', null, row.recipeName ?? (row.status === 'valid' ? h('span', { class: 'muted' }, 'Pendiente') : '—')),
          h('td', null, [...row.errors, ...row.warnings].join(' ') || h('span', { class: 'muted' }, '—'))))))),
      p.rows.length > shown.length
        ? h('p', { class: 'muted help-text' }, `Se muestran las primeras ${shown.length} de ${p.rows.length} filas; el resumen de arriba cuenta el fichero completo.`)
        : null,
      h('div', { class: 'quick-actions no-print' },
        h('button', {
          class: 'btn btn-primary', type: 'button',
          disabled: imp.busy || p.valid === 0 ? true : null,
          onClick: confirmImport,
        }, imp.busy ? 'Importando…' : `Confirmar importación (${p.valid} válida(s))`),
        p.valid === 0 ? h('span', { class: 'muted' }, 'No hay filas válidas que importar: corrige el fichero y vuelve a subirlo.') : null,
        h('span', { class: 'muted' }, 'Las filas con error y las duplicadas se omiten; las pendientes se importan sin coste hasta vincularlas.')));
  }

  function savedMappingsBlock() {
    if (data.mappings.length === 0) {
      return h('p', { class: 'muted help-text' },
        'Aún no hay correspondencias guardadas nombre del TPV → receta. Se crean al vincular un registro o al asignar productos durante una importación.');
    }
    return h('div', { class: 'stack' },
      h('h3', { class: 'panel-title' }, 'Correspondencias guardadas (TPV → receta)'),
      h('p', { class: 'panel-sub' }, 'Se aplican automáticamente en futuras importaciones cuando el nombre coincide (sin importar mayúsculas ni acentos).'),
      h('div', { class: 'table-wrap' }, h('table', null,
        h('thead', null, h('tr', null, h('th', null, 'Nombre en el TPV'), h('th', null, 'Receta de Kitchen'), h('th', null, ''))),
        h('tbody', null, data.mappings.map((m) => h('tr', null,
          h('td', { class: 'name-cell' }, m.externalName),
          h('td', null, data.recipes.find((r) => r.id === m.recipeId)?.name ?? h('span', { class: 'muted' }, 'Receta ya no existe')),
          h('td', null, writable
            ? h('div', { class: 'row-actions' }, h('button', {
              class: 'btn btn-sm btn-ghost', type: 'button',
              'aria-label': `Eliminar correspondencia de ${m.externalName}`,
              onClick: () => removeMapping(m),
            }, icon('trash', { size: 16, cls: '' })))
            : null)))))));
  }

  async function removeMapping(m) {
    const ok = await confirmDialog({
      title: 'Eliminar correspondencia',
      message: `¿Dejar de asignar automáticamente «${m.externalName}» a su receta en futuras importaciones? Las ventas ya registradas no cambian.`,
      confirmLabel: 'Eliminar',
      danger: true,
    });
    if (!ok) return;
    try {
      await api.putSalesMappings([{ externalName: m.externalName, recipeId: null }]);
      toast('Correspondencia eliminada');
      load();
    } catch (e) {
      toast(e.message, 'error');
    }
  }

  // ───── Informes descargables ─────

  function reportsPanel() {
    const params = { from: state.from, to: state.to, groupBy: state.groupBy };
    return h('section', { class: 'panel' },
      h('h2', { class: 'panel-title' }, 'Informes de ventas (CSV)'),
      h('p', { class: 'panel-sub' },
        `Descarga en CSV para Excel del periodo ${dateOnly(state.from)} – ${dateOnly(state.to)}`,
        state.groupBy === 'day' ? ' (evolución diaria)' : state.groupBy === 'week' ? ' (evolución semanal)' : ' (evolución mensual)',
        '. El margen de los informes es bruto estimado, nunca beneficio neto.'),
      h('div', { class: 'quick-actions no-print' },
        REPORT_TYPES.map((r) => h('a', {
          class: 'btn btn-sm', href: api.salesReportUrl(r.type, params), download: '',
        }, r.label))));
  }

  load();
}
