// Facturación y suscripción (S4): planes 49/79/99 € sin IVA, Stripe en modo test.
// El pago se confirma por webhook firmado en el servidor, nunca por volver de Checkout:
// al regresar se muestra «confirmando» y se recarga el estado real.
import { api, ApiError } from '../api.js';
import { h, clear, dateShort } from '../dom.js';
import { confirmDialog, errorState, loadingState, toast } from '../ui.js';
import { SUBSCRIPTION_STATUS_LABELS, formatPriceCents } from '/shared/billing.js';

const STATUS_BADGE = {
  active: 'good', trialing: 'good', past_due: 'warn', incomplete: 'warn',
  unpaid: 'bad', canceled: 'bad', incomplete_expired: 'bad', paused: 'warn', none: '',
};

export function mount(container) {
  const root = h('div', { class: 'stack' }, loadingState());
  container.append(root);
  let interval = 'month';

  const checkoutParam = new URLSearchParams(location.hash.split('?')[1] ?? '').get('checkout');

  async function load() {
    try {
      const [overview, invoices, methods] = await Promise.all([
        api.billing(),
        api.billingInvoices().catch(() => ({ invoices: [] })),
        api.billingPaymentMethods().catch(() => ({ methods: [] })),
      ]);
      draw(overview, invoices.invoices ?? [], methods.methods ?? []);
    } catch (e) {
      clear(root).append(errorState(e, () => { clear(root).append(loadingState()); load(); }));
    }
  }

  function act(fn, okMessage) {
    return async (btn) => {
      if (btn) btn.disabled = true;
      try {
        const res = await fn();
        if (res?.url) { location.href = res.url; return; }
        if (okMessage) toast(okMessage);
        load();
      } catch (e) {
        toast(e instanceof ApiError ? e.message : 'No se pudo completar la operación', 'error');
        if (btn) btn.disabled = false;
      }
    };
  }

  function planCard(ov, plan) {
    const sub = ov.subscription;
    const isCurrent = sub && sub.planId === plan.id && !['canceled', 'incomplete_expired'].includes(sub.status);
    const price = interval === 'month' ? plan.monthlyPriceCents : plan.annualPriceCents;
    const available = plan.checkoutAvailable[interval];
    let action;
    if (plan.waitlist) {
      action = h('button', { class: 'btn', type: 'button', disabled: true }, 'Lista de espera');
    } else if (isCurrent && sub.interval === interval) {
      action = h('button', { class: 'btn', type: 'button', disabled: true }, 'Plan actual');
    } else if (!ov.canManage) {
      action = h('p', { class: 'muted small' }, 'Solo el propietario o un administrador puede contratar.');
    } else if (!ov.configured) {
      action = h('button', { class: 'btn', type: 'button', disabled: true }, 'Pago no configurado');
    } else if (!available) {
      action = h('button', { class: 'btn', type: 'button', disabled: true },
        interval === 'year' ? 'Anual no configurado' : 'No disponible');
    } else if (sub && !['canceled', 'incomplete_expired'].includes(sub.status)) {
      const btn = h('button', { class: `btn ${plan.highlighted ? 'btn-primary' : ''}`, type: 'button' },
        isCurrent ? 'Cambiar a anual/mensual' : `Cambiar a ${plan.name}`);
      btn.addEventListener('click', async () => {
        const sure = await confirmDialog({
          title: `Cambiar al plan ${plan.name}`,
          message: [
            `Pasarás a ${formatPriceCents(price)}${interval === 'month' ? '/mes' : '/año'} sin IVA.`,
            'Stripe aplica el prorrateo del periodo en curso automáticamente.',
          ],
          confirmLabel: 'Cambiar de plan',
        });
        if (sure) act(() => api.billingChangePlan({ planId: plan.id, interval }), 'Plan actualizado')(btn);
      });
      action = btn;
    } else {
      const btn = h('button', { class: `btn ${plan.highlighted ? 'btn-primary' : ''}`, type: 'button' },
        ov.trialDays > 0 && !ov.trial ? `Seleccionar ${plan.name} · ${ov.trialDays} días gratis` : `Seleccionar ${plan.name}`);
      btn.addEventListener('click', act(() => api.billingCheckout({ planId: plan.id, interval })));
      action = btn;
    }
    return h('section', { class: `card-pad stack plan-card${plan.highlighted ? ' plan-highlighted' : ''}` },
      h('div', { class: 'plan-head' },
        h('h3', null, plan.name),
        plan.highlighted ? h('span', { class: 'badge good' }, 'Recomendado') : null,
        isCurrent ? h('span', { class: 'badge info' }, 'Actual') : null,
        plan.waitlist ? h('span', { class: 'badge warn' }, 'Próximamente') : null),
      h('p', { class: 'muted' }, plan.tagline),
      h('p', { class: 'plan-price' }, formatPriceCents(price),
        h('span', { class: 'muted' }, interval === 'month' ? ' /mes sin IVA' : ' /año sin IVA')),
      h('ul', { class: 'plan-features' },
        h('li', null, plan.limits.maxLocations === 1 ? '1 local' : `Hasta ${plan.limits.maxLocations} locales`),
        h('li', null, plan.limits.maxUsers === null ? 'Usuarios ilimitados' : `Hasta ${plan.limits.maxUsers} usuarios`),
        plan.features.map((f) => h('li', null, f.label,
          f.available ? null : h('span', { class: 'badge warn plan-soon' }, 'Próximamente'))),
        h('li', null, plan.support)),
      action);
  }

  function draw(ov, invoices, methods) {
    const sub = ov.subscription;
    const ent = ov.entitlement;
    const status = sub?.status ?? (ov.trial && ent.inTrial ? 'trialing' : 'none');
    const notices = [];

    if (checkoutParam === 'success') {
      notices.push(h('div', { class: 'notice' },
        h('strong', null, 'Pago en confirmación. '),
        'Stripe confirma la suscripción por webhook firmado; si el estado aún no cambió, espera unos segundos y recarga. ',
        h('button', { class: 'btn btn-sm', type: 'button', onClick: load }, 'Actualizar estado')));
    }
    if (checkoutParam === 'cancelled') {
      notices.push(h('div', { class: 'notice warn' }, 'Has cancelado el pago en Stripe. No se ha cobrado nada.'));
    }
    if (!ov.configured) {
      notices.push(h('div', { class: 'notice warn' },
        h('strong', null, 'Pagos no configurados en este servidor. '),
        'Faltan las claves de Stripe en modo test (ver docs/BILLING.md). Puedes ver los planes, pero no contratar ni se cobra nada.'));
    } else if (ov.mode === 'test') {
      notices.push(h('div', { class: 'notice' },
        h('strong', null, 'Modo test de Stripe. '), 'No se realizan cobros reales.'));
    }
    if (status === 'past_due' || status === 'unpaid') {
      notices.push(h('div', { class: 'notice bad' },
        h('strong', null, 'Hay un pago pendiente. '),
        ent.access === 'grace'
          ? `Tienes acceso durante el periodo de gracia (hasta el ${dateShort(ent.accessUntil)}). Actualiza el método de pago en el portal de Stripe.`
          : 'El periodo de gracia terminó. Actualiza el método de pago en el portal de Stripe para recuperar el acceso completo.'));
    }
    if (status === 'incomplete') {
      notices.push(h('div', { class: 'notice warn' },
        h('strong', null, 'El primer pago no se completó. '),
        'Completa el pago desde el portal de Stripe o vuelve a contratar el plan.'));
    }
    if (ent.inTrial && ent.trialDaysLeft !== null && ent.trialDaysLeft <= 3) {
      notices.push(h('div', { class: 'notice warn' },
        h('strong', null, `La prueba gratuita termina en ${ent.trialDaysLeft} día${ent.trialDaysLeft === 1 ? '' : 's'}. `),
        'Contrata un plan para no perder el acceso completo.'));
    }
    if (sub?.cancelAtPeriodEnd) {
      notices.push(h('div', { class: 'notice warn' },
        h('strong', null, 'Cancelación programada. '),
        `Mantienes el acceso hasta el ${dateShort(sub.currentPeriodEnd)}. Puedes reactivar la suscripción antes de esa fecha.`));
    }

    const intervalToggle = h('div', { class: 'auth-switch plan-interval', role: 'group', 'aria-label': 'Periodicidad' },
      ['month', 'year'].map((v) => {
        const btn = h('button', {
          class: `btn btn-sm${interval === v ? ' btn-primary' : ''}`, type: 'button',
          'aria-pressed': interval === v ? 'true' : 'false',
        }, v === 'month' ? 'Mensual' : 'Anual');
        btn.addEventListener('click', () => { interval = v; draw(ov, invoices, methods); });
        return btn;
      }));

    const manageButtons = [];
    if (ov.canManage && ov.hasCustomer && ov.configured) {
      const portalBtn = h('button', { class: 'btn', type: 'button' }, 'Portal de Stripe (método de pago y facturas)');
      portalBtn.addEventListener('click', act(() => api.billingPortal()));
      manageButtons.push(portalBtn);
    }
    if (ov.canManage && sub && !['canceled', 'incomplete_expired'].includes(sub.status)) {
      if (sub.cancelAtPeriodEnd) {
        const btn = h('button', { class: 'btn btn-primary', type: 'button' }, 'Reactivar suscripción');
        btn.addEventListener('click', act(() => api.billingReactivate(), 'Suscripción reactivada'));
        manageButtons.push(btn);
      } else {
        const btn = h('button', { class: 'btn btn-danger', type: 'button' }, 'Cancelar suscripción');
        btn.addEventListener('click', async () => {
          const sure = await confirmDialog({
            title: 'Cancelar la suscripción',
            message: [
              `Mantendrás el acceso hasta el fin del periodo actual (${dateShort(sub.currentPeriodEnd)}).`,
              'Tus datos no se borran. Puedes reactivar antes de esa fecha.',
            ],
            confirmLabel: 'Cancelar al fin del periodo',
            danger: true,
          });
          if (sure) act(() => api.billingCancel(), 'Cancelación programada')(btn);
        });
        manageButtons.push(btn);
      }
    }
    if (ov.canManage && !sub && !ov.trial && ov.trialDays > 0) {
      const btn = h('button', { class: 'btn', type: 'button' },
        `Iniciar prueba gratuita de ${ov.trialDays} días sin tarjeta`);
      btn.addEventListener('click', act(() => api.billingTrial({ planId: 'profesional' }), 'Prueba gratuita iniciada'));
      manageButtons.push(btn);
    }

    clear(root).append(
      ...notices,
      h('section', { class: 'card-pad stack' },
        h('div', { class: 'plan-head' },
          h('h3', null, 'Tu suscripción'),
          h('span', { class: `badge ${STATUS_BADGE[status] ?? ''}` }, SUBSCRIPTION_STATUS_LABELS[status] ?? status)),
        h('div', { class: 'metric-list' },
          h('div', { class: 'metric' },
            h('span', { class: 'metric-name' }, 'Plan actual'),
            h('span', { class: 'metric-value' },
              sub?.planId ? ov.plans.find((p) => p.id === sub.planId)?.name ?? sub.planId
                : ov.trial ? `${ov.plans.find((p) => p.id === ov.trial.planId)?.name ?? ''} (prueba)` : 'Sin plan')),
          sub?.currentPeriodEnd
            ? h('div', { class: 'metric' },
              h('span', { class: 'metric-name' }, sub.cancelAtPeriodEnd ? 'Acceso hasta' : 'Próxima renovación'),
              h('span', { class: 'metric-value' }, dateShort(sub.currentPeriodEnd)))
            : null,
          ov.trial
            ? h('div', { class: 'metric' },
              h('span', { class: 'metric-name' }, 'Prueba gratuita'),
              h('span', { class: 'metric-value' },
                ov.trial.converted ? 'Convertida en suscripción'
                  : ov.trial.daysLeft > 0 ? `Quedan ${ov.trial.daysLeft} días (hasta el ${dateShort(ov.trial.endsAt)})` : 'Terminada'))
            : null,
          h('div', { class: 'metric' },
            h('span', { class: 'metric-name' }, 'Usuarios'),
            h('span', { class: 'metric-value' },
              `${ov.usage.members}${ov.usage.maxUsers === null ? '' : ` de ${ov.usage.maxUsers}`}`)),
          methods.length
            ? h('div', { class: 'metric' },
              h('span', { class: 'metric-name' }, 'Método de pago'),
              h('span', { class: 'metric-value' },
                methods.map((m) => `${m.brand ?? 'Tarjeta'} ···· ${m.last4 ?? ''}`).join(', ')))
            : null),
        manageButtons.length ? h('div', { class: 'toolbar-filters' }, manageButtons) : null,
        !ov.canManage
          ? h('p', { class: 'muted small' }, 'Puedes consultar la facturación; solo el propietario o un administrador puede modificarla.')
          : null),
      h('div', { class: 'toolbar' },
        h('h3', { class: 'section-title' }, 'Planes'),
        intervalToggle),
      h('div', { class: 'plan-grid' }, ov.plans.map((p) => planCard(ov, p))),
      h('p', { class: 'muted small' },
        'Precios sin IVA. Las funcionalidades marcadas «Próximamente» están incluidas en el plan pero aún no están disponibles; '
        + 'el plan Grupo (multilocal, hasta 3 locales) está en lista de espera hasta su activación.'),
      h('section', { class: 'card-pad stack' },
        h('h3', null, 'Facturas'),
        invoices.length
          ? h('div', { class: 'metric-list' }, invoices.map((inv) => h('div', { class: 'metric' },
            h('span', { class: 'metric-name' }, inv.number ?? inv.stripeInvoiceId,
              h('small', null, `${dateShort(inv.createdAt)} · ${inv.status ?? ''}`)),
            h('span', { class: 'metric-value' },
              `${formatPriceCents(inv.amountPaidCents || inv.amountDueCents, inv.currency)} `,
              inv.hostedInvoiceUrl ? h('a', { href: inv.hostedInvoiceUrl, target: '_blank', rel: 'noopener' }, 'Ver') : null,
              inv.invoicePdfUrl ? h('a', { href: inv.invoicePdfUrl, target: '_blank', rel: 'noopener' }, ' PDF') : null))))
          : h('p', { class: 'muted' }, 'Aún no hay facturas. Aparecerán aquí cuando Stripe emita la primera.')),
    );
  }

  load();
}
