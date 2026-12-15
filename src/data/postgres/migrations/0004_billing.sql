-- Brandium · migración 0004 · S4: facturación y suscripciones (Stripe Billing, modo test).
--
--  · Stripe es la fuente de verdad; estas tablas guardan la representación sincronizada
--    (webhooks firmados + respuestas de la API) para decidir entitlements sin llamar
--    a Stripe en cada petición. Ninguna clave de Stripe vive en la base de datos.
--  · billing_plans: catálogo de planes aprobados el 15 dic 2026 (Esencial 49 €,
--    Profesional 79 €, Grupo 99 €/mes sin IVA). Espejo de src/shared/billing.ts,
--    que es la fuente de verdad en código; los Stripe Price IDs van por entorno.
--    Grupo nace no comprable (lista de espera) hasta que exista multilocal.
--  · Tablas de empresa (billing_customers, subscriptions, payment_records,
--    billing_trials): tenant_id NOT NULL con FK a tenants, claves compuestas donde
--    aplica y Row Level Security activada y FORZADA, igual que en 0002. Sin contexto
--    de empresa no se ve ni se escribe ninguna fila.
--  · subscription_events: registro de webhooks para idempotencia. Llega sin sesión
--    (lo autentica la firma de Stripe), así que no lleva RLS por tenant: la clave es
--    el id del evento de Stripe y tenant_id es informativo (puede ser NULL si el
--    evento no se pudo atribuir). No contiene payloads ni secretos, solo metadatos.
--  · Importes en céntimos enteros (como Stripe), moneda ISO en minúsculas.

