// Pestaña Compras: listado con filtros y totales.
import { api } from '../api.js';
import { h, clear, money, dateOnly } from '../dom.js';
import { select } from '../forms.js';
import { emptyState, errorState, kpi, loadingState } from '../ui.js';

export const STATUS = {
  pending: { label: 'Pendiente', cls: 'warn' },
  received: { label: 'Recibida', cls: 'good' },
  voided: { label: 'Anulada', cls: 'out' },
};

export function purchaseBadge(status) {
  const s = STATUS[status];
  return h('span', { class: `badge ${s.cls}` }, s.label);
}

export function mount(container) {
  const root = h('div', { class: 'stack' }, loadingState());
  container.append(root);
  const f = { supplierId: '', status: '', from: '', to: '', q: '' };
  let suppliers = [];

  async function init() {
    try {
      suppliers = await api.suppliers();
      await draw();
    } catch (e) {
      clear(root).append(errorState(e, () => { clear(root).append(loadingState()); init(); }));
    }
  }

  async function draw() {
    const supplier = select([{ value: '', label: 'Todos los proveedores' }, ...suppliers.map((s) => ({ value: s.id, label: s.name }))], f.supplierId);
    supplier.setAttribute('aria-label', 'Filtrar por proveedor');
    const status = select([{ value: '', label: 'Todos los estados' }, ...Object.entries(STATUS).map(([value, s]) => ({ value, label: s.label }))], f.status);
    status.setAttribute('aria-label', 'Filtrar por estado');
    const from = h('input', { class: 'input', type: 'date', value: f.from, 'aria-label': 'Desde' });
    const to = h('input', { class: 'input', type: 'date', value: f.to, 'aria-label': 'Hasta' });
    const q = h('input', { class: 'input', type: 'search', placeholder: 'Buscar proveedor o nº de documento', value: f.q, 'aria-label': 'Buscar compras' });
    const host = h('div', { class: 'stack' });
    let timer;
    const refresh = () => {
      f.supplierId = supplier.value; f.status = status.value; f.from = from.value; f.to = to.value; f.q = q.value;
      clearTimeout(timer);
      timer = setTimeout(() => load(host), 200);
    };
    for (const el of [supplier, status, from, to]) el.addEventListener('change', refresh);
    q.addEventListener('input', refresh);
    clear(root).append(
      h('div', { class: 'toolbar' }, h('div', { class: 'toolbar-filters' }, q, supplier, status, h('label', { class: 'muted', style: 'font-size:12.5px' }, 'Desde ', from), h('label', { class: 'muted', style: 'font-size:12.5px' }, 'Hasta ', to)), h('a', { class: 'btn btn-primary', href: '#/purchases/orders/new' }, 'Nueva compra')),
      host,
    );
    await load(host);
  }

  async function load(host) {
    clear(host).append(loadingState(2));
    try {
      const data = await api.purchases(f);
      clear(host);
      const filtered = Object.values(f).some(Boolean);
      if (data.purchases.length === 0) {
        host.append(filtered
          ? h('div', { class: 'notice' }, 'Ninguna compra coincide con los filtros.')
          : emptyState({ title: 'Aún no hay compras', text: 'Registra una compra con sus líneas. Mientras esté pendiente no toca el inventario; al recibirla, suma existencias y actualiza el coste de los ingredientes.', actions: [h('a', { class: 'btn btn-primary', href: '#/purchases/orders/new' }, 'Registrar mi primera compra')] }));
        return;
      }
      const t = data.totals;
      host.append(
        h('div', { class: 'grid grid-kpi grid-kpi-3' },
          kpi({ label: 'Compras recibidas', value: money(t.receivedNet), note: `Base imponible · ${money(t.receivedTotal)} con IVA` }),
          kpi({ label: 'Pendientes de recibir', value: String(t.pendingCount), tone: t.pendingCount ? 'warn' : null, note: `${money(t.pendingTotal)} con IVA · aún no afectan al inventario` }),
          kpi({ label: 'Compras listadas', value: String(t.count), note: 'Según los filtros aplicados' }),
        ),
        h('div', { class: 'table-wrap' }, h('table', null,
          h('thead', null, h('tr', null, ['Fecha', 'Proveedor', 'Documento', 'Estado', 'Líneas', 'Base imponible', 'Total'].map((x, i) => h('th', { class: i >= 4 ? 'r' : '' }, x)))),
          h('tbody', null, data.purchases.map((p) => h('tr', { class: 'clickable', onClick: () => { location.hash = `#/purchases/orders/${p.id}`; } },
            h('td', { class: 'num' }, h('a', { href: `#/purchases/orders/${p.id}`, onClick: (e) => e.stopPropagation() }, dateOnly(p.date))),
            h('td', null, p.supplierName),
            h('td', { class: 'muted' }, p.documentNumber ?? '—'),
            h('td', null, purchaseBadge(p.status)),
            h('td', { class: 'r num' }, String(p.lines.length)),
            h('td', { class: 'r num' }, money(p.totals.net)),
            h('td', { class: 'r num' }, h('strong', null, money(p.totals.total))),
          ))),
        )),
      );
    } catch (e) {
      clear(host).append(errorState(e, () => load(host)));
    }
  }

  init();
}
