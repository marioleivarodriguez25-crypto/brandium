-- Brandium · migración 0003 · S3: autenticación completa.
--
--  · users.email_verified_at: cuándo verificó su correo. Los usuarios existentes quedan
--    verificados con su fecha de alta (ya entraban con su contraseña); los registros
--    públicos nuevos nacen sin verificar y no pueden iniciar sesión hasta verificar.
--  · auth_tokens: tokens de un solo uso enviados por correo (verificación 24 h,
--    recuperación 1 h). Solo se guarda el SHA-256 del token, nunca el token en claro.
--  · auth_events: eventos para rate-limit persistente (fallos de login, registro,
--    recuperación, reenvíos). La clave llega hasheada (SHA-256) desde la aplicación:
--    no se guardan correos ni direcciones IP en claro.
--  · Sin RLS en auth_tokens/auth_events, igual que users/sessions: son identidad global
--    (un usuario puede pertenecer a varias empresas) y la verificación/recuperación
--    ocurren ANTES de elegir empresa, así que no hay tenant_id que filtrar. No contienen
--    datos de negocio; el acceso lo controla la aplicación con consultas parametrizadas
--    por hash de token o por clave hasheada. La RLS de las tablas de empresa (0002)
--    no se toca ni se debilita.

ALTER TABLE users ADD COLUMN email_verified_at TIMESTAMPTZ;
UPDATE users SET email_verified_at = created_at WHERE email_verified_at IS NULL;

CREATE TABLE auth_tokens (
  id         UUID PRIMARY KEY,
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose    TEXT NOT NULL CHECK (purpose IN ('verify_email', 'password_reset')),
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at    TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_auth_tokens_user ON auth_tokens (user_id, purpose);
CREATE INDEX idx_auth_tokens_expires ON auth_tokens (expires_at);

CREATE TABLE auth_events (
  key TEXT NOT NULL,
  at  TIMESTAMPTZ NOT NULL
);
CREATE INDEX idx_auth_events_key_at ON auth_events (key, at);
CREATE INDEX idx_auth_events_at ON auth_events (at);

-- El rol de aplicación (0002) necesita operar sobre las tablas nuevas.
GRANT SELECT, INSERT, UPDATE, DELETE ON auth_tokens, auth_events TO brandium_app;
