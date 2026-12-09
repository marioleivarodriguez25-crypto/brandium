// Proveedores: listado, alta/edición, borrado protegido y ficha con historial de compras y precios.
import { api, ApiError } from '../api.js';
import { UNITS } from '/shared/engine/index.js';
import { validateSupplierInput } from '/shared/validationPurchasing.js';
import { h, clear, icon, money, moneyUnit, qty, dateOnly } from '../dom.js';
import { field, textInput, applyErrors } from '../forms.js';
import { confirmDialog, emptyState, errorState, kpi, loadingState, openDialog, toast } from '../ui.js';
import { purchaseBadge } from './purchasesTab.js';

export function mount(container) {
  const root = h('div', { class: 'stack' }, loadingState());
  container.append(root);
  let all = [];
  let query = '';

  async function load() {
    try {
      all = await api.suppliers();
      draw();
    } catch (e) {
      clear(root).append(errorState(e, () => { clear(root).append(loadingState()); load(); }));
    }
  }

  function draw() {
    clear(root);
    if (all.length === 0) {
      root.append(emptyState({ title: 'Aún no hay proveedores', text: 'Crea tus proveedores con los datos que quieras guardar: solo el nombre es obligatorio. Después podrás asociarles ingredientes y registrar compras.', actions: [h('button', { class: 'btn btn-primary', type: 'button', onClick: () => openForm(null) }, 'Crear mi primer proveedor')] }));
      return;
    }
    const search = h('input', { class: 'input', type: 'search', placeholder: 'Buscar proveedor', 'aria-label': 'Buscar proveedores', value: query });
    const host = h('div');
    search.addEventListener('input', () => { query = search.value; drawTable(host); });
    root.append(h('div', { class: 'toolbar' }, search, h('button', { class: 'btn btn-primary', type: 'button', onClick: () => openForm(null) }, icon('plus', { size: 16, cls: '' }), 'Nuevo proveedor')), host);
    drawTable(host);
  }

  function drawTable(host) {
    clear(host);
    const q = query.trim().toLowerCase();
    const rows = all.filter((s) => !q || [s.name, s.contactName ?? '', s.email ?? ''].some((t) => t.toLowerCase().includes(q)));
    if (rows.length === 0) { host.append(h('div', { class: 'notice' }, `Ningún proveedor coincide con "${query}".`)); return; }
    host.append(h('div', { class: 'table-wrap' }, h('table', null,
      h('thead', null, h('tr', null, ['Proveedor', 'Contacto', 'Ingredientes', 'Compras', 'Estado', ''].map((t, i) => h('th', { class: i === 2 || i === 3 ? 'r' : '' }, t)))),
      h('tbody', null, rows.map((s) => h('tr', null,
        h('td', null, h("a", { class: "name-cell", href: `#/purchases/suppliers/${s.id}` }, s.name), s.taxId ? h('span', { class: 'sub' }, s.taxId) : null),
        h('td', null, s.contactName ?? h('span', { class: 'muted' }, '—'), [s.phone, s.email].filter(Boolean).map((t) => h('span', { class: 'sub' }, t))),
        h('td', { class: 'r num' }, String(s.ingredientCount)),
        h('td', { class: 'r num' }, String(s.purchaseCount)),
        h('td', null, h('span', { class: `badge ${s.active ? 'good' : ''}` }, s.active ? 'Activo' : 'Inactivo')),
        h('td', null, h('div', { class: 'row-actions' },
          h('button', { class: 'btn btn-sm btn-ghost', type: 'button', 'aria-label': `Editar ${s.name}`, onClick: () => openForm(s) }, icon('edit', { size: 16, cls: '' })),
          h('button', { class: 'btn btn-sm btn-ghost', type: 'button', 'aria-label': `Eliminar ${s.name}`, onClick: () => remove(s) }, icon('trash', { size: 16, cls: '' })))),
      ))),
    )));
  }

  async function remove(s) {
    const ok = await confirmDialog({ title: 'Eliminar proveedor', message: `¿Eliminar "${s.name}"? Solo es posible si no tiene compras ni ingredientes asociados.`, confirmLabel: 'Eliminar', danger: true });
    if (!ok) return;
    try { await api.deleteSupplier(s.id); toast('Proveedor eliminado'); load(); } catch (e) {
      if (e instanceof ApiError && e.status === 409) await confirmDialog({ title: 'No se puede eliminar', message: [e.message], confirmLabel: 'Entendido' });
      else toast(e.message, 'error');
    }
  }

  function openForm(existing) {
    const v = existing ?? { name: '', taxId: '', contactName: '', phone: '', email: '', address: '', notes: '', active: true };
    const f = {
      name: field({ label: 'Nombre comercial', control: textInput(v.name, { maxlength: 120 }), span2: true }),
      taxId: field({ label: 'CIF/NIF (opcional)', hint: 'Solo si quieres guardarlo. Brandium no lo inventa ni lo valida contra Hacienda.', control: textInput(v.taxId ?? '', { maxlength: 40 }) }),
      contactName: field({ label: 'Persona de contacto', control: textInput(v.contactName ?? '', { maxlength: 120 }) }),
      phone: field({ label: 'Teléfono', control: textInput(v.phone ?? '', { maxlength: 30, inputmode: 'tel' }) }),
      email: field({ label: 'Correo electrónico', control: textInput(v.email ?? '', { maxlength: 160, inputmode: 'email' }) }),
      address: field({ label: 'Dirección', control: textInput(v.address ?? '', { maxlength: 240 }), span2: true }),
      notes: field({ label: 'Observaciones', control: textInput(v.notes ?? '', { maxlength: 1000 }), span2: true }),
    };
    const active = h('input', { type: 'checkbox', id: 'sup-active', checked: v.active });
    const form = h('form', { id: 'sup-form', novalidate: true }, h('div', { class: 'form-grid' }, Object.values(f).map((x) => x.el), h('div', { class: 'chk span-2' }, active, h('label', { for: 'sup-active' }, 'Proveedor activo (los inactivos no aparecen al crear compras nuevas)'))));
    const save = h('button', { class: 'btn btn-primary', type: 'submit', form: 'sup-form' }, existing ? 'Guardar cambios' : 'Crear proveedor');
    const { close } = openDialog({ title: existing ? 'Editar proveedor' : 'Nuevo proveedor', body: form, footer: [h('button', { class: 'btn', type: 'button', onClick: () => close() }, 'Cancelar'), save] });
    f.name.control.focus();
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const data = Object.fromEntries(Object.entries(f).map(([k, x]) => [k, x.control.value]));
      data.active = active.checked;
      const local = validateSupplierInput(data);
      if (!local.ok) { applyErrors(f, local.errors); form.querySelector('.invalid')?.focus(); return; }
      save.disabled = true;
      try {
        if (existing) await api.updateSupplier(existing.id, data); else await api.createSupplier(data);
        close(); toast(existing ? 'Proveedor actualizado' : 'Proveedor creado'); load();
      } catch (err) {
        save.disabled = false;
        if (err instanceof ApiError && (err.status === 400 || err.status === 409) && Object.keys(err.fields).length) { applyErrors(f, err.fields); form.querySelector('.invalid')?.focus(); }
        else toast(err.message, 'error');
      }
    });
  }

  load();
}

