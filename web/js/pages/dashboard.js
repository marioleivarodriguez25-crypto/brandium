// Dashboard (S5): finanzas del periodo, alertas y actividad junto al resumen
// de Kitchen e inventario. Todos los indicadores salen de datos reales; sin
// datos se muestra el estado vacío honesto, sin ocultar el resto de secciones.
import { api } from '../api.js';
import { Decimal, UNITS } from '/shared/engine/index.js';
import { h, money, moneyUnit, pct, qty, clear, dateShort, dateOnly, dateTime, icon } from '../dom.js';
import { statusBadge } from './inventory.js';
import { purchaseBadge } from './purchasesTab.js';
import { canTenant, session } from '../session.js';
import { barChart, changeBadge, demoBanner, emptyState, errorState, foodCostStatus, kpi, loadingState, toast } from '../ui.js';

const MONTHS = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const monthName = (ym) => (ym ? `${MONTHS[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}` : '—');
const monthShort = (ym) => `${MONTHS[Number(ym.slice(5, 7)) - 1].slice(0, 3)} ${ym.slice(2, 4)}`;
const shiftMonth = (ym, n) => { const t = Number(ym.slice(0, 4)) * 12 + Number(ym.slice(5, 7)) - 1 + n; return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}`; };
const currentMonth = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; };
const neg = (v) => Number(v) < 0;
const signedMoney = (v) => (Number(v) > 0 ? '+' : '') + money(v);

/** Variación frente al mes anterior. `goodWhenUp`: subir es bueno (ingresos, resultado) o malo (gastos). */
function deltaNote(d, goodWhenUp) {
  if (!d) return null;
  const n = Number(d.abs);
  if (n === 0) return h('span', { class: 'muted' }, 'Igual que el mes anterior');
  const good = goodWhenUp ? n > 0 : n < 0;
  return h('span', { class: good ? 'pos' : 'neg-text' }, `${signedMoney(d.abs)}${d.pct !== null && d.pct !== undefined ? ` (${n > 0 ? '+' : ''}${pct(d.pct)})` : ''} vs. mes anterior`);
}

export function mount(container) {
  container.append(
    h('div', { class: 'page-head' },
      h('div', null,
        h('div', { class: 'eyebrow' }, 'Resumen'),
        h('h1', { class: 'page-title' }, 'Dashboard'),
        h('p', { class: 'page-sub' }, 'Cómo va tu negocio de un vistazo: finanzas del periodo, alertas y el estado de tus platos. Todo con datos reales.')),
      h('div', { class: 'page-actions quick-actions no-print' },
        h('a', { class: 'btn btn-primary', href: '#/kitchen/recipes/new' }, icon('plus', { size: 16, cls: '' }), 'Nueva receta'),
        h('a', { class: 'btn', href: '#/purchases/orders/new' }, icon('plus', { size: 16, cls: '' }), 'Nueva compra'),
        h('a', { class: 'btn', href: '#/finance/entries' }, icon('plus', { size: 16, cls: '' }), 'Nuevo apunte'))),
  );
  const body = h('div', { class: 'stack' }, loadingState(3));
  container.append(body);

  let month = null;
  let months = 6;

  async function load() {
    clear(body).append(loadingState(3));
    try {
      const d = await api.dashboard({ month: month ?? undefined, months });
      month = d.period?.month ?? d.finance?.month ?? month ?? currentMonth();
      months = d.period?.months ?? months;
      clear(body);
      body.append(...render(d, { reload: load, setPeriod }));
    } catch (e) {
      clear(body).append(errorState(e, load));
    }
  }

  function setPeriod(nextMonth, nextMonths) {
    month = nextMonth;
    months = nextMonths;
    load();
  }

  load();
}

function render(d, { reload, setPeriod }) {
  const parts = [];
  if (d.hasDemoData) parts.push(demoBanner(() => reload()));
  const onboardingBanner = onboardingNotice(d.onboarding);
  if (onboardingBanner) parts.push(onboardingBanner);
  parts.push(periodPicker(d, setPeriod));
  parts.push(...financeSection(d));
  parts.push(alertsPanel(d));
  if (d.activity?.length) parts.push(activityPanel(d.activity));
  parts.push(...kitchenSection(d, reload));
  if (d.priceAlerts?.length) parts.push(priceAlertsPanel(d.priceAlerts));
  parts.push(...operationsPanels(d));
  return parts;
}

function onboardingNotice(onboarding) {
  if (!onboarding || (onboarding.status !== 'pending' && onboarding.status !== 'in_progress')) return null;
  if (!canTenant('admin')) return null;
  const started = onboarding.status === 'in_progress';
  return h('div', { class: 'banner onboarding-banner no-print' },
    h('div', { class: 'grow' },
      h('strong', null, started ? 'Configuración inicial a medias. ' : 'Configura tu negocio en unos minutos. '),
      started
        ? `Vas por el paso ${onboarding.step} de 6. Retómala donde la dejaste; ningún campo es obligatorio.`
        : 'Seis pasos cortos para adaptar Brandium a tu establecimiento. Puedes pausar cuando quieras.'),
    h('a', { class: 'btn btn-primary btn-sm', href: '#/onboarding', 'data-ro': '1' }, started ? 'Continuar configuración' : 'Empezar configuración'));
}

function periodPicker(d, setPeriod) {
  const month = d.period?.month ?? d.finance?.month ?? currentMonth();
  const months = d.period?.months ?? 6;
  const seg = (value) => h('button', {
    class: `segmented-btn${months === value ? ' active' : ''}`, type: 'button',
    'aria-pressed': months === value ? 'true' : 'false',
    onClick: () => setPeriod(month, value),
  }, `${value} meses`);
  return h('div', { class: 'toolbar period-picker no-print' },
    h('div', { class: 'status-line' },
      h('button', { class: 'btn btn-sm', type: 'button', 'aria-label': 'Mes anterior', onClick: () => setPeriod(shiftMonth(month, -1), months) }, '←'),
      h('strong', { class: 'period-label' }, monthName(month)),
      h('button', {
        class: 'btn btn-sm', type: 'button', 'aria-label': 'Mes siguiente',
        disabled: month >= currentMonth(),
        onClick: () => setPeriod(shiftMonth(month, 1), months),
      }, '→'),
      month !== currentMonth()
        ? h('button', { class: 'btn btn-sm btn-ghost', type: 'button', onClick: () => setPeriod(currentMonth(), months) }, 'Mes actual')
        : null),
    h('div', { class: 'segmented', role: 'group', 'aria-label': 'Rango de la evolución' }, seg(3), seg(6), seg(12)));
}

function financeSection(d) {
  const f = d.finance;
  if (!f) {
    return [h('div', { class: 'notice' }, 'Las finanzas no están disponibles en este servidor. El resto del Dashboard sigue funcionando con tus datos de cocina, inventario y compras.')];
  }
  const hasData = f.months.some((m) => Number(m.income) !== 0 || Number(m.expenses) !== 0 || Number(m.rawMaterials) !== 0);
  if (!hasData) {
    return [h('section', { class: 'panel stack' },
      h('div', null,
        h('div', { class: 'panel-title' }, 'Aún no hay datos financieros en este periodo'),
        h('p', { class: 'panel-sub' }, `En ${monthName(f.month)} y los meses anteriores del rango no hay ingresos, gastos ni compras recibidas. Registra tu primer apunte y aquí verás ingresos, resultado, margen y Food Cost del periodo con cifras reales.`)),
      h('div', { class: 'quick-actions no-print' },
        h('a', { class: 'btn btn-primary', href: '#/finance/entries' }, 'Registrar un apunte'),
        h('a', { class: 'btn', href: '#/purchases/orders/new' }, 'Registrar una compra')))];
  }

  const cur = f.current;
  const outTotal = Decimal.parse(cur.expenses).add(cur.rawMaterials);
  const prevOut = Decimal.parse(f.previous.expenses).add(f.previous.rawMaterials);
  const outDeltaAbs = outTotal.sub(prevOut);
  const outDelta = {
    abs: outDeltaAbs.toString(),
    pct: prevOut.gt(0) ? outDeltaAbs.div(prevOut).mul(100).toString() : null,
  };
  const resultTone = neg(cur.result) ? 'bad' : Number(cur.result) > 0 ? 'good' : null;
  const targetFc = session.settings.defaultTargetFoodCostPct || '30';
  const fcTone = cur.foodCostPct === null ? null : foodCostStatus(cur.foodCostPct, targetFc);
  const marginDelta = cur.resultPct !== null && f.previous.resultPct !== null
    ? Decimal.parse(cur.resultPct).sub(f.previous.resultPct)
    : null;

  const kpis = h('div', { class: 'grid grid-kpi grid-kpi-5' },
    kpi({ label: `Ingresos · ${monthShort(f.month)}`, value: money(cur.income), note: deltaNote(f.changes.income, true) }),
    kpi({
      label: 'Gastos + materia prima', value: money(outTotal.toString()),
      note: h('span', null, `Gastos ${money(cur.expenses)} · Materia prima ${money(cur.rawMaterials)}`, h('br'), deltaNote(outDelta, false)),
    }),
    kpi({ label: 'Resultado', value: money(cur.result), tone: resultTone, note: deltaNote(f.changes.result, true) }),
    kpi({
      label: 'Margen del resultado', value: cur.resultPct === null ? '—' : pct(cur.resultPct),
      tone: cur.resultPct === null ? null : neg(cur.resultPct) ? 'bad' : 'good',
      note: cur.resultPct === null
        ? 'Sin ingresos para calcularlo'
        : marginDelta && !marginDelta.isZero()
          ? `${marginDelta.gt(0) ? '+' : ''}${marginDelta.toFixed(1).replace('.', ',')} puntos vs. mes anterior`
          : 'Resultado ÷ ingresos',
    }),
    kpi({
      label: 'Food Cost del periodo', value: cur.foodCostPct === null ? '—' : pct(cur.foodCostPct), tone: fcTone,
      note: cur.foodCostPct === null ? 'Sin ingresos para calcularlo' : `Materia prima ÷ ingresos · objetivo ${pct(targetFc)}`,
    }));

  const maxResult = Math.max(1, ...f.months.map((m) => Math.abs(Number(m.result))));
  const maxIncome = Math.max(1, ...f.months.map((m) => Number(m.income)));
  const evolution = h('div', { class: 'grid grid-2' },
    h('div', { class: 'panel' },
      h('div', { class: 'panel-title' }, 'Evolución del resultado'),
      h('p', { class: 'panel-sub' }, `Últimos ${f.months.length} meses hasta ${monthName(f.month)}. Las barras rojas son meses con pérdidas.`),
      barChart(f.months.map((m) => ({ label: monthShort(m.month), value: Math.abs(Number(m.result)), valueText: money(m.result), tone: neg(m.result) ? 'bad' : 'good' })), { max: maxResult * 1.1 }),
      h('p', { class: 'panel-sub', style: 'margin:14px 0 0' }, `Total del rango: ingresos ${money(f.totals.income)} · resultado ${money(f.totals.result)}${f.totals.resultPct === null ? '' : ` (${pct(f.totals.resultPct)} de margen)`}.`)),
    h('div', { class: 'panel' },
      h('div', { class: 'panel-title' }, 'Evolución de ingresos'),
      h('p', { class: 'panel-sub' }, 'Ventas registradas sin IVA por mes. La materia prima y los gastos se ven en Finanzas.'),
      barChart(f.months.map((m) => ({ label: monthShort(m.month), value: Number(m.income), valueText: money(m.income) })), { max: maxIncome * 1.1 }),
      h('p', { class: 'panel-sub', style: 'margin:14px 0 0' },
        h('a', { href: '#/finance/summary' }, 'Ver el detalle en Finanzas'))));
  return [kpis, evolution];
}

function alertsPanel(d) {
  const unread = (d.notifications?.notifications ?? []).filter((n) => !n.readAt);
  const items = [];
  for (const n of unread.slice(0, 5)) {
    const link = typeof n.link === 'string' && n.link.startsWith('#/') ? n.link : '#/notifications';
    items.push(h('a', { class: 'alert-item', href: link },
      h('div', null,
        h('div', { class: 'alert-name' }, n.title),
        n.body ? h('div', { class: 'alert-detail' }, n.body) : null),
      h('span', { class: `badge ${n.severity === 'bad' ? 'bad' : n.severity === 'warn' ? 'warn' : 'info'}` },
        n.severity === 'bad' ? 'Importante' : n.severity === 'warn' ? 'Atención' : 'Aviso')));
  }
  for (const a of (d.aboveTarget ?? []).slice(0, 5)) {
    const status = foodCostStatus(a.foodCostPct, a.targetFoodCostPct);
    const over = Decimal.parse(a.foodCostPct).sub(a.targetFoodCostPct);
    items.push(h('a', { class: 'alert-item', href: `#/kitchen/recipes/${a.id}` },
      h('div', null,
        h('div', { class: 'alert-name' }, `Food Cost elevado: ${a.name}`),
        h('div', { class: 'alert-detail' }, `${over.toFixed(1).replace('.', ',')} puntos sobre el objetivo de ${pct(a.targetFoodCostPct)}`)),
      h('span', { class: `badge ${status}` }, pct(a.foodCostPct))));
  }
  for (const a of (d.priceAlerts ?? []).slice(0, 3)) {
    items.push(h('a', { class: 'alert-item', href: '#/kitchen/ingredients' },
      h('div', null,
        h('div', { class: 'alert-name' }, `Subida de precio: ${a.name}`),
        h('div', { class: 'alert-detail' }, `${moneyUnit(a.previousCostPerUnit)} → ${moneyUnit(a.costPerUnit)} por ${UNITS[a.consumptionUnit].symbol} · ${dateShort(a.recordedAt)}`)),
      changeBadge(a.changePct)));
  }
  const panel = h('section', { class: 'panel' },
    h('div', { class: 'panel-title' }, 'Alertas importantes'),
    h('p', { class: 'panel-sub' }, 'Notificaciones sin leer, platos sobre su objetivo y subidas de precio recientes.'));
  if (items.length === 0) {
    panel.append(h('p', { class: 'muted status-line' }, icon('check', { size: 16, cls: '' }), 'Sin alertas: nada requiere tu atención ahora mismo.'));
  } else {
    panel.append(h('div', { class: 'alert-list' }, items));
    if ((d.notifications?.unread ?? 0) > unread.length || unread.length >= 5) {
      panel.append(h('p', { class: 'panel-sub', style: 'margin:12px 0 0' },
        h('a', { href: '#/notifications' }, `Ver todas las notificaciones (${d.notifications.unread} sin leer)`)));
    }
  }
  return panel;
}

