#!/usr/bin/env bash
# Protege la rama main: exige Pull Request y que pasen las comprobaciones de CI antes de fusionar.
# Pensado para un unico desarrollador:
#  - 0 aprobaciones obligatorias: GitHub no deja aprobar tu propio PR, con 1 aprobacion nadie podria fusionar.
#  - enforce_admins=false: el administrador puede saltarse la regla en una emergencia (p. ej. CI rota).
#    Cuando haya mas desarrolladores: subir las aprobaciones a 1 y poner enforce_admins=true.
# Bloquea pushes directos (via PR obligatorio), force-push y borrado de main.
# Requisitos: gh autenticado con permisos de administrador; CI ejecutada al menos una vez (los nombres de las
# comprobaciones deben existir) y la rama main ya subida.
# Uso:   scripts/protect-main.sh <propietario>/<repositorio>
# Prueba sin cambiar nada:   DRY_RUN=1 scripts/protect-main.sh <propietario>/<repositorio>
set -euo pipefail
repo="${1:?uso: scripts/protect-main.sh <propietario>/<repositorio>}"
read -r -d '' body <<'JSON' || true
{
  "required_status_checks": {
    "strict": true,
    "contexts": [
      "Typecheck, build y pruebas",
      "La demo se construye",
      "Dependencias y secretos"
    ]
  },
  "enforce_admins": false,
  "required_pull_request_reviews": { "required_approving_review_count": 0, "dismiss_stale_reviews": true },
  "restrictions": null,
  "required_linear_history": false,
  "allow_force_pushes": false,
  "allow_deletions": false
}
JSON
if [ "${DRY_RUN:-0}" = "1" ]; then echo "$body"; exit 0; fi
gh api "repos/${repo}/branches/main" --jq '.name' >/dev/null  # falla si main no existe en el remoto
printf '%s' "$body" | gh api -X PUT "repos/${repo}/branches/main/protection" --input -
echo "Proteccion de main aplicada en ${repo}"
