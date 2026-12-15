// Brandium Kitchen: contenedor con pestañas (Recetas · Ingredientes · Rentabilidad).
import { h } from '../dom.js';
import * as recipesTab from './recipesTab.js';
import * as ingredientsTab from './ingredientsTab.js';
import * as profitabilityTab from './profitabilityTab.js';

const TABS = [
  { id: 'recipes', label: 'Recetas', href: '#/kitchen/recipes', mod: recipesTab },
  { id: 'ingredients', label: 'Ingredientes', href: '#/kitchen/ingredients', mod: ingredientsTab },
  { id: 'profitability', label: 'Rentabilidad', href: '#/kitchen/profitability', mod: profitabilityTab },
];

export function mount(container, tabId) {
  const tab = TABS.find((t) => t.id === tabId) ?? TABS[0];
  container.append(
    h('div', { class: 'page-head' }, h('div', null, h('div', { class: 'eyebrow' }, 'Brandium Kitchen'), h('h1', { class: 'page-title' }, 'Costes y rentabilidad de tus platos'), h('p', { class: 'page-sub' }, 'Introduce lo que pagas por cada ingrediente y Brandium calcula el coste real de cada plato, su Food Cost y el precio que te conviene.'))),
    h('nav', { class: 'tabs', 'aria-label': 'Secciones de Kitchen' }, TABS.map((t) => h('a', { class: 'tab', href: t.href, 'aria-current': t.id === tab.id ? 'page' : null }, t.label))),
  );
  const content = h('div');
  container.append(content);
  tab.mod.mount(content);
}
