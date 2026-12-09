#!/usr/bin/env bash
# Protege la rama main: exige PR y que pasen las comprobaciones de CI antes de fusionar.
# Requiere: gh autenticado con permisos de administrador del repositorio, y que CI ya se haya ejecutado
# al menos una vez (para que GitHub conozca los nombres de las comprobaciones).
# Uso: scripts/protect-main.sh <propietario>/<repositorio>
set -euo pipefail
repo="${1:?uso: scripts/protect-main.sh <propietario>/<repositorio>}"
gh api -X PUT "repos/${repo}/branches/main/protection" --input - <<JSON
{
  "required_status_checks": {
    "strict": true,
    "contexts": [
      "Typecheck, build y pruebas",
      "La demo se construye",
      "Dependencias y secretos"
    ]
  },
  "enforce_admins": true,
  "required_pull_request_reviews": { "required_approving_review_count": 1, "dismiss_stale_reviews": true },
  "restrictions": null,
  "required_linear_history": false,
  "allow_force_pushes": false,
  "allow_deletions": false
}
JSON
echo "Proteccion de main aplicada en ${repo}"
