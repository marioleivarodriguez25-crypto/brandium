// Pestaña Recetas: listado con coste, Food Cost y margen de cada plato.
import { api } from '../api.js';
import { h, clear, icon, money, pct } from '../dom.js';
import { confirmDialog, demoBadge, demoBanner, emptyState, errorState, foodCostBadge, loadingState, toast } from '../ui.js';

export function mount(container) {
  const root = h('div', { class: 'stack' }, loadingState());
  container.append(root);
  let query = '';

  async function load() {
    clear(root).append(loadingState());
    try {
      const [recipes, ingredients] = await Promise.all([api.recipes(), api.ingredients()]);
      draw(recipes, ingredients);
    } catch (e) {
      clear(root).append(errorState(e, load));
    }
  }

  function draw(recipes, ingredients) {
    clear(root);
    if (recipes.some((r) => r.isDemo)) root.append(demoBanner(load));
    if (recipes.length === 0) {
      root.append(
        ingredients.length === 0
          ? emptyState({
              title: 'Crea tu primera receta en dos pasos',
              text: '1) Da de alta los ingredientes que compras, con su precio. 2) Combínalos en un plato. Brandium calculará el coste, el Food Cost y el precio recomendado.',
              actions: [h('a', { class: 'btn btn-primary', href: '#/kitchen/ingredients?new' }, 'Crear un ingrediente'), h('button', { class: 'btn', type: 'button', onClick: loadDemo }, 'Cargar datos de demostración')],
            })
          : emptyState({ title: 'Aún no hay recetas', text: `Tienes ${ingredients.length} ingrediente${ingredients.length === 1 ? '' : 's'}. Crea un plato y verás su coste al instante.`, actions: [h('a', { class: 'btn btn-primary', href: '#/kitchen/recipes/new' }, 'Crear mi primera receta')] }),
      );
      return;
    }
    const search = h('input', { class: 'input', type: 'search', placeholder: 'Buscar por nombre o categoría', 'aria-label': 'Buscar recetas', value: query });
    const host = h('div');
    search.addEventListener('input', () => {
      query = search.value;
      drawTable(host, recipes);
    });
    root.append(h('div', { class: 'toolbar' }, search, h('a', { class: 'btn btn-primary', href: '#/kitchen/recipes/new' }, icon('plus', { size: 16, cls: '' }), 'Nueva receta')), host);
    drawTable(host, recipes);
  }

  function drawTable(host, recipes) {
    clear(host);
    const q = query.trim().toLowerCase();
    const rows = recipes.filter((r) => !q || r.name.toLowerCase().includes(q) || r.category.toLowerCase().includes(q));
    if (rows.length === 0) return void host.append(h('div', { class: 'notice' }, `Ninguna receta coincide con "${query}".`));
    host.append(
      h('div', { class: 'table-wrap' }, h('table', null,
        h('thead', null, h('tr', null, ['Plato', 'Coste / ración', 'Precio (con IVA)', 'Food Cost', 'Margen bruto', ''].map((t, i) => h('th', { class: i > 0 && i < 5 ? 'r' : '' }, t)))),
        h('tbody', null, rows.map((r) =>
          h('tr', { class: 'clickable', onClick: (e) => { if (!e.target.closest('button')) location.hash = `#/kitchen/recipes/${r.id}`; } },
            h('td', null, h('a', { class: 'name-cell', href: `#/kitchen/recipes/${r.id}`, style: 'color:inherit' }, r.name), ' ', r.isDemo ? demoBadge() : null, h('span', { class: 'sub' }, `${r.category} · ${r.servings} ración${r.servings === 1 ? '' : 'es'}`)),
            h('td', { class: 'r num' }, money(r.costPerServing)),
            h('td', { class: 'r num' }, r.sellingPriceGross === null ? h('span', { class: 'muted' }, 'Sin precio') : money(r.sellingPriceGross)),
            h('td', { class: 'r' }, foodCostBadge(r.current?.foodCostPct ?? null, r.targetFoodCostPct)),
            h('td', { class: 'r num' }, r.current ? [money(r.current.grossMarginPerServing), h('span', { class: 'sub' }, pct(r.current.grossMarginPct))] : h('span', { class: 'muted' }, '—')),
            h('td', null, h('div', { class: 'row-actions' }, h('button', { class: 'btn btn-sm btn-ghost', type: 'button', 'aria-label': `Eliminar ${r.name}`, onClick: () => remove(r) }, icon('trash', { size: 16, cls: '' })))),
          ),
        )),
      )),
    );
  }

  async function remove(r) {
    const ok = await confirmDialog({ title: 'Eliminar receta', message: `¿Eliminar "${r.name}"? Esta acción no se puede deshacer.`, confirmLabel: 'Eliminar', danger: true });
    if (!ok) return;
    try {
      await api.deleteRecipe(r.id);
      toast('Receta eliminada');
      load();
    } catch (e) {
      toast(e.message, 'error');
    }
  }

  async function loadDemo(e) {
    e.currentTarget.disabled = true;
    try {
      const r = await api.loadDemo();
      toast(`Cargados ${r.ingredients} ingredientes y ${r.recipes} recetas de demostración`);
      load();
    } catch (err) {
      toast(err.message, 'error');
      e.currentTarget.disabled = false;
    }
  }

  load();
}
