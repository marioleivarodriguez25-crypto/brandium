// Proveedores: «Mis proveedores» (listado, alta/edición, borrado protegido
// y ficha con historial) y «Descubrir» (directorio de proveedores
// verificados por provincia y categoría, añadir en un toque y proponer).
import { api, ApiError, selectedLocationId } from '../api.js';
import {
  SPANISH_PROVINCES, SUPPLIER_DIRECTORY_CATEGORIES,
  SUPPLIER_DIRECTORY_CATEGORY_LABELS, DELIVERY_DAY_LABELS,
  SUPPLIER_SUGGESTION_STATUS_LABELS, provinceName,
  visibleDirectoryBlocks, markSupplierDirectoryEntryAdded,
} from '/shared/supplierDirectory.js';
import { canTenant } from '../session.js';
import { UNITS } from '/shared/engine/index.js';
import { validateSupplierInput } from '/shared/validationPurchasing.js';
import { h, clear, icon, money, moneyUnit, qty, dateOnly } from '../dom.js';
import { field, textInput, select, applyErrors } from '../forms.js';
import { confirmDialog, emptyState, errorState, kpi, loadingState, openDialog, toast } from '../ui.js';
import { purchaseBadge } from './purchasesTab.js';

function mountMine(container) {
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

// ───────── Descubrir: directorio de proveedores verificados ─────────

function mountDiscover(container) {
  const root = h('div', { class: 'stack' }, loadingState());
  container.append(root);
  const canWrite = canTenant('manager'); // employee lee, no añade ni propone
  const canManage = canTenant('admin'); // guardar la provincia del local: settings:write
  let province = '';
  let category = '';
  let query = '';
  let entries = [];
  let suggestions = [];
  let location = null; // local activo/principal y su provincia guardada
  let loadError = null;
  let searchTimer = null;

  const provinceLabel = (code) => (code ? provinceName(code) : 'todas las provincias');
  const minOrderText = (e) => (e.minOrderAmount ? `${money(e.minOrderAmount)}` : e.minOrderNote);
  const deliveryText = (e) => [
    e.deliveryDays?.length ? e.deliveryDays.map((d) => DELIVERY_DAY_LABELS[d]).join(', ') : null,
    e.deliveryWindow,
  ].filter(Boolean).join(' · ');

  async function fetchEntries() {
    const data = await api.supplierDirectory({ province, category, q: query });
    entries = data.entries ?? [];
  }

  async function load() {
    clear(root).append(loadingState());
    try {
      const [locs, sugg] = await Promise.all([
        api.locations().catch(() => ({ locations: [] })),
        api.supplierDirectorySuggestions().catch(() => ({ suggestions: [] })),
      ]);
      const list = locs.locations ?? [];
      location = list.find((l) => l.id === selectedLocationId())
        ?? list.find((l) => l.isPrimary) ?? list[0] ?? null;
      province = location?.provinceCode ?? '';
      suggestions = sugg.suggestions ?? [];
      await fetchEntries();
      loadError = null;
      draw();
    } catch (e) {
      loadError = e;
      clear(root).append(errorState(e, () => load()));
    }
  }

  async function refresh() {
    const host = root.querySelector('.directory-results');
    if (host) clear(host).append(loadingState(2));
    try {
      await fetchEntries();
      loadError = null;
      draw();
    } catch (e) {
      if (host) clear(host).append(errorState(e, () => refresh()));
      else toast(e.message, 'error');
    }
  }

  async function saveProvince() {
    if (!location || !province) return;
    try {
      const updated = await api.updateLocation(location.id, { provinceCode: province });
      location = { ...location, provinceCode: updated.provinceCode ?? province };
      toast(`Provincia de «${location.name}» guardada: ${provinceLabel(province)}`);
      draw();
    } catch (e) {
      toast(e.message, 'error');
    }
  }

  async function addEntry(entry, btn) {
    if (btn) btn.disabled = true;
    try {
      const r = await api.addSupplierFromDirectory(entry.id);
      // Desde la ficha de detalle, `entry` es otro objeto que el de la
      // tarjeta de la lista: hay que marcar también la copia listada para
      // que al repintar se vea «Añadido ✓».
      markSupplierDirectoryEntryAdded(entries, entry, r.supplier?.id ?? entry.addedSupplierId);
      toast(r.created
        ? `«${entry.name}» añadido a Mis proveedores`
        : `«${entry.name}» ya estaba en Mis proveedores`);
      draw();
    } catch (e) {
      if (btn) btn.disabled = false;
      // 409: ya hay un proveedor manual con ese nombre; no se fusiona nada.
      toast(e.message, 'error');
    }
  }

  function addButton(entry) {
    if (entry.alreadyAdded) {
      return h('button', { class: 'btn btn-sm', type: 'button', disabled: true }, 'Añadido ✓');
    }
    const btn = h('button', {
      class: 'btn btn-sm btn-primary', type: 'button', disabled: !canWrite,
      title: canWrite ? null : 'Tu rol es de solo lectura',
      onClick: () => addEntry(entry, btn),
    }, 'Añadir a mis proveedores');
    return btn;
  }

  function entryCard(entry) {
    const meta = [
      ['Reparte en', entry.provinces.map((p) => provinceName(p)).join(', ')],
      ['Pedido mínimo', minOrderText(entry)],
      ['Entrega', deliveryText(entry)],
      ['Contacto', [entry.contactName, entry.phone, entry.email].filter(Boolean).join(' · ')],
    ].filter(([, v]) => v);
    return h('article', { class: 'panel directory-card' },
      h('div', { class: 'directory-card-head' },
        h('h3', null, entry.name),
        h('div', { class: 'status-line' },
          entry.featured ? h('span', { class: 'badge good' }, 'Destacado') : null,
          entry.isExample ? h('span', { class: 'badge demo' }, 'Ejemplo') : null)),
      h('div', { class: 'status-line' },
        entry.categories.map((c) => h('span', { class: 'badge info' },
          SUPPLIER_DIRECTORY_CATEGORY_LABELS[c]))),
      entry.description ? h('p', { class: 'muted' }, entry.description) : null,
      h('dl', { class: 'detail-grid' },
        meta.flatMap(([k, v]) => [h('dt', null, k), h('dd', null, v)])),
      h('div', { class: 'directory-card-actions' },
        h('button', {
          class: 'btn btn-sm', type: 'button', onClick: () => openDetail(entry),
        }, 'Ver ficha'),
        addButton(entry)));
  }

  async function openDetail(entry) {
    let detail = entry;
    try {
      detail = await api.supplierDirectoryEntry(entry.id);
      Object.assign(entry, detail);
    } catch { /* se muestra la ficha ya cargada */ }
    const rows = [
      ['Qué vende', detail.description],
      ['Categorías', detail.categories.map((c) => SUPPLIER_DIRECTORY_CATEGORY_LABELS[c]).join(', ')],
      ['Zona de reparto', detail.provinces.map((p) => provinceName(p)).join(', ')],
      ['Pedido mínimo', minOrderText(detail)],
      ['Días y horario de entrega', deliveryText(detail)],
      ['Persona de contacto', detail.contactName],
      ['Teléfono', detail.phone],
      ['Correo electrónico', detail.email],
      ['Web', detail.website],
    ].filter(([, v]) => v);
    const body = h('div', { class: 'stack' },
      h('div', { class: 'status-line' },
        detail.featured ? h('span', { class: 'badge good' }, 'Destacado') : null,
        detail.isExample ? h('span', { class: 'badge demo' }, 'Ejemplo ficticio de la demo') : null),
      h('dl', { class: 'detail-grid' },
        rows.flatMap(([k, v]) => [h('dt', null, k), h('dd', null, v)])),
      h('p', { class: 'muted' },
        'Sin precios de productos: Brandium no conoce los precios del proveedor hasta que registras tus compras.'));
    const add = addButton(detail);
    const { close } = openDialog({
      title: detail.name, body,
      footer: [h('button', { class: 'btn', type: 'button', onClick: () => close() }, 'Cerrar'), add],
    });
    add.addEventListener('click', () => { if (canWrite && !detail.alreadyAdded) close(); });
  }

  function openSuggest() {
    const f = {
      name: field({ label: 'Nombre del proveedor', control: textInput('', { maxlength: 160 }), span2: true }),
      category: field({
        label: 'Categoría',
        control: select(SUPPLIER_DIRECTORY_CATEGORIES.map((c) => ({
          value: c, label: SUPPLIER_DIRECTORY_CATEGORY_LABELS[c],
        })), category || 'carne'),
      }),
      provinceCode: field({
        label: 'Provincia de reparto',
        control: select(SPANISH_PROVINCES.map((p) => ({ value: p.code, label: p.name })),
          province || location?.provinceCode || '14'),
      }),
      contact: field({
        label: 'Contacto si lo conoces (opcional)',
        hint: 'Teléfono, correo o web. Solo se usa para revisar la propuesta; no se publica sin permiso del proveedor.',
        control: textInput('', { maxlength: 200 }), span2: true,
      }),
      notes: field({ label: 'Notas (opcional)', control: textInput('', { maxlength: 500 }), span2: true }),
    };
    const form = h('form', { id: 'suggest-form', novalidate: true },
      h('div', { class: 'form-grid' }, Object.values(f).map((x) => x.el)));
    const save = h('button', { class: 'btn btn-primary', type: 'submit', form: 'suggest-form' },
      'Enviar propuesta');
    const { close } = openDialog({
      title: 'Proponer un proveedor',
      body: h('div', { class: 'stack' },
        h('p', { class: 'muted' },
          'La propuesta entra como pendiente y no se publica hasta verificarla con el proveedor y registrar su permiso.'),
        form),
      footer: [h('button', { class: 'btn', type: 'button', onClick: () => close() }, 'Cancelar'), save],
    });
    f.name.control.focus();
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const data = {
        name: f.name.control.value, category: f.category.control.value,
        provinceCode: f.provinceCode.control.value,
        contact: f.contact.control.value || null, notes: f.notes.control.value,
      };
      save.disabled = true;
      try {
        const created = await api.createSupplierDirectorySuggestion(data);
        suggestions = [created, ...suggestions];
        close();
        toast('Propuesta enviada: queda pendiente de verificar con el proveedor');
        draw();
      } catch (err) {
        save.disabled = false;
        if (err instanceof ApiError && err.status === 400 && Object.keys(err.fields).length) {
          applyErrors(f, err.fields);
          form.querySelector('.invalid')?.focus();
        } else toast(err.message, 'error');
      }
    });
  }

  function provinceNotice() {
    const saved = location?.provinceCode ?? null;
    if (!location) return null;
    if (!saved) {
      return h('div', { class: 'notice' },
        `¿En qué provincia está tu local? Elige una para ver proveedores que reparten allí. `,
        canManage && province
          ? h('button', { class: 'btn btn-sm', type: 'button', onClick: saveProvince },
            `Guardar ${provinceLabel(province)} como provincia de «${location.name}»`)
          : h('span', null, canManage
            ? 'Al elegirla podrás guardarla en tu local.'
            : 'Puedes buscar en cualquier provincia; guardarla en el local solo puede hacerlo el propietario o un administrador.'));
    }
    if (province !== saved) {
      return h('div', { class: 'notice' },
        `Estás buscando en ${provinceLabel(province)}; la provincia guardada de «${location.name}» es ${provinceLabel(saved)}. `,
        canManage && province
          ? h('button', { class: 'btn btn-sm', type: 'button', onClick: saveProvince },
            `Guardar ${provinceLabel(province)} en «${location.name}»`)
          : null);
    }
    return null;
  }

  function draw() {
    clear(root);
    const provinceSelect = select(
      [{ value: '', label: 'Todas las provincias' },
        ...SPANISH_PROVINCES.map((p) => ({ value: p.code, label: p.name }))],
      province);
    provinceSelect.setAttribute('aria-label', 'Provincia de reparto');
    provinceSelect.addEventListener('change', () => { province = provinceSelect.value; refresh(); });
    const search = h('input', {
      class: 'input', type: 'search', placeholder: 'Buscar proveedor',
      'aria-label': 'Buscar en el directorio', value: query,
    });
    search.addEventListener('input', () => {
      query = search.value;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(refresh, 300);
    });
    const chips = [{ value: '', label: 'Todas' },
      ...SUPPLIER_DIRECTORY_CATEGORIES.map((c) => ({
        value: c, label: SUPPLIER_DIRECTORY_CATEGORY_LABELS[c],
      }))].map((c) => h('button', {
      class: 'chip', type: 'button',
      'aria-pressed': category === c.value ? 'true' : 'false',
      onClick: () => { category = c.value; refresh(); },
    }, c.label));

    const results = h('div', { class: 'directory-results stack' });
    if (loadError) {
      results.append(errorState(loadError, () => refresh()));
    } else if (entries.length === 0) {
      results.append(emptyState({
        title: province
          ? `Todavía no hay proveedores verificados en ${provinceLabel(province)}`
          : 'Todavía no hay proveedores verificados',
        text: 'Solo aparecen fichas confirmadas con el proveedor y con su permiso. Si falta el tuyo, propónlo y lo verificamos antes de publicarlo.',
        actions: canWrite
          ? [h('button', { class: 'btn btn-primary', type: 'button', onClick: openSuggest },
            'Proponer un proveedor')]
          : [],
      }));
    } else {
      results.append(h('div', { class: 'directory-grid' }, entries.map(entryCard)));
    }

    // visibleDirectoryBlocks: Element.append(null) pinta el texto «null»;
    // los bloques condicionales vacíos se descartan antes de añadirlos.
    root.append(...visibleDirectoryBlocks([
      h('p', { class: 'muted' },
        'Proveedores verificados que reparten en tu provincia. Añade uno en un toque y quedará en Mis proveedores, listo para precios, ingredientes y compras.'),
      canWrite ? null : h('div', { class: 'notice' },
        'Tu rol es de solo lectura: puedes descubrir y ver fichas, pero añadir o proponer proveedores debe hacerlo un gestor, administrador o el propietario.'),
      h('div', { class: 'toolbar' },
        h('div', { class: 'toolbar-filters' }, provinceSelect, search),
        canWrite
          ? h('button', { class: 'btn', type: 'button', onClick: openSuggest }, '¿Falta tu proveedor?')
          : null),
      h('div', { class: 'ai-chips directory-chips' }, chips),
      provinceNotice(),
      results,
      suggestions.length ? h('div', { class: 'panel' },
        h('div', { class: 'panel-title' }, 'Tus propuestas'),
        h('div', { class: 'stack' }, suggestions.map((s) => h('div', { class: 'status-line' },
          h('strong', null, s.name),
          h('span', { class: 'badge info' }, SUPPLIER_DIRECTORY_CATEGORY_LABELS[s.category] ?? s.category),
          h('span', { class: 'muted' }, provinceName(s.provinceCode)),
          h('span', { class: 'badge' }, SUPPLIER_SUGGESTION_STATUS_LABELS[s.status] ?? s.status))))) : null,
      h('div', { class: 'notice' },
        h('strong', null, '¿Eres proveedor? '),
        'Si repartes a hostelería y quieres aparecer en Descubrir, contacta con el equipo de Brandium. '
        + 'La ficha solo se publica tras confirmar tus datos y con tu permiso; no prometemos clientes ni visitas.'),
    ]));
  }

  load();
}

// ───────── Proveedores: Mis proveedores / Descubrir ─────────

export function mount(container) {
  let tab = 'mine';
  const host = h('div');
  const nav = h('nav', { class: 'tabs', 'aria-label': 'Secciones de Proveedores' });
  const drawNav = () => {
    clear(nav).append(
      ...[['mine', 'Mis proveedores'], ['discover', 'Descubrir']].map(([id, label]) =>
        h('a', {
          class: 'tab', href: '#/purchases/suppliers',
          'aria-current': tab === id ? 'page' : null,
          onClick: (e) => {
            e.preventDefault();
            if (tab === id) return;
            tab = id;
            drawNav();
            clear(host);
            if (tab === 'mine') mountMine(host); else mountDiscover(host);
          },
        }, label)));
  };
  drawNav();
  container.append(nav, host);
  mountMine(host);
}