-- ───── Catálogo de planes ─────
CREATE TABLE billing_plans (
  id                  TEXT PRIMARY KEY,
  name                TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  monthly_price_cents INTEGER NOT NULL CHECK (monthly_price_cents >= 0),
  currency            TEXT NOT NULL DEFAULT 'eur' CHECK (char_length(currency) = 3),
  max_locations       INTEGER NOT NULL CHECK (max_locations >= 1),
  max_users           INTEGER CHECK (max_users IS NULL OR max_users >= 1),
  purchasable         BOOLEAN NOT NULL DEFAULT true,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO billing_plans (id, name, monthly_price_cents, currency, max_locations, max_users, purchasable) VALUES
  ('esencial',    'Esencial',    4900, 'eur', 1, 2,    true),
  ('profesional', 'Profesional', 7900, 'eur', 1, 5,    true),
  ('grupo',       'Grupo',       9900, 'eur', 3, NULL, false)
ON CONFLICT (id) DO UPDATE SET
  name = EXCLUDED.name,
  monthly_price_cents = EXCLUDED.monthly_price_cents,
  currency = EXCLUDED.currency,
  max_locations = EXCLUDED.max_locations,
  max_users = EXCLUDED.max_users,
  purchasable = EXCLUDED.purchasable,
  updated_at = now();

-- ───── Cliente de Stripe por empresa ─────
CREATE TABLE billing_customers (
  tenant_id          UUID PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  stripe_customer_id TEXT NOT NULL UNIQUE CHECK (char_length(stripe_customer_id) BETWEEN 4 AND 255),
  email              TEXT CHECK (email IS NULL OR char_length(email) BETWEEN 3 AND 320),
  name               TEXT CHECK (name IS NULL OR char_length(name) <= 255),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ───── Suscripciones sincronizadas ─────
CREATE TABLE subscriptions (
  id                     UUID PRIMARY KEY,
  tenant_id              UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  stripe_subscription_id TEXT NOT NULL UNIQUE CHECK (char_length(stripe_subscription_id) BETWEEN 4 AND 255),
  stripe_customer_id     TEXT NOT NULL CHECK (char_length(stripe_customer_id) BETWEEN 4 AND 255),
  stripe_price_id        TEXT CHECK (stripe_price_id IS NULL OR char_length(stripe_price_id) <= 255),
  plan_id                TEXT REFERENCES billing_plans(id) ON DELETE RESTRICT,
  interval               TEXT CHECK (interval IS NULL OR interval IN ('month', 'year')),
  status                 TEXT NOT NULL CHECK (status IN (
                           'trialing', 'active', 'past_due', 'unpaid', 'canceled',
                           'incomplete', 'incomplete_expired', 'paused')),
  current_period_start   TIMESTAMPTZ,
  current_period_end     TIMESTAMPTZ,
  trial_start            TIMESTAMPTZ,
  trial_end              TIMESTAMPTZ,
  cancel_at_period_end   BOOLEAN NOT NULL DEFAULT false,
  cancel_at              TIMESTAMPTZ,
  canceled_at            TIMESTAMPTZ,
  payment_failed_at      TIMESTAMPTZ,
  last_event_at          TIMESTAMPTZ,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_subscriptions_tenant_id UNIQUE (tenant_id, id)
);
CREATE INDEX idx_subscriptions_tenant ON subscriptions (tenant_id, created_at DESC);
CREATE INDEX idx_subscriptions_customer ON subscriptions (stripe_customer_id);

-- ───── Facturas/pagos sincronizados ─────
CREATE TABLE payment_records (
  id                     UUID PRIMARY KEY,
  tenant_id              UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  stripe_invoice_id      TEXT NOT NULL UNIQUE CHECK (char_length(stripe_invoice_id) BETWEEN 4 AND 255),
  stripe_subscription_id TEXT CHECK (stripe_subscription_id IS NULL OR char_length(stripe_subscription_id) <= 255),
  stripe_customer_id     TEXT CHECK (stripe_customer_id IS NULL OR char_length(stripe_customer_id) <= 255),
  number                 TEXT CHECK (number IS NULL OR char_length(number) <= 64),
  status                 TEXT CHECK (status IS NULL OR status IN ('draft', 'open', 'paid', 'uncollectible', 'void')),
  amount_due_cents       INTEGER NOT NULL DEFAULT 0,
  amount_paid_cents      INTEGER NOT NULL DEFAULT 0,
  currency               TEXT NOT NULL DEFAULT 'eur' CHECK (char_length(currency) = 3),
  period_start           TIMESTAMPTZ,
  period_end             TIMESTAMPTZ,
  hosted_invoice_url     TEXT,
  invoice_pdf_url        TEXT,
  paid_at                TIMESTAMPTZ,
  last_event_at          TIMESTAMPTZ,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_payment_records_tenant_id UNIQUE (tenant_id, id)
);
CREATE INDEX idx_payment_records_tenant ON payment_records (tenant_id, created_at DESC);

-- ───── Prueba gratuita local (una por empresa; anti-abuso por hash de correo) ─────
CREATE TABLE billing_trials (
  tenant_id    UUID PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  plan_id      TEXT NOT NULL REFERENCES billing_plans(id) ON DELETE RESTRICT,
  started_at   TIMESTAMPTZ NOT NULL,
  ends_at      TIMESTAMPTZ NOT NULL CHECK (ends_at > started_at),
  email_hash   TEXT NOT NULL CHECK (char_length(email_hash) = 64),
  converted_at TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_billing_trials_email ON billing_trials (email_hash);

-- ───── Registro de webhooks (idempotencia; sin sesión, autenticado por firma) ─────
CREATE TABLE subscription_events (
  stripe_event_id  TEXT PRIMARY KEY CHECK (char_length(stripe_event_id) BETWEEN 4 AND 255),
  type             TEXT NOT NULL CHECK (char_length(type) BETWEEN 1 AND 128),
  tenant_id        UUID REFERENCES tenants(id) ON DELETE SET NULL,
  event_created_at TIMESTAMPTZ NOT NULL,
  processed_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  outcome          TEXT NOT NULL CHECK (outcome IN ('processed', 'ignored', 'duplicate', 'stale', 'error')),
  detail           TEXT NOT NULL DEFAULT '' CHECK (char_length(detail) <= 500)
);
CREATE INDEX idx_subscription_events_tenant ON subscription_events (tenant_id, processed_at DESC);
CREATE INDEX idx_subscription_events_type ON subscription_events (type, processed_at DESC);

-- ───── Row Level Security (mismo patrón que 0002) ─────
DO $$
DECLARE
  t TEXT;
  tables TEXT[] := ARRAY['billing_customers', 'subscriptions', 'payment_records', 'billing_trials'];
BEGIN
  FOREACH t IN ARRAY tables LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR SELECT USING (tenant_id = brandium_current_tenant())', t || '_tenant_select', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR INSERT WITH CHECK (tenant_id = brandium_current_tenant())', t || '_tenant_insert', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR UPDATE USING (tenant_id = brandium_current_tenant()) WITH CHECK (tenant_id = brandium_current_tenant())', t || '_tenant_update', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR DELETE USING (tenant_id = brandium_current_tenant())', t || '_tenant_delete', t);
  END LOOP;
END $$;

-- Webhooks: llegan sin sesión y hay que resolver qué empresa es un cliente de Stripe.
-- Igual que las invitaciones en 0002, la transacción fija app.stripe_customer_id con el
-- id exacto del evento firmado; sin ese valor exacto no se ve ninguna fila ajena.
CREATE POLICY billing_customers_webhook_select ON billing_customers FOR SELECT
  USING (stripe_customer_id = NULLIF(current_setting('app.stripe_customer_id', true), ''));

-- Anti-abuso de prueba: comprobar si un correo (hash) ya consumió prueba en otra empresa.
-- La transacción fija app.trial_email_hash con el hash exacto; solo se cuentan coincidencias.
CREATE POLICY billing_trials_email_select ON billing_trials FOR SELECT
  USING (email_hash = NULLIF(current_setting('app.trial_email_hash', true), ''));

-- billing_plans es catálogo público de solo lectura para la aplicación.
ALTER TABLE billing_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing_plans FORCE ROW LEVEL SECURITY;
CREATE POLICY billing_plans_select ON billing_plans FOR SELECT USING (true);

-- El rol de aplicación (0002) necesita operar sobre las tablas nuevas.
GRANT SELECT ON billing_plans TO brandium_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON billing_customers, subscriptions, payment_records, billing_trials, subscription_events TO brandium_app;
