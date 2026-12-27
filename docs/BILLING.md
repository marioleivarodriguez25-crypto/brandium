# Facturación y suscripciones (S4 · Stripe Billing)

Stripe Billing integrado en el monolito, **solo en modo test**: sin claves de
producción (una clave `sk_live_` impide arrancar) y sin cobros reales. Sin
configurar, el panel de facturación muestra los planes y el estado, pero no se
puede pagar y **ningún acceso se bloquea**.

> Estado honesto: la integración está implementada con el SDK oficial
> (`stripe` de npm) y configuración por entorno, y probada con dobles del
> cliente Stripe y payloads de webhook firmados localmente verificando la
> firma real con la librería. **No se ha ejecutado contra Stripe Test Mode
> real** porque no hay claves (ni de test) en el entorno. Al final de este
> documento están los pasos exactos que faltan.

## Planes (aprobados el 15 dic 2026)

Única fuente de verdad: `src/shared/billing.ts` (precios, límites y
entitlements). Ningún otro sitio hardcodea precios.

| Plan | Precio (sin IVA) | Locales | Usuarios | Incluye |
|---|---|---|---|---|
| Esencial | 49 €/mes | 1 | 2 | Kitchen/Food Cost, ingredientes/proveedores/compras, inventario básico con alertas, Finanzas, soporte por correo |
| Profesional ⭐ | 79 €/mes | 1 | 5 con roles | Todo Esencial + 5 informes CSV/PDF, informes programados, Brandium AI (reglas), notificaciones, fianzas e importación CSV de ventas |
| Grupo | 99 €/mes | 3 | Ilimitados | Todo Profesional + multilocal (hasta 3 locales) y comparativa entre locales, OCR, soporte prioritario — **lista de espera** (multilocal implementado, Grupo aún no vendible) |

- Las funcionalidades que aún no existen figuran como entitlements con
  `available: false`: la UI las marca «Próximamente» y no las anuncia como
  disponibles hoy.
- Grupo no es comprable hasta activar `BILLING_GRUPO_PURCHASABLE=1`
  (decisión de Mario; multilocal ya existe, ver `MULTILOCAL.md`).
- Anual configurable: precio mostrado por entorno
  (`BILLING_ANNUAL_PRICE_CENTS_<PLAN>`, por defecto 12 × mensual, sin descuento) y Price ID
  anual por entorno. Sin Price ID anual, el botón anual aparece deshabilitado.

## Configuración (solo variables de entorno)

```bash
# Claves de Stripe (SOLO test en S4). Nunca en el frontend ni en el repo.
STRIPE_SECRET_KEY=sk_test_...            # secreta, solo servidor
STRIPE_WEBHOOK_SECRET=whsec_...          # firma del endpoint de webhooks

# Price IDs creados en Stripe (test) con los importes de arriba, sin IVA
STRIPE_PRICE_ESENCIAL_MONTH=price_...
STRIPE_PRICE_PROFESIONAL_MONTH=price_...
STRIPE_PRICE_GRUPO_MONTH=price_...
STRIPE_PRICE_ESENCIAL_YEAR=price_...     # opcionales
STRIPE_PRICE_PROFESIONAL_YEAR=price_...
STRIPE_PRICE_GRUPO_YEAR=price_...

APP_BASE_URL=https://tu-dominio.example  # success/cancel de Checkout y portal
TRIAL_DAYS=14                            # prueba gratuita (0 = sin prueba)
BILLING_GRACE_DAYS=7                     # gracia tras un pago fallido
BILLING_ENFORCE=0                        # 1 = aplicar límites de plan en servidor
BILLING_GRUPO_PURCHASABLE=0              # 1 = permitir comprar Grupo
```

Sin `STRIPE_SECRET_KEY` la facturación queda sin configurar (aviso al
arrancar, panel informativo, cero cobros). Con clave de test pero sin
`STRIPE_WEBHOOK_SECRET` o sin Price IDs, el arranque avisa de qué falta.

## Flujo

1. **Cliente por empresa**: al contratar se crea (una sola vez, con clave de
   idempotencia estable por empresa) un Customer de Stripe con
   `metadata.tenant_id`. Se guarda en `billing_customers`.
2. **Checkout**: `POST /api/billing/checkout` con `{planId, interval}`. El
   Price ID sale de la configuración del servidor; el frontend nunca envía
   importes. Sesión de Checkout en modo suscripción, con prueba gratuita si
   la empresa y el correo no la consumieron. Clave de idempotencia por
   empresa+plan+intervalo+cliente: un doble clic no duplica sesiones.
3. **Confirmación solo por webhook firmado**: volver a la URL de éxito **no**
   activa nada; la UI muestra «pago en confirmación» y recarga el estado real.
4. **Portal de Stripe**: método de pago, facturas y datos de facturación se
   gestionan en el Customer Portal (`POST /api/billing/portal`).
5. **Cambio de plan**: actualiza el item de la suscripción con prorrateo de
   Stripe. Bajar a un plan cuyos límites ya se superan (p. ej. 4 usuarios →
   Esencial) se rechaza con explicación.
