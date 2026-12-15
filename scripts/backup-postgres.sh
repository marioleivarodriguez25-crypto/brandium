#!/usr/bin/env bash
# Copia lógica de PostgreSQL en formato custom (restaurable con pg_restore).
# Uso: DATABASE_URL=postgresql://… scripts/backup-postgres.sh [directorio]
# En producción esto lo hace el proveedor gestionado (PITR); este script es el
# respaldo manual/portable y el usado en la prueba de restauración de S7.
# El archivo contiene datos personales: guárdalo cifrado y fuera del repo.
set -euo pipefail
: "${DATABASE_URL:?Define DATABASE_URL}"
dir="${1:-backups}"
mkdir -p "$dir"
file="$dir/brandium-$(date -u +%Y%m%dT%H%M%SZ).dump"
pg_dump --format=custom --no-owner --no-privileges "$DATABASE_URL" --file "$file"
sha256sum "$file" > "$file.sha256"
echo "Copia creada: $file"
