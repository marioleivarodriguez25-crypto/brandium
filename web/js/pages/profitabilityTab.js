// Pestaña Rentabilidad: margen por plato con datos reales; popularidad solo si existen ventas.
// En la Fase 1 NO hay fuente de ventas, así que la clasificación de ingeniería de menú se declara no disponible.
import { api } from '../api.js';
import { Decimal } from '/shared/engine/index.js';
import { h, clear, money, pct } from '../dom.js';
import { barChart, demoBanner, emptyState, errorState, foodCostStatus, loadingState } from '../ui.js';

export function mount(container) {
  const root = h('div', { class: 'stack' }, loadingState());
  container.append(root);

  async function load() {
    clear(root).append(loadingState());
    try {
      draw(await api.recipes());
    } catch (e) {
      clear(root).append(errorState(e, load));
    }
  }

  function draw(recipes) {
    clear(root);
    if (recipes.some((r) => r.isDemo)) root.append(demoBanner(load));
    const priced = recipes.filter((r) => r.current && r.current.grossMarginPct !== null);
    if (priced.length === 0) {
      root.append(emptyState({ title: 'Sin platos con precio de venta', text: 'La rentabilidad se calcula a partir del precio de venta de cada plato. Añade precios a tus recetas para ver aquí su margen.', actions: [h('a', { class: 'btn btn-primary', href: '#/kitchen/recipes' }, 'Ir a recetas')] }));
      root.append(availabilityPanel());
      return;
    }
    const sorted = [...priced].sort((a, b) => Decimal.parse(b.current.grossMarginPerServing).cmp(a.current.grossMarginPerServing));
    root.append(
      h('div', { class: 'grid grid-2' },
        h('div', { class: 'panel' }, h('div', { class: 'panel-title' }, 'Beneficio bruto por ración'), h('p', { class: 'panel-sub' }, 'Lo que deja cada ración tras los ingredientes (sin IVA). Ordenado de mayor a menor.'),
          barChart(sorted.map((r) => ({ label: r.name, value: Decimal.parse(r.current.grossMarginPerServing).toNumber(), valueText: money(r.current.grossMarginPerServing) })))),
        h('div', { class: 'panel' }, h('div', { class: 'panel-title' }, 'Margen bruto %'), h('p', { class: 'panel-sub' }, 'Porcentaje del precio sin IVA que queda tras los ingredientes.'),
          barChart(sorted.map((r) => ({ label: r.name, value: Decimal.parse(r.current.grossMarginPct).toNumber(), valueText: pct(r.current.grossMarginPct), tone: foodCostStatus(r.current.foodCostPct, r.targetFoodCostPct) })), { max: 100 })),
      ),
      h('div', { class: 'table-wrap' }, h('table', null,
        h('thead', null, h('tr', null, ['Plato', 'Precio sin IVA', 'Coste / ración', 'Margen / ración', 'Margen %', 'Food Cost'].map((t, i) => h('th', { class: i ? 'r' : '' }, t)))),
        h('tbody', null, sorted.map((r) => h('tr', null,
          h('td', null, h('a', { href: `#/kitchen/recipes/${r.id}`, class: 'name-cell', style: 'color:inherit' }, r.name), h('span', { class: 'sub' }, r.category)),
          h('td', { class: 'r num' }, money(r.current.netPrice)),
          h('td', { class: 'r num' }, money(r.costPerServing)),
          h('td', { class: 'r num' }, money(r.current.grossMarginPerServing)),
          h('td', { class: 'r num' }, pct(r.current.grossMarginPct)),
          h('td', { class: 'r num' }, h('span', { class: `badge ${foodCostStatus(r.current.foodCostPct, r.targetFoodCostPct)}` }, pct(r.current.foodCostPct))),
        ))),
      )),
      availabilityPanel(),
    );
    const without = recipes.length - priced.length;
    if (without > 0) root.append(h('div', { class: 'notice warn' }, `${without} plato${without === 1 ? '' : 's'} sin precio de venta no aparece${without === 1 ? '' : 'n'} en este análisis.`));
  }

  function availabilityPanel() {
    return h('div', { class: 'panel' },
      h('div', { class: 'panel-title' }, 'Rentabilidad y popularidad de la carta'),
      h('p', { class: 'panel-sub' }, 'Clasificación en estrellas, caballos de batalla, puzles y perros.'),
      h('div', { class: 'notice warn' }, 'No disponible todavía: el análisis de popularidad necesita las unidades vendidas de cada plato y Brandium aún no tiene datos de ventas. No se estima ni se inventa nada.'),
      h('div', { class: 'quadrants' },
        h('div', { class: 'quadrant' }, h('strong', null, 'Estrellas'), h('span', null, 'Muy vendidos y muy rentables')),
        h('div', { class: 'quadrant' }, h('strong', null, 'Caballos de batalla'), h('span', null, 'Muy vendidos, poco rentables')),
        h('div', { class: 'quadrant' }, h('strong', null, 'Puzles'), h('span', null, 'Poco vendidos, muy rentables')),
        h('div', { class: 'quadrant' }, h('strong', null, 'Perros'), h('span', null, 'Poco vendidos y poco rentables')),
      ),
    );
  }

  load();
}