6. **Cancelar / reactivar**: cancelación al final del periodo
   (`cancel_at_period_end`); acceso hasta `current_period_end` y reactivable
   hasta entonces. Los datos nunca se borran por cancelar.
7. **Renovaciones y pagos fallidos**: llegan por webhook
   (`invoice.paid`, `invoice.payment_failed`,
   `invoice.payment_action_required`) y actualizan `payment_records` y el
   estado de la suscripción.

## Webhooks

Endpoint: `POST /api/billing/webhook` (público: lo autentica la firma).

- Firma verificada con la librería oficial de Stripe sobre el **cuerpo crudo**
  (`stripe.webhooks.constructEvent`, tolerancia por defecto de 300 s). Firma
  inválida → 400 sin tocar estado.
- Eventos procesados: `checkout.session.completed`,
  `customer.subscription.created/updated/deleted`, `invoice.paid`,
  `invoice.payment_failed`, `invoice.payment_action_required`. El resto se
  registra como ignorado.
- **Idempotencia**: `subscription_events` con PK = id del evento; un duplicado
  responde 200 sin reprocesar.
- **Fuera de orden**: cada suscripción guarda `last_event_at` (created del
  último evento aplicado); un evento más antiguo no pisa el estado.
- **Atribución a empresa**: por cliente de Stripe registrado
  (`billing_customers`); la metadata solo se acepta si no contradice al
  cliente. Eventos `livemode` se registran y se ignoran (S4 es solo test).
- Error interno al procesar → 500 para que Stripe reintente (es idempotente).
- Logs seguros: tipo de evento y resultado, nunca secretos ni payloads.

## Prueba gratuita

`TRIAL_DAYS` (defecto 14, sin imponer duración comercial definitiva):

- **En Checkout**: `trial_period_days` si la empresa no consumió prueba.
- **Local sin tarjeta**: `POST /api/billing/trial` inicia la prueba en la BD
  (`billing_trials`) con inicio/fin y días restantes en el panel.
- **Anti-abuso básico**: una prueba por empresa y una por correo (hash
  SHA-256) entre empresas. Al activarse una suscripción real, la prueba se
  marca convertida y no se repite en Checkout.
- Fin de prueba sin suscripción → acceso restringido (ver entitlement).

## Entitlement y límites

Política centralizada en `src/billing/entitlement.ts`:

| Estado | Acceso |
|---|---|
| `trialing`, `active` | Completo (también con cancelación programada, hasta fin de periodo) |
| `past_due` | Gracia `BILLING_GRACE_DAYS` desde el primer fallo; después restringido |
| `incomplete` | Restringido con aviso para completar el pago |
| `unpaid`, `canceled`, `incomplete_expired`, `paused`, sin suscripción | Restringido |

- «Restringido» no borra ni oculta datos: con `BILLING_ENFORCE=1` dejan de
  ampliarse los límites (no más usuarios/locales de los del plan) y la UI
  avisa. Por defecto `BILLING_ENFORCE` está apagado para no romper
  instalaciones existentes; el entitlement se calcula y se expone siempre.
- Nunca se bloquea por un simple retraso de sincronización: un periodo
  vencido hace menos de 72 h con estado `active` se respeta hasta que un
  webhook diga lo contrario.
- Límites aplicados en servidor (con enforce): invitar/crear/aceptar miembros
  (`assertCanAddMember`, 402 `plan_limit_users`) y crear otra empresa/local
  (`assertCanCreateLocation`, 402 `plan_limit_locations`) y crear/reactivar
  un local (`assertCanAddLocation`, mismo código). En multilocal cuentan
  los locales **activos**; los desactivados no ocupan plaza.
  Al invitar o crear una cuenta, las invitaciones pendientes vigentes
  reservan plaza del límite de usuarios (2/5/ilimitado); al aceptar una
  invitación no se cuentan las pendientes, porque esa plaza ya estaba
  reservada. El límite de locales (1/1/3) se comprueba contra el plan de
  todas las empresas del propietario: basta que una lo cubra.

## Permisos y seguridad

- `billing:read` (todos los roles): ver plan, estado, facturas y método de
  pago (solo marca y últimos 4 dígitos).
- `billing:write` (owner/admin): contratar, cambiar de plan, portal,
  cancelar/reactivar, iniciar prueba. Employee y manager no modifican nada.
- Aislamiento multi-tenant: en PostgreSQL, RLS + FORCE en
  `billing_customers`, `subscriptions`, `payment_records` y `billing_trials`
  (migración `0004_billing.sql`); en SQLite/memoria, consultas acotadas por
  `tenant_id`. La resolución de webhooks usa una política RLS con el id exacto
  de cliente fijado en la transacción (mismo patrón que invitaciones en S2).
- Sin secretos en frontend, API, logs ni BD. Importes siempre desde el Price
  de Stripe o la configuración, nunca del cliente.

## Datos (migración 0004 / SQLite v6)

