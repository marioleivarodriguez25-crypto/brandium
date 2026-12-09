// Comparador de proveedores: por ingrediente (con tus compras reales) y simulador de ofertas.
import { api, ApiError } from '../api.js';
import { UNITS, UNIT_CODES } from '/shared/engine/index.js';
import { h, clear, icon, money, moneyUnit, qty, dateOnly, pct } from '../dom.js';
import { decimalInput, select, norm, textInput } from '../forms.js';
import { errorState, loadingState, toast } from '../ui.js';

export function mount(container) {
  const root = h('div', { class: 'stack' });
  container.append(root);
  root.append(h('div', { class: 'panel' }, h('div', { class: 'panel-title' }, 'Por ingrediente'), h('p', { class: 'panel-sub' }, 'Compara a tus proveedores con su última compra recibida de ese ingrediente, siempre por precio de kilo, litro o unidad: nunca por el precio del envase.'), ingredientCompare()), h('div', { class: 'panel' }, h('div', { class: 'panel-title' }, 'Simulador de ofertas'), h('p', { class: 'panel-sub' }, 'Introduce presupuestos o tarifas para compararlos con el mismo criterio. Ejemplo: 12 € por 5 kg frente a 26,40 € por 10 kg.'), simulator()));
}

function ingredientCompare() {
  const host = h('div', { style: 'margin-top:14px' });
  const sel = select([{ value: '', label: 'Elige un ingrediente' }], '');
  sel.setAttribute('aria-label', 'Ingrediente a comparar');
  api.ingredients().then((list) => { sel.append(...list.map((i) => h('option', { value: i.id }, i.name))); }).catch((e) => host.append(errorState(e)));
  sel.addEventListener('change', async () => {
    clear(host);
    if (!sel.value) return;
    host.append(loadingState(2));
    try {
      const c = await api.compareIngredient(sel.value);
      clear(host);
      if (c.error) { host.append(h('div', { class: 'notice warn' }, c.error)); return; }
      const u = UNITS[c.comparableUnit].symbol;
      host.append(h('div', { class: 'table-wrap' }, h('table', null,
        h('thead', null, h('tr', null, ['Proveedor', 'Precio de compra', 'Formato', `Coste por ${u}`, 'Diferencia', 'Última compra'].map((t, i) => h('th', { class: i >= 3 && i <= 4 ? 'r' : '' }, t)))),
        h('tbody', null, c.rows.map((r) => h('tr', { class: r.cheapest ? 'cheapest' : '' },
          h('td', null, h('a', { href: `#/purchases/suppliers/${r.supplierId}`, class: 'name-cell' }, r.supplierName), r.supplierActive ? null : h('span', { class: 'sub' }, 'Inactivo')),
          h('td', { class: 'num' }, money(r.price), Number(r.discountPct) > 0 ? h('span', { class: 'sub' }, `Dto. ${qty(r.discountPct)} %`) : null),
          h('td', { class: 'num' }, `${qty(r.quantity)} ${UNITS[r.unit].symbol}`),
          h('td', { class: 'r num' }, h('strong', null, `${moneyUnit(r.costPerComparable)} / ${u}`), r.cheapest ? h('span', { class: 'sub' }, h('span', { class: 'badge good' }, 'Más barato')) : null),
          h('td', { class: 'r num' }, r.differencePct === null || r.cheapest ? '—' : `+${pct(r.differencePct)}`),
          h('td', { class: 'num muted' }, dateOnly(r.lastPurchaseDate), r.documentNumber ? h('span', { class: 'sub' }, `Doc. ${r.documentNumber}`) : null),
        ))),
      )), h('p', { class: 'explain', style: 'margin-top:8px' }, 'Precios sin IVA y con el descuento aplicado. Solo cuentan compras recibidas; la última de cada proveedor.'));
    } catch (e) {
      clear(host).append(errorState(e));
    }
  });
  return h('div', null, sel, host);
}

