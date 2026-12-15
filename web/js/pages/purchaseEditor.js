// Detalle y edición de una compra. Pendiente: editable. Recibida/anulada: solo lectura (datos de documento editables si está recibida).
import { session } from '../session.js';
import { api, ApiError } from '../api.js';
import { Decimal, UNITS, compatibleUnits, purchaseLineAmounts, purchaseTotals } from '/shared/engine/index.js';
import { VAT_RATES } from '/shared/validation.js';
import { validatePurchaseInput } from '/shared/validationPurchasing.js';
import { h, clear, icon, money, moneyUnit, qty, dateOnly, dateTime, todayYmd } from '../dom.js';
import { field, textInput, decimalInput, select, norm } from '../forms.js';
import { confirmDialog, errorState, loadingState, openDialog, toast } from '../ui.js';
import { purchaseBadge } from './purchasesTab.js';
import { showReceiveResult, showVoidResult } from './receiveImpact.js';

const unitOptions = (codes) => codes.map((c) => ({ value: c, label: UNITS[c].symbol }));
const newKey = () => crypto.randomUUID();

export function mount(container, { id }) {
  const root = h('div', null, loadingState());
  container.append(root);
  let dirty = false;
  const key = newKey(); // clave de idempotencia de esta pantalla: reenviar la misma compra no la duplica

  async function load() {
    try {
      const [suppliers, ingredients, purchase] = await Promise.all([api.suppliers(), api.ingredients(), id ? api.purchase(id) : Promise.resolve(null)]);
      dirty = false;
      clear(root);
      if (purchase && purchase.status !== 'pending') readOnly(purchase);
      else editor(suppliers, ingredients, purchase);
    } catch (e) {
      clear(root).append(e instanceof ApiError && e.status === 404
        ? h('div', { class: 'empty' }, h('h2', null, 'Compra no encontrada'), h('p', null, 'Puede que se haya eliminado.'), h('a', { class: 'btn btn-primary', href: '#/purchases/orders' }, 'Volver a compras'))
        : errorState(e, () => { clear(root).append(loadingState()); load(); }));
    }
  }

  const back = () => h('a', { href: '#/purchases/orders', class: 'muted', style: 'font-size:13px' }, '← Compras');

  // ───────── Editor (nueva o pendiente) ─────────

  function editor(suppliers, ingredients, purchase) {
    const ingMap = new Map(ingredients.map((i) => [i.id, i]));
    const activeSuppliers = suppliers.filter((s) => s.active || s.id === purchase?.supplierId);
    const f = {
      supplierId: field({ label: 'Proveedor', control: select([{ value: '', label: 'Elige un proveedor' }, ...activeSuppliers.map((s) => ({ value: s.id, label: s.active ? s.name : `${s.name} (inactivo)` }))], purchase?.supplierId ?? ''), span2: false }),
      date: field({ label: 'Fecha de la compra', control: h('input', { class: 'input', type: 'date', value: purchase?.date ?? todayYmd() }) }),
      documentNumber: field({ label: 'Nº de factura o albarán', hint: 'Opcional. No puede repetirse para el mismo proveedor.', control: textInput(purchase?.documentNumber ?? '', { maxlength: 60 }) }),
      notes: field({ label: 'Observaciones', control: h('input', { class: 'input', type: 'text', maxlength: 1000, value: purchase?.notes ?? '' }) }),
    };
    const linesHost = h('div', { class: 'lines po-lines' });
    const totalsHost = h('div');
    const linesError = h('div', { class: 'error', role: 'alert', hidden: true, style: 'color:var(--red);font-size:12.5px;margin-top:8px' });
    const lines = (purchase?.lines ?? []).map((l) => ({ ingredientId: l.ingredientId, quantity: l.quantity, unit: l.unit, unitPrice: l.unitPrice, discountPct: l.discountPct, vatPct: l.vatPct }));
    if (lines.length === 0) lines.push(blank());
    function blank() { return { ingredientId: '', quantity: '', unit: 'kg', unitPrice: '', discountPct: '0', vatPct: session.settings.defaultVatPct }; }
    const refs = [];

    function lineAmounts(l) {
      const q = Decimal.tryParse(norm(l.quantity));
      const p = Decimal.tryParse(norm(l.unitPrice));
      const d = Decimal.tryParse(norm(l.discountPct || '0'));
      const v = Decimal.tryParse(l.vatPct);
      if (!q || !p || !d || !v || q.lte(0) || p.isNegative() || d.isNegative() || d.gt(100)) return null;
      try { return purchaseLineAmounts({ quantity: q, unitPrice: p, discountPct: d, vatPct: v }); } catch { return null; }
    }

    function priceHint(l) {
      const ing = ingMap.get(l.ingredientId);
      if (!ing) return '0,00';
      const perPu = Decimal.parse(ing.purchasePrice).div(ing.purchaseQuantity);
      const perLineUnit = perPu.mul(UNITS[l.unit].toBase).div(UNITS[ing.purchaseUnit].toBase);
      return `Actual ${moneyUnit(perLineUnit.toString())}`;
    }

    function updateTotals() {
      clear(totalsHost);
      const amounts = lines.map(lineAmounts).filter(Boolean);
      refs.forEach((r, i) => { const a = lineAmounts(lines[i]); r.cost.textContent = a ? money(a.total.toString()) : '—'; });
      if (amounts.length === 0) return;
      const t = purchaseTotals(amounts);
      totalsHost.append(h('div', { class: 'totals num' },
        h('div', { class: 't-label' }, 'Importe bruto'), h('div', { class: 't-value' }, money(t.gross.toString())),
        t.discount.isZero() ? null : h('div', { class: 't-label' }, 'Descuentos'), t.discount.isZero() ? null : h('div', { class: 't-value' }, `−${money(t.discount.toString())}`),
        h('div', { class: 't-label' }, 'Base imponible'), h('div', { class: 't-value' }, money(t.net.toString())),
        h('div', { class: 't-label' }, 'IVA'), h('div', { class: 't-value' }, money(t.vat.toString())),
        h('div', { class: 't-label' }, 'Total'), h('div', { class: 't-value t-strong' }, money(t.total.toString())),
      ));
    }

    function drawLines() {
      clear(linesHost);
      refs.length = 0;
      linesHost.append(h('div', { class: 'line line-head' }, ['Ingrediente', 'Cantidad', 'Unidad', 'Precio unitario (sin IVA)', 'Dto. %', 'IVA', 'Total línea', ''].map((t) => h('div', null, t))));
      lines.forEach((l, i) => {
        const ing = select([{ value: '', label: 'Elige ingrediente' }, ...ingredients.map((x) => ({ value: x.id, label: x.name }))], l.ingredientId);
        ing.setAttribute('aria-label', `Ingrediente de la línea ${i + 1}`);
        const q = decimalInput(l.quantity, { placeholder: '0', 'aria-label': `Cantidad de la línea ${i + 1}` });
        const unitCodes = ingMap.get(l.ingredientId) ? compatibleUnits(ingMap.get(l.ingredientId).purchaseUnit) : ['kg', 'g', 'l', 'ml', 'ud', 'docena'];
        const u = select(unitOptions(unitCodes), l.unit);
        u.setAttribute('aria-label', `Unidad de la línea ${i + 1}`);
        const p = decimalInput(l.unitPrice, { placeholder: priceHint(l), 'aria-label': `Precio de la línea ${i + 1}` });
        const d = decimalInput(l.discountPct, { placeholder: '0', 'aria-label': `Descuento de la línea ${i + 1}` });
        const v = select(VAT_RATES.map((x) => ({ value: x, label: `${x} %` })), l.vatPct);
        v.setAttribute('aria-label', `IVA de la línea ${i + 1}`);
        const cost = h('div', { class: 'line-cost num l-cost' }, '—');
        const err = h('div', { class: 'line-error', hidden: true });
        const del = h('button', { class: 'btn btn-sm btn-ghost', type: 'button', 'aria-label': `Quitar la línea ${i + 1}`, onClick: () => { lines.splice(i, 1); if (lines.length === 0) lines.push(blank()); dirty = true; drawLines(); updateTotals(); } }, icon('trash', { size: 16, cls: '' }));
        ing.addEventListener('change', () => {
          l.ingredientId = ing.value;
          const x = ingMap.get(ing.value);
          if (x) { l.unit = x.purchaseUnit; clear(u).append(...unitOptions(compatibleUnits(x.purchaseUnit)).map((o) => h('option', { value: o.value }, o.label))); u.value = l.unit; }
          p.placeholder = priceHint(l);
          dirty = true; updateTotals();
        });
        q.addEventListener('input', () => { l.quantity = q.value; dirty = true; updateTotals(); });
        u.addEventListener('change', () => { l.unit = u.value; p.placeholder = priceHint(l); dirty = true; updateTotals(); });
        p.addEventListener('input', () => { l.unitPrice = p.value; dirty = true; updateTotals(); });
        d.addEventListener('input', () => { l.discountPct = d.value; dirty = true; updateTotals(); });
        v.addEventListener('change', () => { l.vatPct = v.value; dirty = true; updateTotals(); });
        refs.push({ ing, q, u, p, d, v, cost, err });
        linesHost.append(h('div', { class: 'line' }, h('div', { class: 'l-ing' }, ing), h('div', null, q), h('div', null, u), h('div', null, p), h('div', null, d), h('div', null, v), cost, h('div', null, del), err));
      });
    }

    function body() {
      return {
        supplierId: f.supplierId.control.value,
        date: f.date.control.value,
        documentNumber: f.documentNumber.control.value,
        notes: f.notes.control.value,
        lines: lines.map((l) => ({ ...l, quantity: norm(l.quantity), unitPrice: norm(l.unitPrice), discountPct: norm(l.discountPct || '0') })),
      };
    }

    function showErrors(errors) {
      for (const [k, fld] of Object.entries(f)) fld.setError(errors[k] ?? null);
      linesError.hidden = !errors.lines;
      linesError.textContent = errors.lines ?? '';
      refs.forEach((r, i) => {
        const msgs = ['ingredientId', 'quantity', 'unit', 'unitPrice', 'discountPct', 'vatPct'].map((k) => errors[`lines.${i}.${k}`]).filter(Boolean);
        r.err.hidden = msgs.length === 0;
        r.err.textContent = msgs.join(' · ');
      });
      (root.querySelector('.invalid') ?? root.querySelector('.line-error:not([hidden])') ?? linesError)?.scrollIntoView?.({ block: 'center' });
    }

    async function save(receive) {
      const data = body();
      const local = validatePurchaseInput(data, { ingredientUnits: new Map(ingredients.map((i) => [i.id, i.purchaseUnit])) });
      if (!local.ok) { showErrors(local.errors); return; }
      showErrors({});
      setBusy(true);
      try {
        if (!purchase) {
          const r = await api.createPurchase({ ...data, receiveNow: receive, idempotencyKey: key });
          dirty = false;
          toast(r.duplicate ? 'Esta compra ya estaba registrada; no se ha duplicado' : receive ? 'Compra guardada y recibida' : 'Compra guardada como pendiente');
          if (r.receive) showReceiveResult(r.receive);
          location.hash = `#/purchases/orders/${r.purchase.id}`;
        } else {
          await api.updatePurchase(purchase.id, data);
          dirty = false;
          if (receive) {
            const r = await api.receivePurchase(purchase.id);
            showReceiveResult(r);
          } else toast('Cambios guardados');
          await load();
        }
      } catch (e) {
        setBusy(false);
        if (e instanceof ApiError && (e.status === 400 || e.status === 409) && Object.keys(e.fields).length) showErrors(e.fields);
        else toast(e.message, 'error');
      }
    }

    async function confirmReceive() {
      const n = lines.length;
      const ok = await confirmDialog({ title: 'Recibir compra', message: [`Se sumarán ${n} línea${n === 1 ? '' : 's'} al inventario y el coste de cada ingrediente pasará a ser el precio de esta compra.`, 'Verás qué recetas cambian de coste. Puedes anular la compra después si te equivocas.'], confirmLabel: 'Recibir compra' });
      if (ok) save(true);
    }

    const actions = h('div', { class: 'page-actions' });
    const buttons = [];
    function setBusy(b) { buttons.forEach((x) => { x.disabled = b; }); }
    function addBtn(label, cls, fn) { const b = h('button', { class: `btn ${cls}`, type: 'button', onClick: fn }, label); buttons.push(b); actions.append(b); return b; }
    if (!purchase) {
      addBtn('Guardar como pendiente', '', () => save(false));
      addBtn('Guardar y recibir', 'btn-primary', () => save(true));
    } else {
      addBtn('Anular', 'btn-danger', () => openVoid(purchase));
      addBtn('Eliminar', 'btn-danger', async () => {
        const ok = await confirmDialog({ title: 'Eliminar compra pendiente', message: 'La compra pendiente no ha tocado el inventario, así que se elimina sin dejar rastro. ¿Continuar?', confirmLabel: 'Eliminar', danger: true });
        if (!ok) return;
        try { await api.deletePurchase(purchase.id); dirty = false; toast('Compra eliminada'); location.hash = '#/purchases/orders'; } catch (e) { toast(e.message, 'error'); }
      });
      addBtn('Guardar cambios', '', () => save(false));
      addBtn('Recibir compra', 'btn-primary', confirmReceive);
    }

    drawLines();
    updateTotals();
    root.append(
      back(),
      h('div', { class: 'page-head', style: 'margin-top:8px' }, h('div', null, h('h1', { class: 'page-title' }, purchase ? 'Compra pendiente' : 'Nueva compra'), h('p', { class: 'page-sub' }, purchase ? 'Mientras esté pendiente no afecta al inventario ni a los costes. Puedes editarla libremente.' : 'Guárdala como pendiente (pedido hecho, mercancía sin llegar) o recíbela si ya tienes la mercancía.')), actions),
      h('div', { class: 'stack' },
        h('div', { class: 'panel' }, h('div', { class: 'form-grid' }, Object.values(f).map((x) => x.el))),
        h('div', { class: 'panel' }, h('div', { class: 'panel-title' }, 'Líneas de la compra'), h('p', { class: 'panel-sub' }, 'Precios sin IVA. Puedes comprar en una unidad distinta a la del ingrediente (por ejemplo gramos), siempre del mismo tipo.'), linesHost, linesError,
          h('div', { style: 'margin-top:12px' }, h('button', { class: 'btn btn-sm', type: 'button', onClick: () => { lines.push(blank()); dirty = true; drawLines(); updateTotals(); } }, icon('plus', { size: 16, cls: '' }), 'Añadir línea')),
          totalsHost),
      ),
    );
    root.addEventListener('input', () => { dirty = true; });
    root.addEventListener('change', () => { dirty = true; });
  }

  // ───────── Solo lectura (recibida / anulada) ─────────

  function readOnly(p) {
    const received = p.status === 'received';
    const docField = field({ label: 'Nº de factura o albarán', control: textInput(p.documentNumber ?? '', { maxlength: 60 }) });
    const notesField = field({ label: 'Observaciones', control: h('input', { class: 'input', type: 'text', maxlength: 1000, value: p.notes }) });
    const saveMeta = h('button', { class: 'btn btn-sm', type: 'button' }, 'Guardar datos del documento');
    saveMeta.addEventListener('click', async () => {
      docField.setError(null);
      saveMeta.disabled = true;
      try {
        await api.updatePurchase(p.id, { supplierId: p.supplierId, date: p.date, documentNumber: docField.control.value, notes: notesField.control.value, lines: p.lines.map((l) => ({ ingredientId: l.ingredientId, quantity: l.quantity, unit: l.unit, unitPrice: l.unitPrice, discountPct: l.discountPct, vatPct: l.vatPct })) });
        toast('Datos del documento guardados');
        load();
      } catch (e) {
        saveMeta.disabled = false;
        if (e instanceof ApiError && e.fields.documentNumber) docField.setError(e.fields.documentNumber);
        else toast(e.message, 'error');
      }
    });
    root.append(
      back(),
      h('div', { class: 'page-head', style: 'margin-top:8px' },
        h('div', null, h('h1', { class: 'page-title' }, `Compra · ${dateOnly(p.date)}`), h('div', { class: 'status-line', style: 'margin-top:6px' }, purchaseBadge(p.status), h('a', { href: '#/purchases/suppliers' }, p.supplierName), p.documentNumber ? h('span', { class: 'muted' }, `Documento ${p.documentNumber}`) : null)),
        received ? h('div', { class: 'page-actions' }, h('button', { class: 'btn btn-danger', type: 'button', onClick: () => openVoid(p) }, 'Anular compra')) : null),
      h('div', { class: 'stack' },
        p.status === 'voided' ? h('div', { class: 'notice bad' }, h('strong', null, 'Compra anulada'), ` el ${dateTime(p.voidedAt)}. Motivo: ${p.voidReason}. Se conserva como historial.`) : null,
        received ? h('div', { class: 'notice' }, `Recibida el ${dateTime(p.receivedAt)}. Sus entradas de inventario y el histórico de precios están registrados; para cambiar líneas, precios, fecha o proveedor, anula la compra y regístrala de nuevo.`) : null,
        h('div', { class: 'table-wrap' }, h('table', null,
          h('thead', null, h('tr', null, ['Ingrediente', 'Cantidad', 'Precio unitario', 'Dto.', 'IVA', 'Base', 'Total'].map((t, i) => h('th', { class: i ? 'r' : '' }, t)))),
          h('tbody', null, p.lines.map((l) => h('tr', null,
            h('td', null, l.ingredientName),
            h('td', { class: 'r num' }, `${qty(l.quantity)} ${UNITS[l.unit].symbol}`),
            h('td', { class: 'r num' }, `${moneyUnit(l.unitPrice)} / ${UNITS[l.unit].symbol}`),
            h('td', { class: 'r num' }, Decimal.parse(l.discountPct).isZero() ? '—' : `${qty(l.discountPct)} %`),
            h('td', { class: 'r num' }, `${qty(l.vatPct)} %`),
            h('td', { class: 'r num' }, money(l.net)),
            h('td', { class: 'r num' }, h('strong', null, money(l.total))),
          ))),
        )),
        h('div', { class: 'totals num', style: 'margin-top:0' },
          h('div', { class: 't-label' }, 'Base imponible'), h('div', { class: 't-value' }, money(p.totals.net)),
          h('div', { class: 't-label' }, 'IVA'), h('div', { class: 't-value' }, money(p.totals.vat)),
          h('div', { class: 't-label' }, 'Total'), h('div', { class: 't-value t-strong' }, money(p.totals.total))),
        received ? h('div', { class: 'panel' }, h('div', { class: 'panel-title' }, 'Datos del documento'), h('p', { class: 'panel-sub' }, 'Puedes corregir el número de documento y las observaciones sin afectar a inventario ni costes.'), h('div', { class: 'form-grid' }, docField.el, notesField.el), h('div', { style: 'margin-top:12px' }, saveMeta)) : (p.notes ? h('div', { class: 'panel' }, h('div', { class: 'panel-title' }, 'Observaciones'), p.notes) : null),
      ),
    );
  }

  // ───────── Anulación ─────────

  function openVoid(p) {
    const reason = field({ label: 'Motivo de la anulación', hint: 'Obligatorio. Queda registrado en el historial.', control: textInput('', { maxlength: 300 }) });
    const authorize = h('input', { type: 'checkbox', id: 'void-neg' });
    const negReason = field({ label: 'Explica por qué se autorizan existencias negativas', control: textInput('', { maxlength: 300 }) });
    const negBox = h('div', { class: 'notice bad', hidden: true });
    negReason.el.hidden = true;
    authorize.addEventListener('change', () => { negReason.el.hidden = !authorize.checked; });
    const explain = p.status === 'received'
      ? 'Se revertirán las existencias con movimientos compensatorios (el historial original se conserva) y se restaurará el coste anterior si nadie lo ha cambiado después.'
      : 'La compra está pendiente: no hay nada que revertir en el inventario.';
    const form = h('form', { id: 'void-form', novalidate: true }, h('p', { class: 'muted', style: 'margin-bottom:14px' }, explain), reason.el, negBox, negReason.el);
    const go = h('button', { class: 'btn btn-danger', type: 'submit', form: 'void-form' }, 'Anular compra');
    const { close } = openDialog({ title: 'Anular compra', body: form, footer: [h('button', { class: 'btn', type: 'button', onClick: () => close() }, 'Cancelar'), go] });
    reason.control.focus();
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      reason.setError(null); negReason.setError(null);
      go.disabled = true;
      try {
        const r = await api.voidPurchase(p.id, { reason: reason.control.value, allowNegative: authorize.checked, negativeReason: negReason.control.value });
        close();
        showVoidResult(r);
        load();
      } catch (err) {
        go.disabled = false;
        if (err instanceof ApiError && err.status === 400) { reason.setError(err.fields.reason ?? null); negReason.setError(err.fields.negativeReason ?? null); }
        else if (err instanceof ApiError && err.status === 409 && err.items.length) {
          clear(negBox).append(h('div', null, h('strong', null, 'Ya se ha consumido parte de esta mercancía. '), 'Anularla dejaría existencias en negativo:'), h('ul', { style: 'margin:6px 0 10px 18px;padding:0' }, err.items.map((x) => h('li', null, x.replace(/(\d)\.(\d)/g, '$1,$2')))), h('div', { class: 'chk' }, authorize, h('label', { for: 'void-neg' }, 'Autorizo existencias negativas')));
          negBox.hidden = false;
        } else toast(err.message, 'error');
      }
    });
  }

  load();
  return { dirty: () => dirty, markClean: () => { dirty = false; }, leaveMessage: 'Si sales ahora perderás los cambios de esta compra.' };
}
