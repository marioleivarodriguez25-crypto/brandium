// Dashboard inicial: todos los indicadores salen de las recetas reales guardadas.
import { api } from '../api.js';
import { Decimal, UNITS } from '/shared/engine/index.js';
import { h, money, moneyUnit, pct, qty, clear, dateShort, dateOnly } from '../dom.js';
import { statusBadge } from './inventory.js';
import { purchaseBadge } from './purchasesTab.js';
import { barChart, changeBadge, demoBanner, emptyState, errorState, foodCostStatus, kpi, loadingState, toast } from '../ui.js';

export function mount(container) {
  container.append(
    h('div', { class: 'page-head' }, h('div', null, h('div', { class: 'eyebrow' }, 'Resumen'), h('h1', { class: 'page-title' }, 'Dashboard'), h('p', { class: 'page-sub' }, 'El estado de tus platos de un vistazo. Todos los datos salen de las recetas que has creado.'))),
  );
  const body = h('div', { class: 'stack' }, loadingState(2));
  container.append(body);
  load(body);
}

async function load(body) {
  try {
    const d = await api.dashboard();
    clear(body);
    const reload = () => {
      clear(body);
      body.append(loadingState(2));
      load(body);
    };
    body.append(...render(d, reload));
  } catch (e) {
    clear(body);
    body.append(errorState(e, () => load(body)));
  }
}