// ───────── Ficha del proveedor ─────────

export function mountDetail(container, { id }) {
  const root = h('div', null, loadingState());
  container.append(root);
  (async () => {
    try {
      const d = await api.supplier(id);
      clear(root);
      const s = d.supplier;
      root.append(
        h('a', { href: '#/purchases/suppliers', class: 'muted', style: 'font-size:13px' }, '← Proveedores'),
        h('div', { class: 'page-head', style: 'margin-top:8px' }, h('div', null, h('h1', { class: 'page-title' }, s.name), h('div', { class: 'status-line', style: 'margin-top:6px' }, h('span', { class: `badge ${s.active ? 'good' : ''}` }, s.active ? 'Activo' : 'Inactivo'))), h('div', { class: 'page-actions' }, h('a', { class: 'btn btn-primary', href: '#/purchases/orders/new' }, 'Nueva compra'))),
        h('div', { class: 'stack' },
          h('div', { class: 'grid grid-kpi grid-kpi-3' },
            kpi({ label: 'Compras recibidas', value: String(d.totals.receivedCount) }),
            kpi({ label: 'Gastado (base imponible)', value: money(d.totals.receivedNet), note: 'Solo compras recibidas' }),
            kpi({ label: 'Gastado (con IVA)', value: money(d.totals.receivedTotal) })),
          h('div', { class: 'panel' }, h('div', { class: 'panel-title' }, 'Datos'), h('dl', { class: 'detail-grid' },
            ...[['CIF/NIF', s.taxId], ['Persona de contacto', s.contactName], ['Teléfono', s.phone], ['Correo electrónico', s.email], ['Dirección', s.address], ['Observaciones', s.notes]].flatMap(([k, val]) => [h('dt', null, k), h('dd', null, val || h('span', { class: 'muted' }, 'Sin indicar'))]))),
          h('div', { class: 'panel' }, h('div', { class: 'panel-title' }, 'Ingredientes asociados'), d.ingredients.length === 0 ? h('p', { class: 'muted' }, 'Ningún ingrediente tiene a este proveedor como habitual. Puedes asignarlo al editar un ingrediente.') : h('div', { class: 'status-line', style: 'margin-top:8px' }, d.ingredients.map((i) => h('span', { class: 'badge info' }, i.name)))),
          h('div', { class: 'panel' }, h('div', { class: 'panel-title' }, 'Historial de compras'), d.purchases.length === 0 ? h('p', { class: 'muted' }, 'Todavía no hay compras de este proveedor.') : h('div', { class: 'table-wrap', style: 'margin-top:10px' }, h('table', null,
            h('thead', null, h('tr', null, ['Fecha', 'Documento', 'Estado', 'Base', 'Total'].map((t, i) => h('th', { class: i > 2 ? 'r' : '' }, t)))),
            h('tbody', null, d.purchases.map((p) => h('tr', { class: 'clickable', onClick: () => { location.hash = `#/purchases/orders/${p.id}`; } }, h('td', { class: 'num' }, h('a', { href: `#/purchases/orders/${p.id}` }, dateOnly(p.date))), h('td', { class: 'muted' }, p.documentNumber ?? '—'), h('td', null, purchaseBadge(p.status)), h('td', { class: 'r num' }, money(p.net)), h('td', { class: 'r num' }, h('strong', null, money(p.total))))))))),
          h('div', { class: 'panel' }, h('div', { class: 'panel-title' }, 'Precios históricos'), h('p', { class: 'panel-sub' }, 'Precio efectivo (tras descuento, sin IVA) de cada línea de compras recibidas, en una unidad comparable.'), d.priceHistory.length === 0 ? h('p', { class: 'muted' }, 'Aún no hay compras recibidas con precios.') : h('div', { class: 'table-wrap' }, h('table', null,
            h('thead', null, h('tr', null, ['Fecha', 'Ingrediente', 'Cantidad', 'Precio línea', 'Precio comparable'].map((t, i) => h('th', { class: i >= 2 ? 'r' : '' }, t)))),
            h('tbody', null, d.priceHistory.map((p) => h('tr', null, h('td', { class: 'num' }, dateOnly(p.date)), h('td', null, p.ingredientName, p.documentNumber ? h('span', { class: 'sub' }, `Doc. ${p.documentNumber}`) : null), h('td', { class: 'r num' }, `${qty(p.quantity)} ${UNITS[p.unit].symbol}`), h('td', { class: 'r num' }, `${moneyUnit(p.unitPrice)} / ${UNITS[p.unit].symbol}`, Number(p.discountPct) > 0 ? h('span', { class: 'sub' }, `Dto. ${qty(p.discountPct)} %`) : null), h('td', { class: 'r num' }, h('strong', null, `${moneyUnit(p.pricePerComparable)} / ${UNITS[p.comparableUnit].symbol}`)))))))),
        ),
      );
    } catch (e) {
      clear(root).append(e instanceof ApiError && e.status === 404 ? h('div', { class: 'empty' }, h('h2', null, 'Proveedor no encontrado'), h('a', { class: 'btn btn-primary', href: '#/purchases/suppliers' }, 'Volver a proveedores')) : errorState(e));
    }
  })();
}