function activityPanel(activity) {
  return h('section', { class: 'panel' },
    h('div', { class: 'panel-title' }, 'Actividad reciente'),
    h('p', { class: 'panel-sub' }, 'Últimos cambios registrados en la empresa.'),
    h('div', { class: 'alert-list' }, activity.slice(0, 8).map((a) =>
      h('div', { class: 'alert-item' },
        h('div', null,
          h('div', { class: 'alert-name' }, a.action),
          h('div', { class: 'alert-detail' }, [a.userName, a.detail].filter(Boolean).join(' · '))),
        h('span', { class: 'muted small num' }, dateTime(a.at))))),
    canTenant('admin')
      ? h('p', { class: 'panel-sub', style: 'margin:12px 0 0' }, h('a', { href: '#/settings/activity' }, 'Ver el registro completo'))
      : null);
}

function kitchenSection(d, reload) {
  if (d.ingredientCount === 0 && d.recipeCount === 0) {
    return [emptyState({
      title: 'Empieza por tu primer ingrediente',
      text: 'Brandium calcula el coste real de tus platos a partir de lo que pagas por cada ingrediente. Crea un ingrediente, después un plato, y verás aquí tu Food Cost y tu margen.',
      actions: [
        h('a', { class: 'btn btn-primary', href: '#/kitchen/ingredients?new' }, 'Crear mi primer ingrediente'),
        h('button', { class: 'btn', type: 'button', onClick: (e) => loadDemo(e.currentTarget, reload) }, 'Explorar con datos de demostración'),
      ],
    })];
  }
  if (d.recipeCount === 0) {
    return [emptyState({
      title: 'Ya tienes ingredientes. Ahora crea tu primer plato',
      text: `Tienes ${d.ingredientCount} ingrediente${d.ingredientCount === 1 ? '' : 's'}. Combínalos en una receta para ver el coste por ración, el Food Cost y el precio recomendado.`,
      actions: [h('a', { class: 'btn btn-primary', href: '#/kitchen/recipes/new' }, 'Crear mi primera receta')],
    })];
  }

  const hasPriced = d.withPriceCount > 0;
  const avgStatus = hasPriced ? avgTone(d) : null;
  const parts = [
    h('div', { class: 'grid grid-kpi' },
      kpi({ label: 'Recetas creadas', value: String(d.recipeCount), note: `${d.ingredientCount} ingrediente${d.ingredientCount === 1 ? '' : 's'} en tu catálogo` }),
      kpi({ label: 'Coste medio por plato', value: money(d.avgCostPerServing), note: 'Media simple del coste por ración de todos los platos' }),
      kpi({ label: 'Food Cost medio', value: hasPriced ? pct(d.avgFoodCostPct) : '—', tone: avgStatus, note: hasPriced ? 'Coste ÷ precio de venta sin IVA, media de platos con precio' : 'Ningún plato tiene precio de venta todavía' }),
      kpi({ label: 'Margen bruto medio', value: hasPriced ? pct(d.avgGrossMarginPct) : '—', note: hasPriced ? `${money(d.avgGrossMarginPerServing)} de media por ración, antes de personal y otros gastos` : 'Añade precios de venta para calcularlo' })),
  ];
  if (d.withoutPriceCount > 0) {
    parts.push(h('div', { class: 'notice warn' }, `${d.withoutPriceCount} plato${d.withoutPriceCount === 1 ? '' : 's'} sin precio de venta: ${d.withoutPriceCount === 1 ? 'no cuenta' : 'no cuentan'} en el Food Cost ni en el margen medios. Los costes medios sí los incluyen.`));
  }
  const priced = d.dishes.filter((x) => x.foodCostPct !== null).sort((a, b) => Decimal.parse(b.foodCostPct).cmp(a.foodCostPct));
  const unpriced = d.dishes.filter((x) => x.foodCostPct === null);
  const chart = h('div', { class: 'panel' }, h('div', { class: 'panel-title' }, 'Resumen de recetas'), h('p', { class: 'panel-sub' }, 'Food Cost de cada plato. La marca blanca indica su objetivo.'));
  chart.append(
    barChart(
      [
        ...priced.map((x) => ({ label: x.name, value: Decimal.parse(x.foodCostPct).toNumber(), valueText: pct(x.foodCostPct), target: Decimal.parse(x.targetFoodCostPct).toNumber(), targetText: pct(x.targetFoodCostPct), tone: foodCostStatus(x.foodCostPct, x.targetFoodCostPct) })),
        ...unpriced.map((x) => ({ label: x.name, value: null, valueText: 'Sin precio' })),
      ],
      { max: 60 },
    ),
    h('div', { class: 'chart-legend' }, legend('#00d6a3', 'Dentro del objetivo'), legend('#f4b942', 'Hasta 5 puntos por encima'), legend('#ff4d5a', 'Más de 5 puntos por encima')),
  );
  parts.push(chart);
  return parts;
}

