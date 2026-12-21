// Inventario: existencias, estado, valor y movimientos (entradas por compra, salidas, mermas, ajustes y correcciones).
import { api, ApiError, selectedLocationId, setSelectedLocationId } from '../api.js';
import { Decimal, UNITS, compatibleUnits, convert } from '/shared/engine/index.js';
import { validateMovementInput } from '/shared/validationPurchasing.js';
import { h, clear, money, moneyUnit, qty, dateTime } from '../dom.js';
import { field, textInput, decimalInput, select, norm, applyErrors } from '../forms.js';
import { emptyState, errorState, kpi, loadingState, openDialog, toast } from '../ui.js';

export const MOVEMENT_LABELS = {
  purchase_in: 'Entrada por compra',
  manual_out: 'Salida manual',
  waste: 'Merma',
  adjustment: 'Ajuste de inventario',
  correction: 'Corrección de existencias',
  void_reversal: 'Anulación de compra',
};

const STATUS = {
  ok: { label: 'Stock correcto', cls: 'good' },
  low: { label: 'Stock bajo', cls: 'warn' },
  out: { label: 'Sin existencias', cls: 'out' },
};

const INPUT_TYPES = [
  { value: 'manual_out', label: 'Salida manual' },
  { value: 'waste', label: 'Merma' },
  { value: 'adjustment', label: 'Ajuste de inventario (suma o resta)' },
  { value: 'correction', label: 'Corrección de existencias (recuento real)' },
];

const newKey = () => crypto.randomUUID();
const sym = (u) => UNITS[u].symbol;
const stockText = (r, v) => `${qty(v)} ${sym(r.unit)}`;

export function statusBadge(status) {
  const s = STATUS[status] ?? STATUS.ok;
  return h('span', { class: `badge ${s.cls}` }, s.label);
}

