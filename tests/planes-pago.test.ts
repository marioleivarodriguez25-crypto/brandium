import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PLANS } from '../src/shared/billing.ts';
import { billingConfigFromEnv, planPurchasable } from '../src/billing/config.ts';

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('Planes: pestaña visible en la navegación principal con ruta propia', () => {
  const main = read('web/js/main.js');
  assert.match(main, /id: 'plans', label: 'Planes'/);
  assert.match(main, /#\/plans/);
  assert.match(main, /title: 'Planes'/);
});

test('Planes: la página explica Apple Pay, tarjeta y SEPA sin simular cobro', () => {
  const page = read('web/js/pages/plans.js');
  assert.match(page, /Apple Pay/);
  assert.match(page, /Face ID/);
  assert.match(page, /SEPA/);
  assert.match(page, /sin IVA/);
  const billing = read('web/js/pages/settingsBilling.js');
  assert.match(billing, /Pago no configurado/);
  assert.match(billing, /Seleccionar \$\{plan\.name\}/);
  assert.match(billing, /Lista de espera/);
});

test('Planes: precios 49/79/99 y anual mensual×12 por defecto', () => {
  assert.equal(PLANS.esencial.monthlyPriceCents, 4900);
  assert.equal(PLANS.profesional.monthlyPriceCents, 7900);
  assert.equal(PLANS.grupo.monthlyPriceCents, 9900);
  const config = billingConfigFromEnv({});
  assert.equal(config.annualPriceCents.esencial, 58800);
  assert.equal(config.annualPriceCents.profesional, 94800);
  assert.equal(config.annualPriceCents.grupo, 118800);
  // Directorio incluido en los tres planes.
  for (const plan of Object.values(PLANS)) {
    assert.equal(plan.entitlements.supplierDirectory.included, true, plan.id);
  }
});

test('Planes: Grupo no comprable sin el flag; Esencial y Profesional sí', () => {
  const config = billingConfigFromEnv({});
  assert.equal(planPurchasable(config, PLANS.esencial), true);
  assert.equal(planPurchasable(config, PLANS.profesional), true);
  assert.equal(planPurchasable(config, PLANS.grupo), false);
  const on = billingConfigFromEnv({ BILLING_GRUPO_PURCHASABLE: '1' });
  assert.equal(planPurchasable(on, PLANS.grupo), true);
});

test('Pago: Checkout alojado con tarjeta (Apple Pay) y SEPA, en español', () => {
  const client = read('src/billing/stripeClient.ts');
  assert.match(client, /payment_method_types: \['card', 'sepa_debit'\]/);
  assert.match(client, /locale: 'es'/);
  // La vuelta de Checkout aterriza en la pestaña Planes.
  const service = read('src/services/billingService.ts');
  assert.match(service, /#\/plans\?checkout=success/);
  assert.match(service, /#\/plans\?checkout=cancelled/);
});

test('Pago: sin claves no se simula cobro y sk_live_ sigue rechazada', () => {
  const config = billingConfigFromEnv({});
  assert.equal(config.mode, 'unconfigured');
  assert.throws(
    () => billingConfigFromEnv({ STRIPE_SECRET_KEY: 'sk_live_ejemplo' }),
    /PRODUCCIÓN/,
  );
});