`billing_plans` (catálogo 49/79/99), `billing_customers`,
`subscriptions` (estado, periodo, prueba, cancelación programada,
`payment_failed_at`, `last_event_at`), `subscription_events` (idempotencia),
`payment_records` (facturas sincronizadas) y `billing_trials`. Stripe es la
fuente de verdad; la BD guarda la representación sincronizada. Equivalentes en
SQLite (v6) y memoria (demo, sin Stripe).

## API

| Método y ruta | Permiso | Qué hace |
|---|---|---|
| `GET /api/billing` | billing:read | Planes, suscripción, entitlement, prueba, uso |
| `GET /api/billing/plans` | billing:read | Catálogo de planes |
| `POST /api/billing/checkout` | billing:write | Crea sesión de Checkout → `{url}` |
| `POST /api/billing/change-plan` | billing:write | Cambia de plan/intervalo con prorrateo |
| `POST /api/billing/portal` | billing:write | Sesión del Customer Portal → `{url}` |
| `POST /api/billing/cancel` | billing:write | Cancela al fin del periodo |
| `POST /api/billing/reactivate` | billing:write | Deshace la cancelación programada |
| `POST /api/billing/trial` | billing:write | Inicia prueba gratuita local |
| `GET /api/billing/invoices` | billing:read | Facturas (Stripe si responde; si no, copia local) |
| `GET /api/billing/payment-methods` | billing:read | Marca y últimos 4 dígitos |
| `POST /api/billing/webhook` | firma Stripe | Webhooks (ver arriba) |

Panel: pestaña principal **Planes** (`#/plans`, diseño Brandium, `#101820` /
`#00D6A3` / Inter) con los tres planes, mensual/anual, plan actual marcado y
Grupo en lista de espera mientras el flag esté apagado; el mismo panel sigue
en Configuración → Facturación. Al pulsar «Seleccionar» se abre Stripe
Checkout alojado.

## Apple Pay, tarjeta y SEPA

La sesión de Checkout pide `allowed_payment_method_types: ['card', 'sepa_debit']` y
`locale: 'es'`. En iPhone con Safari, Checkout alojado ofrece **Apple Pay**
(doble toque + Face ID) dentro de tarjeta, si el dispositivo tiene tarjeta en
Wallet y Apple Pay está activado en la cuenta de Stripe. Según la
documentación oficial de Stripe, con Checkout alojado Apple Pay funciona sin
configuración adicional; el registro/verificación de dominio solo hace falta
con Elements o Checkout integrado, que Brandium no usa. Como alternativa, el
cliente rellena su tarjeta o su IBAN (domiciliación SEPA, disponible en
España si se activa en el Dashboard; precios en EUR) en la página segura de
Stripe: Brandium nunca ve ni guarda esos datos.

Sin claves de Stripe (demo o servidor sin configurar) la pestaña Planes se
ve, pero el botón dice «Pago no configurado» y no se simula ningún cobro.

## Tests

- `tests/billing-s4.test.ts`: planes/configuración, cliente y Checkout con
  idempotencia, Grupo en lista de espera, permisos por rol, cambio de plan,
  portal, cancelación/reactivación, recuperación ante fallo de Stripe,
  prueba gratuita y anti-abuso, webhooks con **firma real de la librería**
  (válida e inválida), duplicados, desorden, renovación, pago fallido con
  gracia, entitlement por estado, aislamiento SQLite, límites y flujo HTTP
  completo. Doble del puerto Stripe; nada contra Stripe real.
- `tests/billing.postgres.test.ts`: migración 0004, RLS + FORCE, aislamiento
  con consultas directas del rol de aplicación, resolución de webhooks,
  anti-abuso y restricciones, contra PostgreSQL real (en CI).

## Lo que falta para probar contra Stripe Test Mode real

1. Cuenta de Stripe (o acceso a una) y activar el **modo test**.
2. Crear en test los productos/precios recurrentes: Esencial 49 €/mes,
   Profesional 79 €/mes y Grupo 99 €/mes, sin IVA (y los anuales si se
   quieren vender: por defecto 588/948/1.188 €/año (mensual × 12, sin descuento)).
3. Configurar en el servidor (nunca en el repo):
   `STRIPE_SECRET_KEY` de test, los `STRIPE_PRICE_*` con los Price IDs
   creados y `APP_BASE_URL` pública.
4. Webhooks: en local, `stripe listen --forward-to
   http://127.0.0.1:3000/api/billing/webhook` y copiar el `whsec_...` a
   `STRIPE_WEBHOOK_SECRET`; en un servidor público, crear el endpoint en el
   Dashboard con los 7 eventos listados arriba.
5. Activar el Customer Portal en el Dashboard de test (facturas, método de
   pago, cancelación).
6. Probar con tarjetas de test: `4242 4242 4242 4242` (pago correcto),
   `4000 0000 0000 0341` (falla al cobrar la suscripción) y
   `4000 0025 0000 3155` (requiere autenticación 3DS), verificando Checkout →
   webhook → estado en el panel, renovación con relojes de prueba
   (test clocks), pago fallido, cancelación y reactivación.
7. Solo después de validar en test y con decisión expresa de Mario: claves de
   producción, precios reales, IVA/facturación legal y `BILLING_ENFORCE=1`.
   S4 no activa nada de eso.
