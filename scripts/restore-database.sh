#!/usr/bin/env sh
# Restore the MobileCloud database from a verified backup file.
set -eu
cd "$(dirname "$0")/.."
exec node scripts/db/restore.mjs "$@"
