#!/usr/bin/env sh
# Take a consistent, verified backup of the MobileCloud database.
set -eu
cd "$(dirname "$0")/.."
exec node scripts/db/backup.mjs "$@"