/** Inventario y compras: solo datos reales; sin movimientos ni compras se explica cómo empezar. */
function operationsPanels(d) {
  const inv = d.inventory;
  const pur = d.purchasing;
  if (!inv || !pur) return [];
  const out = [];
  const hasInv = inv.summary.hasStockData;
  const hasPur = pur.latest.length > 0;
  out.push(
    h('div', { class: 'grid grid-kpi' },
      kpi({ label: 'Valor del inventario', value: hasInv ? money(inv.summary.totalValue) : '—', note: hasInv ? 'Existencias × último precio de compra' : 'Se calcula al recibir compras' }),
      kpi({ label: 'Stock bajo', value: hasInv ? String(inv.summary.lowCount) : '—', tone: hasInv && inv.summary.lowCount ? 'warn' : null, note: 'Alertas por ingrediente y local en su mínimo o por debajo' }),
      kpi({ label: 'Sin existencias', value: hasInv ? String(inv.summary.outCount) : '—', tone: hasInv && inv.summary.outCount ? 'bad' : null, note: 'Alertas por ingrediente y local agotados' }),
      kpi({ label: 'Compras del mes', value: hasPur ? money(pur.monthNet) : '—', note: hasPur ? `${pur.monthCount} recibida${pur.monthCount === 1 ? '' : 's'} · ${money(pur.monthTotal)} con IVA` : 'Registra tu primera compra' }),
    ),
  );
  const attention = h('div', { class: 'panel' }, h('div', { class: 'panel-title' }, 'Ingredientes que requieren atención'), h('p', { class: 'panel-sub' }, 'Agotados o en su stock mínimo.'));
  if (!hasInv) attention.append(h('p', { class: 'muted' }, 'Aún no hay movimientos de inventario. Recibe una compra para empezar a controlar existencias.'), h('a', { class: 'btn btn-sm', href: '#/purchases/orders/new', style: 'margin-top:10px' }, 'Registrar una compra'));
  else if (inv.attention.length === 0) attention.append(h('p', { class: 'muted' }, 'Todo el inventario está por encima de su mínimo.'));
  else attention.append(h('div', { class: 'alert-list' }, inv.attention.slice(0, 8).map((a) => h('a', { class: 'alert-item', href: '#/inventory' }, h('div', null, h('div', { class: 'alert-name' }, a.name), h('div', { class: 'alert-detail' }, `${a.locationName ? `${a.locationName} · ` : ''}${qty(a.stock)} ${UNITS[a.unit].symbol}${Decimal.parse(a.minStock).isZero() ? '' : ` · mínimo ${qty(a.minStock)} ${UNITS[a.unit].symbol}`}`)), statusBadge(a.status)))));
  const spend = h('div', { class: 'panel' }, h('div', { class: 'panel-title' }, 'Gasto por proveedor'), h('p', { class: 'panel-sub' }, 'Compras recibidas del mes en curso, sin IVA.'));
  if (pur.bySupplier.length === 0) spend.append(h('p', { class: 'muted' }, 'Este mes no hay compras recibidas.'));
  else {
    const max = Math.max(...pur.bySupplier.map((s) => Decimal.parse(s.net).toNumber()));
    spend.append(barChart(pur.bySupplier.map((s) => ({ label: s.name, value: Decimal.parse(s.net).toNumber(), valueText: money(s.net) })), { max: max * 1.05 }));
  }
  out.push(h('div', { class: 'grid grid-2' }, attention, spend));
  const latest = h('div', { class: 'panel' }, h('div', { class: 'panel-title' }, 'Últimas compras'), h('p', { class: 'panel-sub' }, pur.pendingCount ? `${pur.pendingCount} pendiente${pur.pendingCount === 1 ? '' : 's'} de recibir.` : 'Sin compras pendientes de recibir.'));
  if (!hasPur) latest.append(h('p', { class: 'muted' }, 'Todavía no has registrado compras.'));
  else latest.append(h('div', { class: 'alert-list' }, pur.latest.map((p) => h('a', { class: 'alert-item', href: `#/purchases/orders/${p.id}` }, h('div', null, h('div', { class: 'alert-name' }, p.supplierName), h('div', { class: 'alert-detail' }, `${dateOnly(p.date)}${p.documentNumber ? ` · ${p.documentNumber}` : ''} · ${money(p.total)}`)), purchaseBadge(p.status)))));
  out.push(latest);
  return out;
}

