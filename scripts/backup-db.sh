#!/bin/bash
# ============================================
# PostgreSQL Database Backup Script
# ============================================
#
# Usage:
#   ./scripts/backup-db.sh
#   ./scripts/backup-db.sh /custom/backup/path
#
# The script creates a timestamped SQL dump of the database.
# ============================================

set -e

# Configuration
BACKUP_DIR="${1:-./backups}"
ENV_FILE="${MAILFLOW_ENV_FILE:-./server/.env}"
if [ -f "$ENV_FILE" ]; then
  # shellcheck disable=SC1090
  . "$ENV_FILE"
fi

CONTAINER_NAME="${MAILFLOW_DB_CONTAINER:-mailflow-postgres}"
DB_NAME="${POSTGRES_DB:-${DB_NAME:-mailflow}}"
DB_USER="${POSTGRES_USER:-${DB_USER:-mailflow}}"
TIMESTAMP=$(date +%Y%m%d_%H%M%S)
BACKUP_FILE="$BACKUP_DIR/mailflow_$TIMESTAMP.sql"

# Create backup directory if it doesn't exist
mkdir -p "$BACKUP_DIR"

echo "[Backup] Starting database backup..."
echo "[Backup] Container: $CONTAINER_NAME"
echo "[Backup] Database: $DB_NAME"
echo "[Backup] Output: $BACKUP_FILE"

# Check if container is running
if ! docker ps --format '{{.Names}}' | grep -q "^${CONTAINER_NAME}$"; then
    echo "[Backup] ERROR: Container '$CONTAINER_NAME' is not running"
    exit 1
fi

# Create backup
docker exec $CONTAINER_NAME pg_dump -U $DB_USER $DB_NAME > "$BACKUP_FILE"

# Compress backup
gzip "$BACKUP_FILE"
BACKUP_FILE="${BACKUP_FILE}.gz"

# Get file size
SIZE=$(ls -lh "$BACKUP_FILE" | awk '{print $5}')

echo "[Backup] =========================================="
echo "[Backup] Backup completed successfully!"
echo "[Backup] File: $BACKUP_FILE"
echo "[Backup] Size: $SIZE"
echo "[Backup] =========================================="

# Optional: Remove old backups (keep last 7 days)
# find "$BACKUP_DIR" -name "mailflow_*.sql.gz" -mtime +7 -delete
# echo "[Backup] Old backups cleaned up"
