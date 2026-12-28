#!/bin/bash
# ============================================
# MailFlow PostgreSQL Database Backup Script
# ============================================
#
# Usage:
#   ./scripts/backup-db.sh
#   ./scripts/backup-db.sh /custom/backup/path
#
# Override defaults via environment variables:
#   CONTAINER_NAME=mailflow-postgres DB_NAME=mailflow DB_USER=mailflow ./scripts/backup-db.sh
# ============================================

set -euo pipefail

BACKUP_DIR="${1:-./backups}"
CONTAINER_NAME="${CONTAINER_NAME:-mailflow-postgres}"
DB_NAME="${DB_NAME:-mailflow}"
DB_USER="${DB_USER:-mailflow}"
TIMESTAMP=$(date +%Y%m%d_%H%M%S)
BACKUP_FILE="$BACKUP_DIR/${DB_NAME}_${TIMESTAMP}.sql"

mkdir -p "$BACKUP_DIR"

echo "[Backup] Starting database backup..."
echo "[Backup] Container: $CONTAINER_NAME"
echo "[Backup] Database: $DB_NAME"
echo "[Backup] Output: $BACKUP_FILE"

if ! docker ps --format '{{.Names}}' | grep -q "^${CONTAINER_NAME}$"; then
    echo "[Backup] ERROR: Container '$CONTAINER_NAME' is not running" >&2
    exit 1
fi

# Never replace an existing archive, including a same-second retry.
set -C
if [ -e "$BACKUP_FILE" ] || [ -e "$BACKUP_FILE.gz" ]; then
    echo "HISTORY_PROTECTED" >&2
    exit 1
fi
docker exec "$CONTAINER_NAME" pg_dump -U "$DB_USER" "$DB_NAME" > "$BACKUP_FILE"

gzip "$BACKUP_FILE"
BACKUP_FILE="${BACKUP_FILE}.gz"
SIZE=$(ls -lh "$BACKUP_FILE" | awk '{print $5}')

echo "[Backup] =========================================="
echo "[Backup] Backup completed successfully!"
echo "[Backup] File: $BACKUP_FILE"
echo "[Backup] Size: $SIZE"
echo "[Backup] =========================================="
