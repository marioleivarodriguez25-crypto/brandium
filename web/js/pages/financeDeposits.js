// Fianzas: depósitos inmovilizados recuperables. No son gasto ni ingreso:
// no entran en el resultado mensual ni en el Food Cost.
import { api, ApiError } from '../api.js';
import { h, clear, icon, money, dateOnly, todayYmd } from '../dom.js';
import { field, textInput, decimalInput, select, norm, applyErrors } from '../forms.js';
import { confirmDialog, emptyState, errorState, kpi, loadingState, openDialog, toast } from '../ui.js';

const CONCEPTS = [
  { value: 'rent', label: 'Alquiler del local' },
  { value: 'supplier', label: 'Proveedor' },
  { value: 'utility', label: 'Suministro' },
  { value: 'other', label: 'Otro' },
];
const CONCEPT_LABEL = Object.fromEntries(CONCEPTS.map((c) => [c.value, c.label]));
const STATUS_LABEL = {
  active: 'Activa', returned: 'Devuelta',
  partially_returned: 'Devuelta parcial', retained: 'Retenida / perdida',
};

export function mount(container) {
  const root = h('div', { class: 'stack' }, loadingState());
  container.append(root);
  let suppliers = [];
  let supplierFilter = '';

  async function load() {
    try {
      const [data, sup] = await Promise.all([
        api.deposits(supplierFilter ? { supplierId: supplierFilter } : {}),
        api.suppliers().catch(() => suppliers),
      ]);
      suppliers = sup;
      draw(data);
    } catch (e) {
      clear(root).append(errorState(e, () => { clear(root).append(loadingState()); load(); }));
    }
  }

  // Contraparte visible: el proveedor vinculado manda; si no hay vínculo,
  // el texto libre (alquiler, suministro, fianzas antiguas).
  const counterpartyCell = (d) => {
    if (d.supplierName) {
      const sub = [d.supplierActive === false ? 'Proveedor inactivo' : null, d.counterparty || null]
        .filter(Boolean).join(' · ');
      return h('span', null, d.supplierName, sub ? h('span', { class: 'sub' }, sub) : null);
    }
    if (d.supplierId) return d.counterparty || h('span', { class: 'muted' }, 'Proveedor vinculado');
    return d.counterparty || h('span', { class: 'muted' }, '—');
  };

  const dueBadge = (d) => {
    if (!d.dueAt) return h('span', { class: 'muted' }, 'Sin fecha prevista');
    if (d.overdue) return h('span', { class: 'badge bad' }, `Vencida el ${dateOnly(d.dueAt)}`);
    if (d.dueSoon) return h('span', { class: 'badge warn' }, `Vence el ${dateOnly(d.dueAt)}`);
    return dateOnly(d.dueAt);
  };

  function draw(data) {
    clear(root);
    const s = data.summary;
    root.append(
      h('div', { class: 'notice' },
        'Una fianza no es un gasto: es dinero inmovilizado que esperas recuperar. '
        + 'No entra en el resultado mensual ni en el Food Cost. Si al cerrar no te devuelven todo, '
        + 'la parte retenida queda registrada como ajuste explícito, sin crear ningún apunte.'),
      h('div', { class: 'toolbar' },
        h('div', { class: 'toolbar-filters' },
          h('label', { class: 'muted', style: 'font-size:12.5px' }, 'Proveedor ',
          (() => {
            const sel = select([
              { value: '', label: 'Todos' },
              { value: 'none', label: 'Sin proveedor vinculado' },
              ...suppliers.map((x) => ({ value: x.id, label: x.active ? x.name : `${x.name} (inactivo)` })),
            ], supplierFilter);
            sel.addEventListener('change', () => { supplierFilter = sel.value; load(); });
            return sel;
          })())),
        h('button', { class: 'btn btn-primary', type: 'button', onClick: () => openForm(null) },
          icon('plus', { size: 16, cls: '' }), 'Nueva fianza')),
      supplierFilter
        ? h('div', { class: 'notice' }, 'Filtro por proveedor activo: los totales de abajo son solo de las fianzas mostradas.')
        : null,
      h('div', { class: 'grid grid-kpi grid-kpi-3' },
        kpi({ label: 'Inmovilizado activo', value: money(s.activeTotal), note: `${s.activeCount} fianza${s.activeCount === 1 ? '' : 's'} activa${s.activeCount === 1 ? '' : 's'}` }),
        kpi({ label: 'Próximas a vencer (30 días)', value: String(s.dueSoonCount), tone: s.dueSoonCount ? 'warn' : undefined }),
        kpi({ label: 'Vencidas sin resolver', value: String(s.overdueCount), tone: s.overdueCount ? 'bad' : undefined })),
    );

    if (data.deposits.length === 0 && data.history.length === 0) {
      root.append(supplierFilter
        ? emptyState({
          title: 'Sin fianzas para este filtro',
          text: 'No hay fianzas activas ni cerradas con ese proveedor.',
          actions: [h('button', { class: 'btn', type: 'button', onClick: () => { supplierFilter = ''; load(); } }, 'Quitar el filtro')],
        })
        : emptyState({
          title: 'Aún no hay fianzas',
          text: 'Registra la fianza del alquiler, de un proveedor o de un suministro para no perder de vista ese dinero.',
          actions: [h('button', { class: 'btn btn-primary', type: 'button', onClick: () => openForm(null) }, 'Registrar la primera')],
        }));
      return;
    }

    if (data.deposits.length) {
      root.append(
        h('h2', null, 'Activas'),
        h('div', { class: 'table-wrap' }, h('table', null,
          h('thead', null, h('tr', null, ['Concepto', 'Contraparte', 'Entregada', 'Vencimiento', 'Importe', ''].map((x, i) => h('th', { class: i === 4 ? 'r' : '' }, x)))),
          h('tbody', null, data.deposits.map((d) => h('tr', null,
            h('td', null, CONCEPT_LABEL[d.concept] ?? d.concept, d.notes ? h('span', { class: 'sub' }, d.notes) : null),
            h('td', null, counterpartyCell(d)),
            h('td', { class: 'num' }, dateOnly(d.deliveredAt)),
            h('td', null, dueBadge(d)),
            h('td', { class: 'r num' }, h('strong', null, money(d.amount))),
            h('td', null, h('div', { class: 'row-actions' },
              h('button', { class: 'btn btn-sm', type: 'button', onClick: () => openClose(d) }, 'Cerrar'),
              h('button', { class: 'btn btn-sm btn-ghost', type: 'button', 'aria-label': `Editar fianza de ${money(d.amount)}`, onClick: () => openForm(d) }, icon('edit', { size: 16, cls: '' })),
              h('button', { class: 'btn btn-sm btn-ghost', type: 'button', 'aria-label': `Eliminar fianza de ${money(d.amount)}`, onClick: () => remove(d) }, icon('trash', { size: 16, cls: '' }))))))))),
      );
    } else {
      root.append(h('div', { class: 'notice' }, 'No hay fianzas activas: todo el dinero está recuperado o cerrado.'));
    }

    if (data.history.length) {
      root.append(
        h('h2', null, 'Historial de devoluciones'),
        h('div', { class: 'grid grid-kpi grid-kpi-3' },
          kpi({ label: 'Devuelto en total', value: money(s.returnedTotal), tone: 'good' }),
          kpi({ label: 'Retenido / perdido', value: money(s.retainedTotal), tone: Number(s.retainedTotal) > 0 ? 'bad' : undefined, note: 'Ajuste explícito, no es un apunte de gasto' }),
          kpi({ label: 'Fianzas cerradas', value: String(s.closedCount) })),
        h('div', { class: 'table-wrap' }, h('table', null,
          h('thead', null, h('tr', null, ['Concepto', 'Contraparte', 'Cierre', 'Estado', 'Entregado', 'Devuelto', 'Retenido', ''].map((x, i) => h('th', { class: i >= 4 && i <= 6 ? 'r' : '' }, x)))),
          h('tbody', null, data.history.map((d) => h('tr', null,
            h('td', null, CONCEPT_LABEL[d.concept] ?? d.concept),
            h('td', null, counterpartyCell(d)),
            h('td', { class: 'num' }, d.returnedAt ? dateOnly(d.returnedAt) : '—'),
            h('td', null, h('span', { class: `badge ${d.status === 'returned' ? 'good' : d.status === 'retained' ? 'bad' : 'warn'}` }, STATUS_LABEL[d.status])),
            h('td', { class: 'r num' }, money(d.amount)),
            h('td', { class: 'r num' }, money(d.returnedAmount)),
            h('td', { class: 'r num' }, money(d.retainedAmount)),
            h('td', null, h('div', { class: 'row-actions' },
              h('button', { class: 'btn btn-sm btn-ghost', type: 'button', onClick: () => reopen(d) }, 'Reabrir'),
              h('button', { class: 'btn btn-sm btn-ghost', type: 'button', 'aria-label': `Eliminar fianza cerrada de ${money(d.amount)}`, onClick: () => remove(d) }, icon('trash', { size: 16, cls: '' }))))))))),
      );
    }
  }

  async function remove(d) {
    const ok = await confirmDialog({
      title: 'Eliminar fianza',
      message: `¿Eliminar la fianza de ${money(d.amount)} (${CONCEPT_LABEL[d.concept] ?? d.concept})? Se borra también su historial. No se puede deshacer.`,
      confirmLabel: 'Eliminar', danger: true,
    });
    if (!ok) return;
    try { await api.deleteDeposit(d.id); toast('Fianza eliminada'); load(); } catch (err) { toast(err.message, 'error'); }
  }

  async function reopen(d) {
    const ok = await confirmDialog({
      title: 'Reabrir fianza',
      message: `La fianza de ${money(d.amount)} volverá a estar activa y se deshará el ajuste de cierre. El historial conserva el evento.`,
      confirmLabel: 'Reabrir',
    });
    if (!ok) return;
    try { await api.reopenDeposit(d.id); toast('Fianza reabierta'); load(); } catch (err) { toast(err.message, 'error'); }
  }

  function openForm(existing) {
    const v = existing ?? { concept: 'rent', supplierId: null, counterparty: '', amount: '', deliveredAt: todayYmd(), dueAt: '', notes: '' };
    const f = {
      concept: field({ label: 'Concepto', control: select(CONCEPTS, v.concept) }),
      supplierId: field({
        label: 'Proveedor vinculado (opcional)',
        hint: suppliers.length
          ? 'Si lo vinculas, la fianza se muestra con ese proveedor. Desactivarlo después no rompe el vínculo.'
          : 'Aún no hay proveedores en el catálogo: usa la contraparte en texto libre.',
        control: select([
          { value: '', label: 'Sin proveedor (texto libre)' },
          ...suppliers
            .filter((x) => x.active || x.id === v.supplierId)
            .map((x) => ({ value: x.id, label: x.active ? x.name : `${x.name} (inactivo)` })),
        ], v.supplierId ?? ''),
      }),
      counterparty: field({ label: 'Contraparte en texto libre (opcional)', control: textInput(v.counterparty, { maxlength: 160, placeholder: 'Arrendador, compañía de suministro…' }), hint: 'Para alquiler, suministros u otro detalle si ya vinculaste un proveedor.' }),
      amount: field({ label: 'Importe entregado', control: decimalInput(v.amount === '' ? '' : String(v.amount).replace('.', ','), { placeholder: '0,00' }), addon: '€', hint: 'Dinero inmovilizado: no cuenta como gasto.' }),
      deliveredAt: field({ label: 'Fecha de entrega', control: h('input', { class: 'input', type: 'date', value: v.deliveredAt }) }),
      dueAt: field({ label: 'Vencimiento / devolución prevista (opcional)', control: h('input', { class: 'input', type: 'date', value: v.dueAt ?? '' }), hint: 'Te avisaremos 30 días antes y si vence sin resolver.' }),
      notes: field({ label: 'Notas (opcional)', control: textInput(v.notes, { maxlength: 500 }), span2: true }),
    };
    const form = h('form', { id: 'dep-form', novalidate: true }, h('div', { class: 'form-grid' }, Object.values(f).map((x) => x.el)));
    const save = h('button', { class: 'btn btn-primary', type: 'submit', form: 'dep-form' }, existing ? 'Guardar cambios' : 'Registrar fianza');
    const { close } = openDialog({ title: existing ? 'Editar fianza' : 'Nueva fianza', body: form, footer: [h('button', { class: 'btn', type: 'button', onClick: () => close() }, 'Cancelar'), save] });
    f.amount.control.focus();
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const data = Object.fromEntries(Object.entries(f).map(([k, x]) => [k, x.control.value]));
      data.amount = norm(data.amount);
      data.dueAt = data.dueAt || null;
      data.supplierId = data.supplierId || null;
      applyErrors(f, {});
      save.disabled = true;
      try {
        if (existing) await api.updateDeposit(existing.id, data); else await api.createDeposit(data);
        close(); toast(existing ? 'Fianza actualizada' : 'Fianza registrada'); load();
      } catch (err) {
        save.disabled = false;
        if (err instanceof ApiError && err.status === 400 && Object.keys(err.fields).length) { applyErrors(f, err.fields); form.querySelector('.invalid')?.focus(); }
        else toast(err.message, 'error');
      }
    });
  }

  function openClose(d) {
    const f = {
      returnedAmount: field({
        label: 'Importe devuelto', addon: '€',
        control: decimalInput(String(d.amount).replace('.', ','), { placeholder: '0,00' }),
        hint: `Entregaste ${money(d.amount)}. Si te devuelven menos, la diferencia queda como ajuste explícito retenido/perdido.`,
      }),
      returnedAt: field({ label: 'Fecha de devolución / cierre', control: h('input', { class: 'input', type: 'date', value: todayYmd() }) }),
      note: field({ label: 'Nota del cierre (opcional)', control: textInput('', { maxlength: 500, placeholder: 'Motivo de la retención…' }), span2: true }),
    };
    const form = h('form', { id: 'dep-close-form', novalidate: true }, h('div', { class: 'form-grid' }, Object.values(f).map((x) => x.el)));
    const save = h('button', { class: 'btn btn-primary', type: 'submit', form: 'dep-close-form' }, 'Cerrar fianza');
    const { close } = openDialog({
      title: `Cerrar fianza de ${money(d.amount)}`, body: form,
      footer: [h('button', { class: 'btn', type: 'button', onClick: () => close() }, 'Cancelar'), save],
    });
    f.returnedAmount.control.focus();
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const data = Object.fromEntries(Object.entries(f).map(([k, x]) => [k, x.control.value]));
      data.returnedAmount = norm(data.returnedAmount);
      applyErrors(f, {});
      save.disabled = true;
      try {
        await api.closeDeposit(d.id, data);
        close(); toast('Fianza cerrada'); load();
      } catch (err) {
        save.disabled = false;
        if (err instanceof ApiError && err.status === 400 && Object.keys(err.fields).length) { applyErrors(f, err.fields); form.querySelector('.invalid')?.focus(); }
        else toast(err.message, 'error');
      }
    });
  }

  load();
}
