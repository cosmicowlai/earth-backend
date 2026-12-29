#!/bin/sh
set -eu
umask 077
: "${TRIPS_DATABASE_PATH:?Set an absolute database path}"
: "${BACKUP_DIR:?Set the backup directory}"
test -d "$BACKUP_DIR"
node scripts/snapshot.mjs backup "$TRIPS_DATABASE_PATH" "$BACKUP_DIR/earth-$(date -u +%Y%m%dT%H%M%SZ).sqlite"
