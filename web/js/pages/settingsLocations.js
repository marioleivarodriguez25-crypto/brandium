// Locales (multilocal): lista, alta/edición/desactivación y comparativa.
// Ingredientes, recetas y proveedores son compartidos; ventas, compras,
// inventario, finanzas y fianzas se asignan a un local. El selector de local
// de la barra lateral filtra los listados y asigna los registros nuevos.
import { api, ApiError, selectedLocationId, setSelectedLocationId } from '../api.js';
import { h, clear, icon, money, pct, todayYmd } from '../dom.js';
import { field, textInput, select, applyErrors } from '../forms.js';
import { SPANISH_PROVINCES, provinceName } from '/shared/supplierDirectory.js';
import { canTenant } from '../session.js';
import { confirmDialog, emptyState, errorState, loadingState, openDialog, toast } from '../ui.js';

export function mount(container) {
  const root = h('div', { class: 'stack' }, loadingState());
  container.append(root);
  const canManage = canTenant('admin');
  const today = todayYmd();
  let from = `${today.slice(0, 7)}-01`;
  let to = today;

  async function load() {
    try {
      const [list, comparison] = await Promise.all([
        api.locations(),
        api.locationsComparison({ from, to }),
      ]);
      draw(list.locations, comparison);
    } catch (e) {
      clear(root).append(errorState(e, () => { clear(root).append(loadingState()); load(); }));
    }
  }

  function draw(locations, comparison) {
    clear(root);
    root.append(
      h('div', { class: 'notice' },
        'Cada registro de ventas, compras, inventario, finanzas y fianzas pertenece a un local. '
        + 'Ingredientes, recetas y proveedores son compartidos. Con el selector de local de la barra lateral '
        + 'filtras los listados y los registros nuevos se asignan a ese local; sin elegir, van al principal.'),
      h('div', { class: 'toolbar' }, h('span'),
        canManage
          ? h('button', { class: 'btn btn-primary', type: 'button', onClick: () => openForm(null) },
              icon('plus', { size: 16, cls: '' }), 'Nuevo local')
          : h('span', { class: 'muted' }, 'Solo el propietario o un administrador puede gestionar locales')),
    );

    if (!locations.length) {
      root.append(emptyState({ title: 'Sin locales', text: 'Tu empresa tendrá un local principal automáticamente.' }));
    } else {
      root.append(
        h('h2', null, 'Locales'),
        h('div', { class: 'table-wrap' }, h('table', null,
          h('thead', null, h('tr', null, ['Local', 'Dirección', 'Provincia', 'Estado', ''].map((x) => h('th', null, x)))),
          h('tbody', null, locations.map((l) => h('tr', null,
            h('td', null, h('strong', null, l.name),
              l.isPrimary ? h('span', { class: 'badge good' }, 'Principal') : null),
            h('td', null, l.address || h('span', { class: 'muted' }, '—')),
            h('td', null, l.provinceCode ? provinceName(l.provinceCode) : h('span', { class: 'muted' }, 'Sin elegir')),
            h('td', null, h('span', { class: `badge ${l.active ? 'good' : 'warn'}` }, l.active ? 'Activo' : 'Desactivado')),
            h('td', null, canManage ? h('div', { class: 'row-actions' },
              h('button', { class: 'btn btn-sm btn-ghost', type: 'button', onClick: () => openForm(l) }, 'Editar'),
              !l.isPrimary && l.active
                ? h('button', { class: 'btn btn-sm btn-ghost', type: 'button', onClick: () => makePrimary(l) }, 'Hacer principal')
                : null,
              l.active && !l.isPrimary
                ? h('button', { class: 'btn btn-sm btn-ghost', type: 'button', onClick: () => toggleActive(l, false) }, 'Desactivar')
                : !l.active
                  ? h('button', { class: 'btn btn-sm btn-ghost', type: 'button', onClick: () => toggleActive(l, true) }, 'Reactivar')
                  : null,
            ) : null),
          ))),
        )),
      );
    }

    const fromInput = h('input', { class: 'input', type: 'date', value: from, 'aria-label': 'Desde' });
    const toInput = h('input', { class: 'input', type: 'date', value: to, 'aria-label': 'Hasta' });
    root.append(
      h('h2', null, 'Comparativa entre locales'),
      h('div', { class: 'toolbar' },
        h('label', null, 'Desde ', fromInput),
        h('label', null, 'Hasta ', toInput),
        h('button', {
          class: 'btn', type: 'button',
          onClick: () => { from = fromInput.value; to = toInput.value; clear(root).append(loadingState()); load(); },
        }, 'Comparar')),
      h('div', { class: 'table-wrap' }, h('table', null,
        h('thead', null, h('tr', null,
          ['Local', 'Ventas (base)', 'IVA ventas', 'Coste estimado', 'Margen bruto est.', 'Food Cost',
            'Compras recibidas (base)', 'Ingresos', 'Gastos', 'Resultado finanzas', 'Fianzas activas']
            .map((x, i) => h('th', { class: i === 0 ? '' : 'r' }, x)))),
        h('tbody', null, comparison.rows.map((r) => h('tr', null,
          h('td', null, h('strong', null, r.location.name),
            r.location.isPrimary ? h('span', { class: 'badge good' }, 'Principal') : null,
            !r.location.active ? h('span', { class: 'badge warn' }, 'Desactivado') : null,
            r.notes.length ? h('span', { class: 'sub' }, r.notes.join(' ')) : null),
          h('td', { class: 'r num' }, money(r.sales.netBase)),
          h('td', { class: 'r num' }, money(r.sales.vatAmount)),
          h('td', { class: 'r num' }, money(r.sales.estimatedCost)),
          h('td', { class: 'r num' }, money(r.sales.grossMarginEstimated)),
          h('td', { class: 'r num' }, pct(r.sales.foodCostPct)),
          h('td', { class: 'r num' }, money(r.purchases.receivedNet)),
          h('td', { class: 'r num' }, money(r.finance.income)),
          h('td', { class: 'r num' }, money(r.finance.expenses)),
          h('td', { class: 'r num' }, money(r.finance.result)),
          h('td', { class: 'r num' }, money(r.deposits.immobilized)),
        ))),
      )),
      h('div', { class: 'notice' }, comparison.notes.join(' ')),
    );
  }

  async function toggleActive(l, active) {
    if (!active) {
      const ok = await confirmDialog({
        title: 'Desactivar local',
        message: `«${l.name}» dejará de admitir registros nuevos. Su histórico se conserva y seguirá en la comparativa.`,
        confirmLabel: 'Desactivar',
      });
      if (!ok) return;
    }
    try {
      await api.updateLocation(l.id, { active });
      if (!active && selectedLocationId() === l.id) setSelectedLocationId('');
      toast(active ? 'Local reactivado' : 'Local desactivado');
      load();
    } catch (err) { toast(err.message, 'error'); }
  }

  async function makePrimary(l) {
    try {
      await api.updateLocation(l.id, { isPrimary: true });
      toast(`«${l.name}» es ahora el local principal`);
      load();
    } catch (err) { toast(err.message, 'error'); }
  }

  function openForm(existing) {
    const v = existing ?? { name: '', address: '', provinceCode: '' };
    const f = {
      name: field({ label: 'Nombre del local', control: textInput(v.name, { maxlength: 120, placeholder: 'Centro, Playa…' }) }),
      address: field({ label: 'Dirección (opcional)', control: textInput(v.address ?? '', { maxlength: 240 }), span2: true }),
      provinceCode: field({
        label: 'Provincia del local',
        hint: 'La usa Descubrir para mostrar proveedores que reparten en tu provincia.',
        control: select(
          [{ value: '', label: 'Sin elegir' },
            ...SPANISH_PROVINCES.map((p) => ({ value: p.code, label: p.name }))],
          v.provinceCode ?? ''),
      }),
    };
    const form = h('form', { id: 'loc-form', novalidate: true }, h('div', { class: 'form-grid' }, Object.values(f).map((x) => x.el)));
    const save = h('button', { class: 'btn btn-primary', type: 'submit', form: 'loc-form' },
      existing ? 'Guardar cambios' : 'Crear local');
    const { close } = openDialog({
      title: existing ? 'Editar local' : 'Nuevo local', body: form,
      footer: [h('button', { class: 'btn', type: 'button', onClick: () => close() }, 'Cancelar'), save],
    });
    f.name.control.focus();
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const data = { name: f.name.control.value, address: f.address.control.value || null, provinceCode: f.provinceCode.control.value || null };
      applyErrors(f, {});
      save.disabled = true;
      try {
        if (existing) await api.updateLocation(existing.id, data);
        else await api.createLocation(data);
        close();
        toast(existing ? 'Local actualizado' : 'Local creado');
        load();
      } catch (err) {
        save.disabled = false;
        if (err instanceof ApiError && err.status === 400 && Object.keys(err.fields).length) {
          applyErrors(f, err.fields);
          form.querySelector('.invalid')?.focus();
        } else toast(err.message, 'error');
      }
    });
  }

  load();
}