function render(d, reload) {
  const parts = [];
  if (d.hasDemoData) parts.push(demoBanner(() => reload()));

  if (d.ingredientCount === 0 && d.recipeCount === 0) {
    parts.push(
      emptyState({
        title: 'Empieza por tu primer ingrediente',
        text: 'Brandium calcula el coste real de tus platos a partir de lo que pagas por cada ingrediente. Crea un ingrediente, después un plato, y verás aquí tu Food Cost y tu margen.',
        actions: [
          h('a', { class: 'btn btn-primary', href: '#/kitchen/ingredients?new' }, 'Crear mi primer ingrediente'),
          h('button', { class: 'btn', type: 'button', onClick: (e) => loadDemo(e.currentTarget, reload) }, 'Explorar con datos de demostración'),
        ],
      }),
    );
    return parts;
  }

  if (d.recipeCount === 0) {
    parts.push(
      emptyState({
        title: 'Ya tienes ingredientes. Ahora crea tu primer plato',
        text: `Tienes ${d.ingredientCount} ingrediente${d.ingredientCount === 1 ? '' : 's'}. Combínalos en una receta para ver el coste por ración, el Food Cost y el precio recomendado.`,
        actions: [h('a', { class: 'btn btn-primary', href: '#/kitchen/recipes/new' }, 'Crear mi primera receta')],
      }),
    );
    return parts;
  }

  const hasPriced = d.withPriceCount > 0;
  const avgStatus = hasPriced ? avgTone(d) : null;
  parts.push(
    h(
      'div',
      { class: 'grid grid-kpi' },
      kpi({ label: 'Recetas creadas', value: String(d.recipeCount), note: `${d.ingredientCount} ingrediente${d.ingredientCount === 1 ? '' : 's'} en tu catálogo` }),
      kpi({ label: 'Coste medio por plato', value: money(d.avgCostPerServing), note: 'Media simple del coste por ración de todos los platos' }),
      kpi({ label: 'Food Cost medio', value: hasPriced ? pct(d.avgFoodCostPct) : '—', tone: avgStatus, note: hasPriced ? 'Coste ÷ precio de venta sin IVA, media de platos con precio' : 'Ningún plato tiene precio de venta todavía' }),
      kpi({ label: 'Margen bruto medio', value: hasPriced ? pct(d.avgGrossMarginPct) : '—', note: hasPriced ? `${money(d.avgGrossMarginPerServing)} de media por ración, antes de personal y otros gastos` : 'Añade precios de venta para calcularlo' }),
    ),
  );

  if (d.withoutPriceCount > 0) {
    parts.push(h('div', { class: 'notice warn' }, `${d.withoutPriceCount} plato${d.withoutPriceCount === 1 ? '' : 's'} sin precio de venta: ${d.withoutPriceCount === 1 ? 'no cuenta' : 'no cuentan'} en el Food Cost ni en el margen medios. Los costes medios sí los incluyen.`));
  }

  const high = h('div', { class: 'panel' }, h('div', { class: 'panel-title' }, 'Platos con Food Cost elevado'), h('p', { class: 'panel-sub' }, 'Platos cuyo Food Cost supera el objetivo que fijaste para ellos.'));
  if (d.aboveTarget.length === 0) {
    high.append(h('p', { class: 'muted' }, hasPriced ? 'Ningún plato supera su objetivo de Food Cost.' : 'Cuando tus platos tengan precio de venta, aquí verás los que superan su objetivo.'));
  } else {
    high.append(
      h(
        'div',
        { class: 'alert-list' },
        d.aboveTarget.map((a) => {
          const status = foodCostStatus(a.foodCostPct, a.targetFoodCostPct);
          const over = Decimal.parse(a.foodCostPct).sub(a.targetFoodCostPct);
          return h('a', { class: 'alert-item', href: `#/kitchen/recipes/${a.id}` }, h('div', null, h('div', { class: 'alert-name' }, a.name), h('div', { class: 'alert-detail' }, `${over.toFixed(1).replace('.', ',')} puntos sobre el objetivo de ${pct(a.targetFoodCostPct)}`)), h('span', { class: `badge ${status}` }, pct(a.foodCostPct)));
        }),
      ),
    );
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

  parts.push(h('div', { class: 'grid grid-2' }, high, chart));
  if (d.priceAlerts.length > 0) parts.push(priceAlertsPanel(d.priceAlerts));
  parts.push(...operationsPanels(d));
  return parts;
}

/** Inventario y compras: solo datos reales; sin movimientos ni compras se explica cómo empezar. */
function operationsPanels(d) {
  const inv = d.inventory;
  const pur = d.purchasing;
  const out = [];
  const hasInv = inv.summary.hasStockData;
  const hasPur = pur.latest.length > 0;
  out.push(
    h('div', { class: 'grid grid-kpi' },
      kpi({ label: 'Valor del inventario', value: hasInv ? money(inv.summary.totalValue) : '—', note: hasInv ? 'Existencias × último precio de compra' : 'Se calcula al recibir compras' }),
      kpi({ label: 'Stock bajo', value: hasInv ? String(inv.summary.lowCount) : '—', tone: hasInv && inv.summary.lowCount ? 'warn' : null, note: 'Ingredientes en su mínimo o por debajo' }),
      kpi({ label: 'Sin existencias', value: hasInv ? String(inv.summary.outCount) : '—', tone: hasInv && inv.summary.outCount ? 'bad' : null, note: 'Ingredientes agotados' }),
      kpi({ label: 'Compras del mes', value: hasPur ? money(pur.monthNet) : '—', note: hasPur ? `${pur.monthCount} recibida${pur.monthCount === 1 ? '' : 's'} · ${money(pur.monthTotal)} con IVA` : 'Registra tu primera compra' }),
    ),
  );
  const attention = h('div', { class: 'panel' }, h('div', { class: 'panel-title' }, 'Ingredientes que requieren atención'), h('p', { class: 'panel-sub' }, 'Agotados o en su stock mínimo.'));
  if (!hasInv) attention.append(h('p', { class: 'muted' }, 'Aún no hay movimientos de inventario. Recibe una compra para empezar a controlar existencias.'), h('a', { class: 'btn btn-sm', href: '#/purchases/orders/new', style: 'margin-top:10px' }, 'Registrar una compra'));
  else if (inv.attention.length === 0) attention.append(h('p', { class: 'muted' }, 'Todo el inventario está por encima de su mínimo.'));
  else attention.append(h('div', { class: 'alert-list' }, inv.attention.slice(0, 8).map((a) => h('a', { class: 'alert-item', href: '#/inventory' }, h('div', null, h('div', { class: 'alert-name' }, a.name), h('div', { class: 'alert-detail' }, `${qty(a.stock)} ${UNITS[a.unit].symbol}${Decimal.parse(a.minStock).isZero() ? '' : ` · mínimo ${qty(a.minStock)} ${UNITS[a.unit].symbol}`}`)), statusBadge(a.status)))));
  const spend = h('div', { class: 'panel' }, h('div', { class: 'panel-title' }, 'Gasto por proveedor'), h('p', { class: 'panel-sub' }, `Compras recibidas del mes en curso, sin IVA.`));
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