export function mount(container) {
  container.append(
    h('div', { class: 'page-head' }, h('div', null, h('div', { class: 'eyebrow' }, 'Inventario'), h('h1', { class: 'page-title' }, 'Existencias y movimientos'), h('p', { class: 'page-sub' }, 'Existencias separadas por local, con mínimo por local. Las entradas llegan al recibir una compra en su local. Aquí registras salidas, mermas, ajustes y correcciones, y todo queda en un historial que no se puede borrar.'))),
  );
  const root = h('div', { class: 'stack' }, loadingState());
  container.append(root);
  const filters = { q: '', category: '', status: '' };
  let locationId = selectedLocationId(); // '' = todos los locales
  let data = null;

  async function load() {
    try {
      data = await api.inventory(locationId);
      // Si el local elegido ya no existe, se vuelve a «todos».
      if (locationId && !data.locations.some((l) => l.id === locationId)) {
        locationId = '';
        setSelectedLocationId('');
        data = await api.inventory(locationId);
      }
      draw();
    } catch (e) {
      clear(root).append(errorState(e, () => { clear(root).append(loadingState()); load(); }));
    }
  }

  function draw() {
    clear(root);
    const { rows, summary } = data;
    if (rows.length === 0) {
      root.append(emptyState({ title: 'Aún no hay ingredientes en el inventario', text: 'El inventario se construye con tus ingredientes. Crea el primero y registra una compra para empezar a controlar existencias.', actions: [h('a', { class: 'btn btn-primary', href: '#/kitchen/ingredients?new' }, 'Crear un ingrediente')] }));
      return;
    }
    root.append(
      h('div', { class: 'grid grid-kpi grid-kpi-3' },
        kpi({ label: 'Valor del inventario', value: summary.hasStockData ? money(summary.totalValue) : '—', note: summary.hasStockData ? 'Existencias × último precio de compra, sin IVA' : 'Sin movimientos todavía: recibe una compra para empezar' }),
        kpi({ label: 'Stock bajo', value: String(summary.lowCount), tone: summary.lowCount ? 'warn' : null, note: data.locationId ? `En ${data.locationName}: en su mínimo o por debajo` : 'Alertas por ingrediente y local en su mínimo' }),
        kpi({ label: 'Sin existencias', value: String(summary.outCount), tone: summary.outCount && summary.hasStockData ? 'bad' : null, note: summary.hasStockData ? (data.locationId ? `Agotados en ${data.locationName}` : 'Alertas por ingrediente y local agotados') : 'Ingredientes que aún no tienen entradas' }),
      ),
    );
    const categories = [...new Set(rows.map((r) => r.category))].sort((a, b) => a.localeCompare(b, 'es'));
    const search = h('input', { class: 'input', type: 'search', placeholder: 'Buscar por nombre, categoría o proveedor', 'aria-label': 'Buscar en el inventario', value: filters.q });
    const cat = select([{ value: '', label: 'Todas las categorías' }, ...categories.map((c) => ({ value: c, label: c }))], filters.category);
    cat.setAttribute('aria-label', 'Filtrar por categoría');
    const st = select([{ value: '', label: 'Todos los estados' }, { value: 'ok', label: 'Stock correcto' }, { value: 'low', label: 'Stock bajo' }, { value: 'out', label: 'Sin existencias' }], filters.status);
    st.setAttribute('aria-label', 'Filtrar por estado');
    const host = h('div');
    const refresh = () => {
      filters.q = search.value;
      filters.category = cat.value;
      filters.status = st.value;
      drawTable(host);
    };
    search.addEventListener('input', refresh);
    cat.addEventListener('change', refresh);
    st.addEventListener('change', refresh);
    const toolbarFilters = [search, cat, st];
    if (data.locations.length > 1) {
      const opts = [{ value: '', label: 'Todos los locales' },
        ...data.locations.filter((l) => l.active || l.id === locationId)
          .map((l) => ({ value: l.id, label: l.isPrimary ? `${l.name} (principal)` : l.name }))];
      const locSel = select(opts, locationId);
      locSel.setAttribute('aria-label', 'Local del inventario');
      locSel.addEventListener('change', () => {
        locationId = locSel.value;
        setSelectedLocationId(locationId);
        clear(root).append(loadingState());
        load();
      });
      toolbarFilters.unshift(locSel);
    }
    root.append(h('div', { class: 'toolbar' }, h('div', { class: 'toolbar-filters' }, toolbarFilters)), host);
    if (!data.locationId && data.locations.length > 1) {
      root.append(h('p', { class: 'explain' }, 'Vista de todos los locales: existencias y mínimo son totales; el desglose por local va bajo cada cantidad y las alertas cuentan por ingrediente y local.'));
    }
    drawTable(host);
  }

  function drawTable(host) {
    clear(host);
    const q = filters.q.trim().toLowerCase();
    const rows = data.rows.filter((r) => (!q || [r.name, r.category, r.supplier ?? ''].some((t) => t.toLowerCase().includes(q))) && (!filters.category || r.category === filters.category) && (!filters.status || r.status === filters.status));
    if (rows.length === 0) {
      host.append(h('div', { class: 'notice' }, 'Ningún ingrediente coincide con los filtros.'));
      return;
    }
    const heads = ['Ingrediente', 'Existencias', 'Mínimo', 'Estado', 'Coste unitario', 'Valor', 'Último movimiento', ''];
    host.append(
      h('div', { class: 'table-wrap' }, h('table', null,
        h('thead', null, h('tr', null, heads.map((t, i) => h('th', { class: i >= 1 && i <= 2 || i === 4 || i === 5 ? 'r' : '' }, t)))),
        h('tbody', null, rows.map((r) => h('tr', { class: r.status === 'out' ? 'is-out' : r.status === 'low' ? 'is-low' : '' },
          h('td', null, h('span', { class: 'name-cell' }, r.name), h('span', { class: 'sub' }, [r.category, r.supplier].filter(Boolean).join(' · '))),
          h('td', { class: 'r num' }, h('strong', null, stockText(r, r.stock)),
            !data.locationId && r.locations.length > 1
              ? h('span', { class: 'sub' }, r.locations.map((l) => `${l.locationName}: ${qty(l.stock)}`).join(' · '))
              : null),
          h('td', { class: 'r num muted' }, Decimal.parse(r.minStock).isZero() ? '—' : stockText(r, r.minStock),
            !data.locationId && r.locations.length > 1 && r.locations.some((l) => !Decimal.parse(l.minStock).isZero())
              ? h('span', { class: 'sub' }, r.locations.map((l) => `${l.locationName}: ${qty(l.minStock)}`).join(' · '))
              : null),
          h('td', null, statusBadge(r.status)),
          h('td', { class: 'r num' }, `${moneyUnit(r.costPerUnit)} / ${sym(r.unit)}`),
          h('td', { class: 'r num' }, money(r.value)),
          h('td', { class: 'num muted' }, r.lastMovementAt ? dateTime(r.lastMovementAt) : 'Sin movimientos'),
          h('td', null, h('div', { class: 'row-actions' },
            h('button', { class: 'btn btn-sm', type: 'button', 'aria-label': `Registrar movimiento de ${r.name}`, onClick: () => openMovementForm(r) }, 'Movimiento'),
            h('button', { class: 'btn btn-sm btn-ghost', type: 'button', 'aria-label': `Historial de ${r.name}`, onClick: () => openHistory(r) }, 'Historial'),
          )),
        ))),
      )),
    );
  }

  // ───── Formulario de movimiento ─────

  function openMovementForm(row) {
    const key = newKey();
    const units = compatibleUnits(row.unit).map((u) => ({ value: u, label: UNITS[u].label }));
    const activeLocations = (data.locations ?? []).filter((l) => l.active);
    const defaultLocation = row.locationId
      || activeLocations.find((l) => l.id === locationId)?.id
      || activeLocations.find((l) => l.isPrimary)?.id
      || activeLocations[0]?.id || '';
    const f = {
      location: field({
        label: 'Local', span2: true,
        control: select(activeLocations.map((l) => ({ value: l.id, label: l.isPrimary ? `${l.name} (principal)` : l.name })), defaultLocation),
      }),
      type: field({ label: 'Tipo de movimiento', control: select(INPUT_TYPES, 'manual_out'), span2: true }),
      direction: field({ label: 'El ajuste…', control: select([{ value: 'in', label: 'Suma existencias (hay más de las registradas)' }, { value: 'out', label: 'Resta existencias (hay menos de las registradas)' }], 'out'), span2: true }),
      quantity: field({ label: 'Cantidad', control: decimalInput('', { placeholder: '0' }) }),
      unit: field({ label: 'Unidad', control: select(units, row.unit) }),
      reason: field({ label: 'Motivo', hint: '', control: textInput('', { maxlength: 300 }), span2: true }),
    };
    const negBox = h('div', { class: 'notice warn', hidden: true });
    const authorize = h('input', { type: 'checkbox', id: 'neg-ok' });
    const negReason = field({ label: 'Explica por qué se autorizan existencias negativas', control: textInput('', { maxlength: 300 }) });
    negReason.el.hidden = true;
    const preview = h('div', { class: 'preview', 'aria-live': 'polite' });

    const read = () => ({
      locationId: f.location.control.value || undefined,
      type: f.type.control.value,
      quantity: norm(f.quantity.control.value),
      unit: f.unit.control.value,
      direction: f.type.control.value === 'adjustment' ? f.direction.control.value : undefined,
      reason: f.reason.control.value,
      allowNegative: authorize.checked,
      negativeReason: negReason.control.value,
      idempotencyKey: key,
    });

    function result() {
      const r = read();
      const q = Decimal.tryParse(r.quantity);
      if (!q || q.isNegative()) return null;
      const atLocation = row.locations?.find((l) => l.locationId === f.location.control.value);
      const current = Decimal.parse(atLocation ? atLocation.stock : row.stock);
      const inUnit = convert(q, r.unit, row.unit);
      let after;
      if (r.type === 'correction') after = inUnit;
      else if (r.type === 'adjustment') after = r.direction === 'in' ? current.add(inUnit) : current.sub(inUnit);
      else after = current.sub(inUnit);
      return { current, after };
    }

    function update() {
      const t = f.type.control.value;
      f.direction.el.hidden = t !== 'adjustment';
      f.quantity.el.querySelector('label').textContent = t === 'correction' ? 'Cantidad contada (recuento real)' : 'Cantidad';
      f.reason.el.querySelector('label').textContent = t === 'manual_out' ? 'Motivo (opcional)' : 'Motivo (obligatorio)';
      clear(preview);
      const res = result();
      const unitSym = sym(row.unit);
      if (!res) {
        preview.append(h('span', { class: 'muted' }, 'Indica la cantidad para ver cómo quedan las existencias.'));
        negBox.hidden = true;
        negReason.el.hidden = true;
        return;
      }
      const negative = res.after.isNegative();
      preview.append(h('div', { class: 'metric-list' }, h('div', { class: 'metric' }, h('div', { class: 'metric-name' }, 'Existencias', h('small', null, 'Antes → después del movimiento')), h('div', { class: `metric-value num big${negative ? ' bad' : ''}` }, `${qty(res.current.toString())} → ${qty(res.after.toString())} ${unitSym}`))));
      negBox.hidden = !negative;
      negReason.el.hidden = !negative || !authorize.checked;
      if (!negative) authorize.checked = false;
    }
    negBox.append(h('div', { class: 'chk' }, authorize, h('label', { for: 'neg-ok' }, h('strong', null, 'Este movimiento dejaría las existencias en negativo. '), 'Solo se registra con tu autorización explícita y una explicación, que quedará guardada.')));
    authorize.addEventListener('change', update);

    if (activeLocations.length <= 1) f.location.el.hidden = true;
    const form = h('form', { novalidate: true, id: 'mv-form' },
      h('p', { class: 'muted', style: 'margin-bottom:14px' }, `${row.name} · el movimiento afecta solo al local elegido`),
      h('div', { class: 'form-grid' }, Object.values(f).map((x) => x.el)),
      preview, negBox, negReason.el,
    );
    form.addEventListener('input', update);
    form.addEventListener('change', update);
    update();

    const saveBtn = h('button', { class: 'btn btn-primary', type: 'submit', form: 'mv-form' }, 'Registrar movimiento');
    const { close } = openDialog({ title: 'Registrar movimiento', body: form, footer: [h('button', { class: 'btn', type: 'button', onClick: () => close() }, 'Cancelar'), saveBtn] });
    f.quantity.control.focus();

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const data2 = read();
      const local = validateMovementInput(data2, row.unit);
      if (!local.ok) {
        applyErrors({ ...f, negativeReason: negReason }, local.errors);
        if (local.errors.negativeReason) negReason.el.hidden = false;
        form.querySelector('.invalid')?.focus();
        return;
      }
      saveBtn.disabled = true;
      try {
        const r = await api.registerMovement(row.ingredientId, data2);
        close();
        toast(r.duplicate ? 'Este movimiento ya estaba registrado; no se ha duplicado' : `${MOVEMENT_LABELS[r.movement.type]} registrada en ${r.movement.locationName ?? 'el local principal'}. Existencias allí: ${stockText(r.row, r.row.stock)}`);
        load();
      } catch (err) {
        saveBtn.disabled = false;
        if (err instanceof ApiError && err.status === 400) {
          applyErrors({ ...f, negativeReason: negReason }, err.fields);
          form.querySelector('.invalid')?.focus();
        } else if (err instanceof ApiError && err.status === 409) {
          negBox.hidden = false;
          negBox.classList.add('bad');
          toast(`${err.message}${err.items.length ? ` (${err.items.join('; ')})` : ''}`.replace(/(\d)\.(\d)/g, '$1,$2'), 'error');
        } else toast(err.message, 'error');
      }
    });
  }

  // ───── Historial del ingrediente ─────

  async function openHistory(row) {
    const body = h('div', null, loadingState(2));
    openDialog({ title: `Historial · ${row.name}`, body });
    try {
      const moves = await api.movements(row.ingredientId);
      clear(body);
      body.append(minStockEditor(row), h('div', { style: 'height:16px' }));
      if (moves.length === 0) {
        body.append(h('p', { class: 'explain' }, 'Todavía no hay movimientos. Las entradas aparecerán al recibir una compra y las salidas al registrarlas aquí.'));
        return;
      }
      body.append(h('div', { class: 'table-wrap' }, h('table', null,
        h('thead', null, h('tr', null, ['Fecha', 'Local', 'Movimiento', 'Cantidad', 'Existencias en el local', 'Detalle'].map((t, i) => h('th', { class: i === 3 || i === 4 ? 'r' : '' }, t)))),
        h('tbody', null, moves.map((m) => {
          const delta = Decimal.parse(m.quantityInUnit);
          return h('tr', null,
            h('td', { class: 'num' }, dateTime(m.createdAt)),
            h('td', null, m.locationName ?? h('span', { class: 'muted' }, 'Principal')),
            h('td', null, MOVEMENT_LABELS[m.type]),
            h('td', { class: `r num ${delta.isNegative() ? 'mv-out' : 'mv-in'}` }, `${delta.isNegative() ? '' : '+'}${qty(m.quantityInUnit)} ${sym(m.unitLabel)}`),
            h('td', { class: 'r num' }, `${qty(m.stockAfterInUnit)} ${sym(m.unitLabel)}`),
            h('td', null,
              m.reason ?? (m.documentNumber ? `Documento ${m.documentNumber}` : h('span', { class: 'muted' }, '—')),
              m.reason && m.documentNumber ? h('span', { class: 'sub' }, `Documento ${m.documentNumber}`) : null,
              m.purchaseId ? h('span', { class: 'sub' }, h('a', { href: `#/purchases/orders/${m.purchaseId}` }, 'Ver compra')) : null,
              m.negativeAuthorized ? h('span', { class: 'sub', style: 'color:var(--amber)' }, `Negativo autorizado: ${m.negativeReason}`) : null,
              m.type === 'correction' ? h('span', { class: 'sub' }, `Recuento: ${qty(m.quantity)} ${sym(m.unit)}`) : null),
          );
        })),
      )), h('p', { class: 'explain', style: 'margin-top:8px' }, 'El historial no se puede editar ni borrar: una equivocación se corrige con un nuevo movimiento.'));
    } catch (e) {
      clear(body).append(errorState(e));
    }
  }

  function minStockEditor(row) {
    const locations = (data.locations ?? []).filter((l) => l.active);
    const defaultLocation = row.locationId
      || locations.find((l) => l.id === locationId)?.id
      || locations.find((l) => l.isPrimary)?.id
      || locations[0]?.id || '';
    const locControl = select(
      locations.map((l) => ({ value: l.id, label: l.isPrimary ? `${l.name} (principal)` : l.name })),
      defaultLocation);
    locControl.setAttribute('aria-label', 'Local del stock mínimo');
    const minOf = (id) => row.locations?.find((l) => l.locationId === id)?.minStock ?? row.minStock;
    const control = decimalInput(
      Decimal.parse(minOf(defaultLocation)).isZero() ? '' : minOf(defaultLocation),
      { placeholder: '0 = sin mínimo' });
    locControl.addEventListener('change', () => {
      const v = minOf(locControl.value);
      control.value = Decimal.parse(v).isZero() ? '' : v;
    });
    const locField = field({ label: 'Local', control: locControl });
    if (locations.length <= 1) locField.el.hidden = true;
    const f = field({ label: `Stock mínimo del local (${sym(row.unit)})`, hint: 'Al llegar a esta cantidad en ese local, se marca «Stock bajo» allí. Déjalo en 0 si no quieres aviso en ese local.', control, addon: sym(row.unit) });
    const btn = h('button', { class: 'btn btn-sm', type: 'button' }, 'Guardar mínimo');
    btn.addEventListener('click', async () => {
      f.setError(null);
      btn.disabled = true;
      try {
        await api.setMinStock(row.ingredientId, {
          minStock: norm(control.value || '0'), unit: row.unit,
          locationId: locControl.value || undefined,
        });
        toast('Stock mínimo del local guardado');
        load();
      } catch (e) {
        if (e instanceof ApiError && e.status === 400) f.setError(e.fields.minStock ?? e.fields.locationId ?? e.message);
        else toast(e.message, 'error');
      } finally {
        btn.disabled = false;
      }
    });
    return h('div', { class: 'panel', style: 'padding:14px' }, locField.el, f.el, h('div', { style: 'margin-top:10px' }, btn));
  }

  load();
}

