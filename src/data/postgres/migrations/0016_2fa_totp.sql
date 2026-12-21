-- Brandium · migración 0016 · Verificación en dos pasos TOTP (2FA).
--
--  · user_two_factor: un registro por usuario (activación pendiente o activa).
--    El secreto TOTP solo vive CIFRADO (AES-256-GCM con clave en el entorno
--    del servidor, BRANDIUM_2FA_ENCRYPTION_KEY; ver src/services/totp.ts):
--    ni la base ni las copias de seguridad contienen el secreto en claro, y
--    sin la clave del entorno el ciphertext no sirve. last_used_counter es
--    el anti-replay (un código no vale dos veces).
--  · user_recovery_codes: códigos de recuperación de un solo uso, solo su
--    SHA-256 (60 bits de entropía por código, como los tokens de correo).
--  · Sin RLS, igual que users/sessions/auth_tokens (0003): son identidad
--    global (un usuario puede pertenecer a varias empresas) y el login ocurre
--    ANTES de elegir empresa, así que no hay tenant_id que filtrar. No
--    contienen datos de negocio; el acceso lo controla la aplicación con
--    consultas parametrizadas por user_id. La RLS de las tablas de empresa
--    (0002) no se toca ni se debilita.
--  · ON DELETE CASCADE desde users: borrar el usuario borra su 2FA.

CREATE TABLE user_two_factor (
  user_id            UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  secret_ciphertext  TEXT NOT NULL,
  status             TEXT NOT NULL CHECK (status IN ('pending', 'enabled')),
  last_used_counter  BIGINT,
  pending_expires_at TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL,
  confirmed_at       TIMESTAMPTZ,
  updated_at         TIMESTAMPTZ NOT NULL
);

CREATE TABLE user_recovery_codes (
  id         UUID PRIMARY KEY,
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash  TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  used_at    TIMESTAMPTZ,
  UNIQUE (user_id, code_hash)
);
CREATE INDEX idx_recovery_codes_user ON user_recovery_codes (user_id);

COMMENT ON TABLE user_two_factor IS
  '2FA TOTP por usuario: secreto solo cifrado (AES-256-GCM, clave en el entorno), nunca en claro ni exportable.';
COMMENT ON TABLE user_recovery_codes IS
  'Códigos de recuperación 2FA de un solo uso: solo el SHA-256 de cada código.';

-- El rol de aplicación (0002) necesita operar sobre las tablas nuevas.
GRANT SELECT, INSERT, UPDATE, DELETE ON user_two_factor, user_recovery_codes TO brandium_app;