function simulator() {
  const rows = [blank(), blank()];
  const list = h('div', { class: 'lines' });
  const result = h('div', { style: 'margin-top:14px' });
  function blank() { return { label: '', price: '', quantity: '', unit: 'kg', discountPct: '' }; }
  function draw() {
    clear(list);
    rows.forEach((r, i) => {
      const label = textInput(r.label, { placeholder: `Oferta ${i + 1}`, 'aria-label': `Nombre de la oferta ${i + 1}`, maxlength: 120 });
      const price = decimalInput(r.price, { placeholder: 'Precio total €', 'aria-label': `Precio total de la oferta ${i + 1}` });
      const q = decimalInput(r.quantity, { placeholder: 'Cantidad', 'aria-label': `Cantidad de la oferta ${i + 1}` });
      const u = select(UNIT_CODES.map((c) => ({ value: c, label: UNITS[c].symbol })), r.unit);
      u.setAttribute('aria-label', `Unidad de la oferta ${i + 1}`);
      const d = decimalInput(r.discountPct, { placeholder: 'Dto. %', 'aria-label': `Descuento de la oferta ${i + 1}` });
      label.addEventListener('input', () => { r.label = label.value; });
      price.addEventListener('input', () => { r.price = price.value; });
      q.addEventListener('input', () => { r.quantity = q.value; });
      u.addEventListener('change', () => { r.unit = u.value; });
      d.addEventListener('input', () => { r.discountPct = d.value; });
      const del = h('button', { class: 'btn btn-sm btn-ghost', type: 'button', 'aria-label': `Quitar la oferta ${i + 1}`, disabled: rows.length <= 2, onClick: () => { rows.splice(i, 1); draw(); } }, icon('trash', { size: 16, cls: '' }));
      list.append(h('div', { class: 'line', style: 'grid-template-columns:minmax(0,1.4fr) minmax(0,1fr) minmax(0,1fr) minmax(0,0.7fr) minmax(0,0.7fr) 36px' }, label, price, q, u, d, del));
    });
  }
  async function run() {
    clear(result);
    try {
      const r = await api.compareOffers(rows.map((x) => ({ label: x.label, price: norm(x.price), quantity: norm(x.quantity), unit: x.unit, discountPct: norm(x.discountPct) })));
      const u = UNITS[r.comparableUnit].symbol;
      result.append(h('div', { class: 'table-wrap' }, h('table', null,
        h('thead', null, h('tr', null, ['Oferta', 'Precio', 'Formato', `Coste por ${u}`, 'Diferencia'].map((t, i) => h('th', { class: i >= 3 ? 'r' : '' }, t)))),
        h('tbody', null, r.results.map((x) => h('tr', { class: x.cheapest ? 'cheapest' : '' },
          h('td', null, x.label), h('td', { class: 'num' }, money(x.price)), h('td', { class: 'num' }, `${qty(x.quantity)} ${UNITS[x.unit].symbol}`),
          h('td', { class: 'r num' }, h('strong', null, `${moneyUnit(x.costPerComparable)} / ${u}`), x.cheapest ? h('span', { class: 'sub' }, h('span', { class: 'badge good' }, 'Más barato')) : null),
          h('td', { class: 'r num' }, x.cheapest || x.differencePct === null ? '—' : `+${pct(x.differencePct)}`)))),
      )));
    } catch (e) {
      if (e instanceof ApiError && e.status === 400) {
        const first = Object.values(e.fields)[0];
        result.append(h('div', { class: 'notice bad', role: 'alert' }, first ? `${e.message}: ${first}` : e.message));
      } else toast(e.message, 'error');
    }
  }
  draw();
  return h('div', null, list,
    h('div', { class: 'pill-btns' }, h('button', { class: 'btn btn-sm', type: 'button', onClick: () => { rows.push(blank()); draw(); } }, icon('plus', { size: 16, cls: '' }), 'Añadir oferta'), h('button', { class: 'btn btn-primary btn-sm', type: 'button', onClick: run }, 'Comparar')),
    result);
}

