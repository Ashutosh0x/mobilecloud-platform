#!/usr/bin/env sh
# Apply all pending MobileCloud migrations. Args are forwarded to
# scripts/db/migrate.mjs (e.g. --db, --to N).
set -eu
cd "$(dirname "$0")/.."
exec node scripts/db/migrate.mjs "$@"
