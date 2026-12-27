// Planes (pestaña principal): los tres planes 49/79/99 €/mes sin IVA y el
// pago al seleccionar. El cobro lo hace Stripe Checkout alojado: en iPhone
// Safari ofrece Apple Pay (doble toque + Face ID) si el dispositivo y la
// cuenta de Stripe lo permiten, y como alternativa tarjeta o domiciliación
// SEPA rellenando los datos en la página segura de Stripe. Brandium nunca
// ve ni guarda datos de tarjeta o IBAN. Sin claves de Stripe configuradas
// se muestra el estado honesto «pago no configurado» y no se simula cobro.
import { h } from '../dom.js';
import * as billing from './settingsBilling.js';

export function mount(container) {
  const root = h('div', { class: 'stack' },
    h('section', { class: 'card-pad stack' },
      h('h2', { class: 'section-title' }, 'Planes de Brandium'),
      h('p', { class: 'muted' },
        'Elige un plan y pulsa «Seleccionar». Se abrirá la página segura de pago de Stripe: '
        + 'en iPhone podrás pagar con Apple Pay (doble toque y Face ID) y, si prefieres, '
        + 'rellenando tu tarjeta o tu IBAN para domiciliación SEPA. '
        + 'Precios sin IVA; el anual es la cuota mensual por 12.')),
  );
  container.append(root);
  billing.mount(root);
}
