// Compras y proveedores: contenedor con pestañas (Compras · Proveedores · Comparador).
import { h } from '../dom.js';
import * as ordersTab from './purchasesTab.js';
import * as suppliersTab from './suppliersTab.js';
import * as compareTab from './compareTab.js';

const TABS = [
  { id: 'orders', label: 'Compras', href: '#/purchases/orders', mod: ordersTab },
  { id: 'suppliers', label: 'Proveedores', href: '#/purchases/suppliers', mod: suppliersTab },
  { id: 'compare', label: 'Comparador', href: '#/purchases/compare', mod: compareTab },
];

export function mount(container, tabId) {
  const tab = TABS.find((t) => t.id === tabId) ?? TABS[0];
  container.append(
    h('div', { class: 'page-head' }, h('div', null, h('div', { class: 'eyebrow' }, 'Compras y proveedores'), h('h1', { class: 'page-title' }, 'Lo que compras y a quién'), h('p', { class: 'page-sub' }, 'Registra compras, recíbelas para alimentar el inventario y los costes, y compara proveedores por precio real por kilo, litro o unidad.'))),
    h('nav', { class: 'tabs', 'aria-label': 'Secciones de Compras' }, TABS.map((t) => h('a', { class: 'tab', href: t.href, 'aria-current': t.id === tab.id ? 'page' : null }, t.label))),
  );
  const content = h('div');
  container.append(content);
  tab.mod.mount(content);
}
