#!/usr/bin/env sh
# Roll MobileCloud migrations back. Defaults to rolling back one version;
# pass an explicit target: scripts/rollback-migration.sh --down 2
set -eu
cd "$(dirname "$0")/.."
if [ "${1:-}" = "" ]; then
  exec node scripts/db/migrate.mjs --down 0
fi
exec node scripts/db/migrate.mjs "$@"
