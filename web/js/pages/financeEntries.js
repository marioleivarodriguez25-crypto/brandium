// Movimientos: ingresos y gastos con filtros, alta, edición y borrado.
import { session } from '../session.js';
import { api, ApiError } from '../api.js';
import { INCOME_CATEGORIES, EXPENSE_CATEGORIES, PAYMENT_METHOD_LABELS } from '/shared/engine/index.js';
import { validateFinanceEntryInput } from '/shared/validationFinance.js';
import { VAT_RATES } from '/shared/validation.js';
import { h, clear, icon, money, dateOnly, todayYmd } from '../dom.js';
import { field, textInput, decimalInput, select, norm, applyErrors } from '../forms.js';
import { confirmDialog, emptyState, errorState, kpi, loadingState, openDialog, toast } from '../ui.js';

const KIND_LABEL = { income: 'Ingreso', expense: 'Gasto' };
const catsFor = (kind) => (kind === 'income' ? INCOME_CATEGORIES : EXPENSE_CATEGORIES);

export function mount(container) {
  const root = h('div', { class: 'stack' }, loadingState());
  container.append(root);
  const filters = { kind: '', category: '', from: '', to: '', q: '' };
  let timer = null;

  async function load() {
    try {
      const data = await api.financeEntries(filters);
      draw(data);
    } catch (e) {
      clear(root).append(errorState(e, () => { clear(root).append(loadingState()); load(); }));
    }
  }

  const anyFilter = () => Object.values(filters).some(Boolean);

  function draw(data) {
    clear(root);
    const kind = select([{ value: '', label: 'Ingresos y gastos' }, { value: 'income', label: 'Solo ingresos' }, { value: 'expense', label: 'Solo gastos' }], filters.kind);
    kind.setAttribute('aria-label', 'Tipo');
    const category = select([{ value: '', label: 'Todas las categorías' }, ...[...INCOME_CATEGORIES, ...EXPENSE_CATEGORIES].map((c) => ({ value: c, label: c }))], filters.category);
    category.setAttribute('aria-label', 'Categoría');
    const from = h('input', { class: 'input', type: 'date', value: filters.from, 'aria-label': 'Desde' });
    const to = h('input', { class: 'input', type: 'date', value: filters.to, 'aria-label': 'Hasta' });
    const q = h('input', { class: 'input', type: 'search', placeholder: 'Buscar descripción', 'aria-label': 'Buscar', value: filters.q });
    const apply = () => { Object.assign(filters, { kind: kind.value, category: category.value, from: from.value, to: to.value, q: q.value.trim() }); load(); };
    for (const el of [kind, category, from, to]) el.addEventListener('change', apply);
    q.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(apply, 300); });
    root.append(h('div', { class: 'toolbar' }, h('div', { class: 'toolbar-filters' }, kind, category, from, to, q, anyFilter() ? h('button', { class: 'btn btn-sm btn-ghost', type: 'button', onClick: () => { Object.assign(filters, { kind: '', category: '', from: '', to: '', q: '' }); load(); } }, 'Quitar filtros') : null),
      h('button', { class: 'btn btn-primary', type: 'button', onClick: () => openForm(null) }, icon('plus', { size: 16, cls: '' }), 'Nuevo movimiento')));

    const t = data.totals;
    root.append(h('div', { class: 'grid grid-kpi grid-kpi-3' },
      kpi({ label: 'Ingresos (sin IVA)', value: money(t.income) }),
      kpi({ label: 'Gastos (sin IVA)', value: money(t.expenses) }),
      kpi({ label: 'Diferencia', value: money(t.balance), tone: Number(t.balance) < 0 ? 'bad' : Number(t.balance) > 0 ? 'good' : undefined, note: 'No incluye materia prima: mírala en Resumen' })));

    if (data.entries.length === 0) {
      root.append(anyFilter()
        ? h('div', { class: 'notice' }, 'Ningún movimiento coincide con los filtros.')
        : emptyState({ title: 'Aún no hay movimientos', text: 'Apunta tus ventas y gastos. Solo necesitas fecha, categoría e importe sin IVA.', actions: [h('button', { class: 'btn btn-primary', type: 'button', onClick: () => openForm(null) }, 'Registrar el primero')] }));
      return;
    }
    root.append(h('div', { class: 'table-wrap' }, h('table', null,
      h('thead', null, h('tr', null, ['Fecha', 'Tipo', 'Categoría', 'Descripción', 'Base', 'IVA', 'Total', ''].map((x, i) => h('th', { class: i >= 4 && i <= 6 ? 'r' : '' }, x)))),
      h('tbody', null, data.entries.map((e) => h('tr', null,
        h('td', { class: 'num' }, dateOnly(e.date)),
        h('td', null, h('span', { class: `badge ${e.kind === 'income' ? 'good' : 'warn'}` }, KIND_LABEL[e.kind])),
        h('td', null, e.category, e.paymentMethod ? h('span', { class: 'sub' }, PAYMENT_METHOD_LABELS[e.paymentMethod]) : null),
        h('td', null, e.description || h('span', { class: 'muted' }, '—')),
        h('td', { class: 'r num' }, money(e.net)), h('td', { class: 'r num muted' }, money(e.vat)), h('td', { class: 'r num' }, h('strong', null, money(e.total))),
        h('td', null, h('div', { class: 'row-actions' },
          h('button', { class: 'btn btn-sm btn-ghost', type: 'button', 'aria-label': `Editar ${e.category} del ${dateOnly(e.date)}`, onClick: () => openForm(e) }, icon('edit', { size: 16, cls: '' })),
          h('button', { class: 'btn btn-sm btn-ghost', type: 'button', 'aria-label': `Eliminar ${e.category} del ${dateOnly(e.date)}`, onClick: () => remove(e) }, icon('trash', { size: 16, cls: '' }))))))))));
  }

  async function remove(e) {
    const ok = await confirmDialog({ title: 'Eliminar movimiento', message: `¿Eliminar el ${KIND_LABEL[e.kind].toLowerCase()} de ${money(e.net)} (${e.category}, ${dateOnly(e.date)})? No se puede deshacer.`, confirmLabel: 'Eliminar', danger: true });
    if (!ok) return;
    try { await api.deleteFinanceEntry(e.id); toast('Movimiento eliminado'); load(); } catch (err) { toast(err.message, 'error'); }
  }

  function openForm(existing) {
    const v = existing ?? { kind: 'income', date: todayYmd(), category: INCOME_CATEGORIES[0], description: '', net: '', vatPct: session.settings.defaultVatPct, paymentMethod: null, notes: '' };
    const kind = select([{ value: 'income', label: 'Ingreso' }, { value: 'expense', label: 'Gasto' }], v.kind);
    const category = select(catsFor(v.kind).map((c) => ({ value: c, label: c })), v.category);
    const f = {
      kind: field({ label: 'Tipo', control: kind }),
      date: field({ label: 'Fecha', control: h('input', { class: 'input', type: 'date', value: v.date }) }),
      category: field({ label: 'Categoría', control: category }),
      net: field({ label: 'Importe sin IVA', control: decimalInput(v.net === '' ? '' : String(v.net).replace('.', ','), { placeholder: '0,00' }), addon: '€', hint: 'La base imponible, sin IVA.' }),
      vatPct: field({ label: 'IVA', control: select(VAT_RATES.map((r) => ({ value: r, label: `${r} %` })), v.vatPct) }),
      paymentMethod: field({ label: 'Método de pago (opcional)', control: select([{ value: '', label: 'Sin indicar' }, ...Object.entries(PAYMENT_METHOD_LABELS).map(([value, label]) => ({ value, label }))], v.paymentMethod ?? '') }),
      description: field({ label: 'Descripción (opcional)', control: textInput(v.description, { maxlength: 160 }), span2: true }),
      notes: field({ label: 'Observaciones (opcional)', control: textInput(v.notes, { maxlength: 1000 }), span2: true }),
    };
    kind.addEventListener('change', () => {
      clear(category).append(...catsFor(kind.value).map((c) => h('option', { value: c }, c)));
      category.value = catsFor(kind.value)[0];
    });
    const form = h('form', { id: 'fin-form', novalidate: true }, h('div', { class: 'form-grid' }, Object.values(f).map((x) => x.el)));
    const save = h('button', { class: 'btn btn-primary', type: 'submit', form: 'fin-form' }, existing ? 'Guardar cambios' : 'Registrar');
    const { close } = openDialog({ title: existing ? 'Editar movimiento' : 'Nuevo movimiento', body: form, footer: [h('button', { class: 'btn', type: 'button', onClick: () => close() }, 'Cancelar'), save] });
    f.net.control.focus();
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const data = Object.fromEntries(Object.entries(f).map(([k, x]) => [k, x.control.value]));
      data.net = norm(data.net);
      data.paymentMethod = data.paymentMethod || null;
      const local = validateFinanceEntryInput(data);
      if (!local.ok) { applyErrors(f, local.errors); form.querySelector('.invalid')?.focus(); return; }
      applyErrors(f, {});
      save.disabled = true;
      try {
        if (existing) await api.updateFinanceEntry(existing.id, data); else await api.createFinanceEntry(data);
        close(); toast(existing ? 'Movimiento actualizado' : 'Movimiento registrado'); load();
      } catch (err) {
        save.disabled = false;
        if (err instanceof ApiError && err.status === 400 && Object.keys(err.fields).length) { applyErrors(f, err.fields); form.querySelector('.invalid')?.focus(); }
        else toast(err.message, 'error');
      }
    });
  }

  load();
}
