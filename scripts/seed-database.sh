#!/usr/bin/env bash
# Seed a development database with clearly-labeled synthetic demo data.
# See docs/DATABASE-ARCHITECTURE.md. Never run against production data.
set -euo pipefail
cd "$(dirname "$0")/.."
exec node db/seeds/dev-seed.mjs "$@"
