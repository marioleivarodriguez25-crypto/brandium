// Finanzas: contenedor con pestañas (Resumen · Movimientos · Fianzas).
import { h } from '../dom.js';
import * as summaryTab from './financeSummary.js';
import * as entriesTab from './financeEntries.js';
import * as depositsTab from './financeDeposits.js';

const TABS = [
  { id: 'summary', label: 'Resumen', href: '#/finance/summary', mod: summaryTab },
  { id: 'entries', label: 'Movimientos', href: '#/finance/entries', mod: entriesTab },
  { id: 'deposits', label: 'Fianzas', href: '#/finance/deposits', mod: depositsTab },
];

export function mount(container, tabId) {
  const tab = TABS.find((t) => t.id === tabId) ?? TABS[0];
  container.append(
    h('div', { class: 'page-head' }, h('div', null, h('div', { class: 'eyebrow' }, 'Finanzas'), h('h1', { class: 'page-title' }, 'Cuánto entra, cuánto sale y qué queda'), h('p', { class: 'page-sub' }, 'Registra ingresos y gastos sin IVA. La materia prima no se apunta a mano: sale de las compras que has recibido.'))),
    h('nav', { class: 'tabs', 'aria-label': 'Secciones de Finanzas' }, TABS.map((t) => h('a', { class: 'tab', href: t.href, 'aria-current': t.id === tab.id ? 'page' : null }, t.label))),
  );
  const content = h('div');
  container.append(content);
  tab.mod.mount(content);
}
