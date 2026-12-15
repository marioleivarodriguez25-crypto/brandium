// Resumen mensual: ingresos, materia prima, gastos y resultado, con comparación y repartos.
import { api } from '../api.js';
import { h, clear, money, pct } from '../dom.js';
import { session } from '../session.js';
import { barChart, emptyState, errorState, kpi, loadingState } from '../ui.js';

const MONTHS = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
export const monthName = (ym) => `${MONTHS[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}`;
const monthShort = (ym) => `${MONTHS[Number(ym.slice(5, 7)) - 1].slice(0, 3)} ${ym.slice(2, 4)}`;
const shift = (ym, n) => { const t = Number(ym.slice(0, 4)) * 12 + Number(ym.slice(5, 7)) - 1 + n; return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}`; };
const neg = (v) => Number(v) < 0;
const signed = (v) => (Number(v) > 0 ? '+' : '') + money(v);

/** Variación frente al mes anterior. `goodWhenUp` indica si subir es bueno (ingresos, resultado) o malo (gastos). */
function change(d, goodWhenUp) {
  const n = Number(d.abs);
  if (n === 0) return h('span', { class: 'muted' }, 'Igual que el mes anterior');
  const good = goodWhenUp ? n > 0 : n < 0;
  return h('span', { class: good ? 'pos' : 'neg-text' }, `${signed(d.abs)}${d.pct !== null ? ` (${n > 0 ? '+' : ''}${pct(d.pct)})` : ''} vs. mes anterior`);
}

export function mount(container) {
  const root = h('div', { class: 'stack' }, loadingState());
  container.append(root);
  let month = null;

  async function load() {
    try {
      const s = await api.financeSummary(month, 6);
      month = s.month;
      draw(s);
    } catch (e) {
      clear(root).append(errorState(e, () => { clear(root).append(loadingState()); load(); }));
    }
  }

  function draw(s) {
    clear(root);
    const picker = h('div', { class: 'toolbar' },
      h('div', { class: 'status-line' },
        h('button', { class: 'btn btn-sm', type: 'button', 'aria-label': 'Mes anterior', onClick: () => { month = shift(s.month, -1); load(); } }, '←'),
        h('strong', { style: 'min-width:150px;text-align:center;text-transform:capitalize' }, monthName(s.month)),
        h('button', { class: 'btn btn-sm', type: 'button', 'aria-label': 'Mes siguiente', onClick: () => { month = shift(s.month, 1); load(); } }, '→')),
      h('a', { class: 'btn btn-primary', href: '#/finance/entries' }, 'Registrar ingreso o gasto'));
    root.append(picker);

    const cur = s.current;
    const nothing = cur.incomeCount === 0 && cur.expenseCount === 0 && Number(cur.rawMaterials) === 0;
    if (nothing && s.months.every((m) => m.incomeCount === 0 && m.expenseCount === 0 && Number(m.rawMaterials) === 0)) {
      root.append(emptyState({ title: 'Aún no hay movimientos', text: 'Registra tus ingresos (ventas) y tus gastos fijos. Las compras que recibas en Compras aparecerán solas como materia prima.', actions: [h('a', { class: 'btn btn-primary', href: '#/finance/entries' }, 'Registrar el primer movimiento')] }));
      return;
    }

    const resultTone = neg(cur.result) ? 'bad' : Number(cur.result) > 0 ? 'good' : undefined;
    root.append(h('div', { class: 'grid grid-kpi' },
      kpi({ label: 'Ingresos', value: money(cur.income), note: change(s.changes.income, true) }),
      kpi({ label: 'Materia prima', value: money(cur.rawMaterials), note: cur.foodCostPct === null ? 'Sin ingresos para calcular el food cost' : `${pct(cur.foodCostPct)} de los ingresos` }),
      kpi({ label: 'Gastos', value: money(cur.expenses), note: change(s.changes.expenses, false) }),
      kpi({ label: 'Resultado', value: money(cur.result), tone: resultTone, note: cur.resultPct === null ? 'Sin ingresos para calcular el margen' : `${pct(cur.resultPct)} de margen` })));

    const target = session.settings.monthlyIncomeTarget;
    if (target && Number(target) > 0) {
      const done = Number(cur.income) / Number(target);
      root.append(h('div', { class: `notice ${done >= 1 ? '' : 'warn'}` }, `Objetivo de ingresos del mes: ${money(target)}. Llevas ${money(cur.income)} (${pct(String(Math.round(done * 1000) / 10))}). `, done >= 1 ? 'Objetivo alcanzado.' : `Faltan ${money(String(Math.round((Number(target) - Number(cur.income)) * 100) / 100))}.`));
    }
    root.append(h('div', { class: 'notice' }, 'Todo va sin IVA. "Materia prima" suma las compras recibidas del mes por su fecha de compra (las pendientes y las anuladas no cuentan). Es una aproximación del coste de ventas: no corrige la variación de existencias.'
      + (Number(s.pendingPurchasesNet) > 0 ? ` Tienes ${money(s.pendingPurchasesNet)} en compras pendientes de recibir este mes.` : '')));

    root.append(h('div', { class: 'panel' }, h('div', { class: 'panel-title' }, 'Últimos meses'),
      h('div', { class: 'table-wrap' }, h('table', null,
        h('thead', null, h('tr', null, ['Mes', 'Ingresos', 'Materia prima', 'Gastos', 'Resultado', 'Margen'].map((t, i) => h('th', { class: i ? 'r' : '' }, t)))),
        h('tbody', null, s.months.map((m) => h('tr', { class: m.month === s.month ? 'row-current' : '' },
          h('td', { style: 'text-transform:capitalize' }, monthShort(m.month)),
          h('td', { class: 'r num' }, money(m.income)), h('td', { class: 'r num' }, money(m.rawMaterials)), h('td', { class: 'r num' }, money(m.expenses)),
          h('td', { class: `r num ${neg(m.result) ? 'neg-text' : ''}` }, h('strong', null, money(m.result))), h('td', { class: 'r num' }, pct(m.resultPct)))),
          h('tr', { class: 'row-total' }, h('td', null, 'Total'), h('td', { class: 'r num' }, money(s.totals.income)), h('td', { class: 'r num' }, money(s.totals.rawMaterials)), h('td', { class: 'r num' }, money(s.totals.expenses)), h('td', { class: `r num ${neg(s.totals.result) ? 'neg-text' : ''}` }, h('strong', null, money(s.totals.result))), h('td', { class: 'r num' }, pct(s.totals.resultPct))))))));

    const maxAbs = Math.max(1, ...s.months.map((m) => Math.abs(Number(m.result))));
    root.append(h('div', { class: 'panel' }, h('div', { class: 'panel-title' }, 'Resultado por mes'), h('p', { class: 'panel-sub' }, 'Las barras rojas son meses con pérdidas.'),
      barChart(s.months.map((m) => ({ label: monthShort(m.month), value: Math.abs(Number(m.result)), valueText: money(m.result), tone: neg(m.result) ? 'bad' : 'good' })), { max: maxAbs * 1.1 })));

    const breakdownPanel = (title, rows, total, emptyText, tone) => h('div', { class: 'panel' }, h('div', { class: 'panel-title' }, title),
      rows.length === 0 ? h('p', { class: 'muted' }, emptyText) : barChart(rows.map((r) => ({ label: r.category, value: Number(r.pct), valueText: `${money(r.amount)} · ${pct(r.pct)}`, tone })), { max: 100 }),
      rows.length ? h('p', { class: 'panel-sub', style: 'margin-top:10px' }, `Total ${money(total)}`) : null);
    root.append(h('div', { class: 'grid grid-2' },
      breakdownPanel('Ingresos por categoría', s.incomeByCategory, cur.income, 'No hay ingresos este mes.', 'good'),
      breakdownPanel('Gastos por categoría', s.expensesByCategory, cur.expenses, 'No hay gastos registrados este mes.', 'warn')));
    root.append(breakdownPanel(`Materia prima por proveedor (${s.receivedPurchasesCount} ${s.receivedPurchasesCount === 1 ? 'compra recibida' : 'compras recibidas'})`, s.purchasesBySupplier, cur.rawMaterials, 'No has recibido compras este mes.', 'warn'));
  }

  load();
}
