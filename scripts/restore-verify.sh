#!/usr/bin/env bash
# Restaura una copia en una base DESECHABLE y verifica integridad.
# Uso: RESTORE_DATABASE_URL=postgresql://…/brandium_restore_test \
#      CONFIRM_DISPOSABLE=1 scripts/restore-verify.sh copia.dump
# Nunca apuntes esto a producción: borra y recrea los objetos restaurados.
set -euo pipefail
: "${RESTORE_DATABASE_URL:?Define RESTORE_DATABASE_URL (base desechable)}"
: "${CONFIRM_DISPOSABLE:?Define CONFIRM_DISPOSABLE=1 para confirmar que la base es desechable}"
dump="${1:?Uso: restore-verify.sh copia.dump}"
case "$RESTORE_DATABASE_URL" in
  *prod*) echo "RESTORE_DATABASE_URL parece producción; abortado" >&2; exit 1;;
esac
# pg_restore de una versión mayor que el servidor puede emitir parámetros
# desconocidos (p. ej. transaction_timeout): se tolera solo ese error y la
# verificación posterior decide si la restauración es válida.
restore_log="$(mktemp)"
if ! pg_restore --clean --if-exists --no-owner --no-privileges \
  --dbname "$RESTORE_DATABASE_URL" "$dump" 2>"$restore_log"; then
  if grep -vE 'transaction_timeout|errors ignored on restore' "$restore_log" | grep -q 'error'; then
    cat "$restore_log" >&2; exit 1
  fi
  echo "Aviso: errores menores de versión ignorados en la restauración" >&2
fi
psql "$RESTORE_DATABASE_URL" -v ON_ERROR_STOP=1 -At <<'SQL'
SELECT 'tablas=' || count(*) FROM information_schema.tables WHERE table_schema='public';
SELECT 'rls_forced=' || count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
 WHERE n.nspname='public' AND c.relrowsecurity AND c.relforcerowsecurity;
SELECT 'tenants=' || count(*) FROM tenants;
SELECT 'users=' || count(*) FROM users;
SELECT 'ingredients=' || count(*) FROM ingredients;
SELECT 'fk_huerfanas_ingredients=' || count(*) FROM ingredients i
 LEFT JOIN tenants t ON t.id=i.tenant_id WHERE t.id IS NULL;
SQL
echo "Restauración verificada en base desechable."