function priceAlertsPanel(alerts) {
  const panel = h('div', { class: 'panel' }, h('div', { class: 'panel-title' }, 'Subidas de precio recientes'), h('p', { class: 'panel-sub' }, 'Ingredientes cuyo coste ha subido un 5 % o más en los últimos 30 días, y cuánto encarece cada plato.'));
  panel.append(
    h('div', { class: 'alert-list' }, alerts.map((a) => {
      const sym = UNITS[a.consumptionUnit].symbol;
      return h('div', { class: 'alert-item', style: 'align-items:flex-start' },
        h('div', null,
          h('div', { class: 'alert-name' }, a.name),
          h('div', { class: 'alert-detail' }, `${moneyUnit(a.previousCostPerUnit)} → ${moneyUnit(a.costPerUnit)} por ${sym} · ${dateShort(a.recordedAt)}`),
          a.recipes.length === 0
            ? h('div', { class: 'alert-detail' }, 'No se usa en ninguna receta.')
            : h('div', { class: 'alert-detail' }, 'Afecta a: ', a.recipes.flatMap((r, i) => [i ? ', ' : null, h('a', { href: `#/kitchen/recipes/${r.id}` }, r.name), ` (+${money(r.costIncreasePerServing)} por ración)`])),
        ),
        changeBadge(a.changePct),
      );
    })),
  );
  return panel;
}

function legend(color, text) {
  const dot = h('i');
  dot.style.background = color;
  return h('span', null, dot, text);
}

function avgTone(d) {
  // El Food Cost medio se compara con la media de los objetivos de los platos con precio.
  const priced = d.dishes.filter((x) => x.foodCostPct !== null);
  const avgTarget = Decimal.sum(priced.map((x) => Decimal.parse(x.targetFoodCostPct))).div(priced.length);
  const s = foodCostStatus(d.avgFoodCostPct, avgTarget.toString());
  return s === 'good' ? 'good' : s === 'warn' ? 'warn' : 'bad';
}

async function loadDemo(btn, reload) {
  btn.disabled = true;
  try {
    const r = await api.loadDemo();
    toast(`Cargados ${r.ingredients} ingredientes y ${r.recipes} recetas de demostración`);
    reload();
  } catch (e) {
    toast(e.message, 'error');
    btn.disabled = false;
  }
}
