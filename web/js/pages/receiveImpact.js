// Resultado de recibir o anular una compra: qué ha cambiado en inventario, costes y recetas.
import { UNITS, Decimal } from '/shared/engine/index.js';
import { h, money, moneyUnit, pct } from '../dom.js';
import { changeBadge, openDialog } from '../ui.js';

const signed = (v) => `${Decimal.parse(v).isNegative() ? '−' : '+'}${money(Decimal.parse(v).abs().toString())}`;
const arrow = (a, b) => h('span', { class: 'num' }, a, ' → ', h('strong', null, b));

function recipeBlock(r) {
  const delta = Decimal.parse(r.costDeltaPerServing);
  const worse = delta.gt(0);
  return h('div', { class: 'impact-recipe' },
    h('div', { class: 'status-line' },
      h('a', { href: `#/kitchen/recipes/${r.id}`, style: 'font-weight:600' }, r.name),
      h('span', { class: `badge ${worse ? 'bad' : 'good'}` }, `${signed(r.costDeltaPerServing)} por ración`),
      h('span', { class: 'muted', style: 'font-size:12.5px' }, `por ${r.causedBy.join(', ')}`),
    ),
    h('div', { class: 'impact-grid' },
      h('div', null, h('div', { class: 'h' }, 'Coste por ración'), arrow(money(r.before.costPerServing), money(r.after.costPerServing))),
      h('div', null, h('div', { class: 'h' }, 'Food Cost'), r.before.foodCostPct === null ? h('span', { class: 'muted' }, 'Sin precio de venta') : arrow(pct(r.before.foodCostPct), pct(r.after.foodCostPct))),
      h('div', null, h('div', { class: 'h' }, 'Margen bruto por ración'), r.before.grossMarginPerServing === null ? h('span', { class: 'muted' }, '—') : arrow(money(r.before.grossMarginPerServing), money(r.after.grossMarginPerServing))),
      h('div', null, h('div', { class: 'h' }, 'Precio recomendado'), r.before.recommendedGrossPrice === null ? h('span', { class: 'muted' }, '—') : arrow(money(r.before.recommendedGrossPrice), money(r.after.recommendedGrossPrice))),
      h('div', null, h('div', { class: 'h' }, 'Precio de venta guardado'), r.sellingPriceGross === null ? h('span', { class: 'muted' }, 'Sin precio') : h('span', { class: 'num' }, `${money(r.sellingPriceGross)} (no se ha modificado)`)),
    ),
  );
}

export function showReceiveResult(r) {
  const body = [];
  if (r.alreadyReceived) {
    body.push(h('div', { class: 'notice' }, 'Esta compra ya estaba recibida. No se ha vuelto a sumar nada al inventario.'));
  } else {
    body.push(h('div', { class: 'notice' }, `Se han registrado ${r.movementCount} entrada${r.movementCount === 1 ? '' : 's'} de inventario con referencia a la compra.`));
  }
  if (r.costChanges.length === 0 && !r.alreadyReceived) {
    body.push(h('p', { style: 'margin-top:12px' }, 'Los precios no han cambiado respecto al coste actual: no hay impacto en tus recetas.'));
  }
  if (r.costChanges.length > 0) {
    body.push(h('div', { class: 'panel-title', style: 'margin-top:18px' }, 'Costes actualizados (último precio de compra)'));
    body.push(h('div', { class: 'table-wrap' }, h('table', null,
      h('thead', null, h('tr', null, h('th', null, 'Ingrediente'), h('th', { class: 'r' }, 'Coste anterior'), h('th', { class: 'r' }, 'Coste nuevo'), h('th', { class: 'r' }, 'Variación'))),
      h('tbody', null, r.costChanges.map((c) => h('tr', null,
        h('td', null, c.name),
        h('td', { class: 'r num' }, `${moneyUnit(c.previousCostPerUnit)} / ${UNITS[c.consumptionUnit].symbol}`),
        h('td', { class: 'r num' }, h('strong', null, `${moneyUnit(c.newCostPerUnit)} / ${UNITS[c.consumptionUnit].symbol}`)),
        h('td', { class: 'r' }, changeBadge(c.changePct)),
      ))),
    )));
    body.push(h('p', { class: 'explain', style: 'margin-top:8px' }, 'Cada cambio queda en el histórico de precios del ingrediente, con referencia a esta compra.'));
  }
  if (r.recipeImpacts.length > 0) {
    body.push(h('div', { class: 'panel-title', style: 'margin-top:18px' }, 'Recetas afectadas'));
    body.push(...r.recipeImpacts.map(recipeBlock));
    body.push(h('p', { class: 'explain' }, 'Brandium no cambia tus recetas ni tus precios de venta por su cuenta. Revisa el precio recomendado y decide si lo aplicas.'));
  }
  for (const n of r.costNotUpdated) body.push(h('div', { class: 'notice warn', style: 'margin-top:10px' }, h('strong', null, `${n.name}: `), n.reason));
  const close = h('button', { class: 'btn btn-primary', type: 'button' }, 'Entendido');
  const { close: closeDlg } = openDialog({ title: r.alreadyReceived ? 'Compra ya recibida' : 'Compra recibida', body, footer: [close] });
  close.addEventListener('click', closeDlg);
}

export function showVoidResult(v) {
  const body = [h('div', { class: 'notice' }, v.movementCount > 0 ? `Se han revertido las existencias con ${v.movementCount} movimiento${v.movementCount === 1 ? '' : 's'} de anulación. El historial original se conserva.` : 'La compra estaba pendiente: no había nada que revertir en el inventario.')];
  if (v.costsRestored.length) body.push(h('p', { style: 'margin-top:12px' }, `Coste restaurado al anterior: ${v.costsRestored.map((c) => c.name).join(', ')}.`));
  for (const k of v.costsKept) body.push(h('div', { class: 'notice warn', style: 'margin-top:10px' }, h('strong', null, `${k.name}: `), k.reason));
  const close = h('button', { class: 'btn btn-primary', type: 'button' }, 'Entendido');
  const { close: closeDlg } = openDialog({ title: 'Compra anulada', body, footer: [close] });
  close.addEventListener('click', closeDlg);
}
