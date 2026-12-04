#!/usr/bin/env sh
# Verify schema integrity, foreign keys and migration checksums.
set -eu
cd "$(dirname "$0")/.."
exec node scripts/db/verify.mjs "$@"
