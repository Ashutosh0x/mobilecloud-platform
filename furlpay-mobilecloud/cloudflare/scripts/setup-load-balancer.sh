#!/usr/bin/env bash
#
# FurlPay MobileCloud 2026 - Cloudflare Load Balancing bootstrap (idempotent).
#
# Provisions the L7 failover topology around the Windows 11 primary PC tunnel
# and the Android secondary edge node:
#   1. HTTPS health monitor on /healthz validating the JSON body.
#   2. Primary pool  -> <PC_TUNNEL_UUID>.cfargotunnel.com
#   3. Failover pool -> Android edge / Durable Object origin
#   4. Fallback pool -> cloud maintenance / read-only static
#   5. Load balancer  -> steering_policy "off" (ordered failover) + session affinity
#   6. Monitor group template (readiness + quorum checks).
#
# Every step lists existing resources by name first, so re-running is safe.
#
# Required environment:
#   CF_API_TOKEN, CF_ACCOUNT_ID, CF_ZONE_ID
# Optional (with sane defaults):
#   PC_TUNNEL_UUID          Cloudflare Tunnel UUID of the Windows PC
#   ANDROID_DO_ORIGIN       hostname of the Android edge / DO origin
#   FALLBACK_ORIGIN         cloud maintenance origin hostname
#   LB_HOSTNAME             public load balancer hostname (default app.furlpay.example)
#
# Requires: curl, jq
#
# @see FurlPay_MobileCloud_2026_Architecture_and_Implementation_Report.md (7.3)
set -euo pipefail

# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------
API_BASE="https://api.cloudflare.com/client/v4"

: "${CF_API_TOKEN:?CF_API_TOKEN is required}"
: "${CF_ACCOUNT_ID:?CF_ACCOUNT_ID is required}"
: "${CF_ZONE_ID:?CF_ZONE_ID is required}"

PC_TUNNEL_UUID="${PC_TUNNEL_UUID:-}"
ANDROID_DO_ORIGIN="${ANDROID_DO_ORIGIN:-edge.furlpay.example}"
FALLBACK_ORIGIN="${FALLBACK_ORIGIN:-cloud-maintenance.furlpay.example}"
LB_HOSTNAME="${LB_HOSTNAME:-app.furlpay.example}"

MONITOR_DESC="FurlPay Edge Node /healthz"
PC_POOL_NAME="furlpay-pc-primary-pool"
ANDROID_POOL_NAME="furlpay-android-failover-pool"
FALLBACK_POOL_NAME="furlpay-cloud-fallback-pool"
LB_DESC="FurlPay MobileCloud PC-primary -> Android-failover"
MONITOR_GROUP_NAME="furlpay-edge-readiness"

if ! command -v jq >/dev/null 2>&1; then
  echo "FATAL: jq is required but not installed." >&2
  exit 1
fi

log() { echo "[furlpay-lb] $*"; }

# ---------------------------------------------------------------------------
# Thin Cloudflare API v4 wrapper. Fails loudly on !success.
# ---------------------------------------------------------------------------
cf_api() {
  local method="$1" path="$2" body="${3:-}"
  local args=(-sS -X "${method}"
    -H "Authorization: Bearer ${CF_API_TOKEN}"
    -H "Content-Type: application/json"
    "${API_BASE}${path}")
  if [[ -n "${body}" ]]; then
    args+=(--data "${body}")
  fi

  local response
  response="$(curl "${args[@]}")"

  if [[ "$(jq -r '.success // false' <<<"${response}")" != "true" ]]; then
    echo "FATAL: Cloudflare API ${method} ${path} failed:" >&2
    echo "${response}" | jq . >&2 || echo "${response}" >&2
    exit 1
  fi
  echo "${response}"
}

# ---------------------------------------------------------------------------
# 1. Health monitor
# ---------------------------------------------------------------------------
MONITOR_ID="$(cf_api GET "/accounts/${CF_ACCOUNT_ID}/load_balancers/monitors?per_page=100" \
  | jq -r --arg d "${MONITOR_DESC}" '.result[] | select(.description==$d) | .id' | head -n1)"

if [[ -n "${MONITOR_ID}" ]]; then
  log "Reusing existing monitor ${MONITOR_ID} (${MONITOR_DESC})"
else
  log "Creating HTTPS health monitor for ${MONITOR_DESC}"
  MONITOR_ID="$(cf_api POST "/accounts/${CF_ACCOUNT_ID}/load_balancers/monitors" "$(jq -n \
    --arg d "${MONITOR_DESC}" \
    --arg host "${LB_HOSTNAME}" \
    '{
      type: "https",
      description: $d,
      method: "GET",
      path: "/healthz",
      expected_codes: "200",
      expected_body: "\"status\":\"healthy\"",
      interval: 15,
      timeout: 5,
      retries: 2,
      consecutive_down: 2,
      consecutive_up: 2,
      follow_redirects: false,
      allow_insecure: false,
      header: { Host: [$host], "User-Agent": ["FurlPay-LB-Monitor/2026"] }
    }')" | jq -r '.result.id')"
  log "Created monitor ${MONITOR_ID}"
fi

# ---------------------------------------------------------------------------
# 2/3/4. Pools
# ---------------------------------------------------------------------------
ensure_pool() {
  local pool_name="$1" payload="$2"
  local pool_id
  pool_id="$(cf_api GET "/accounts/${CF_ACCOUNT_ID}/load_balancers/pools?per_page=100" \
    | jq -r --arg n "${pool_name}" '.result[] | select(.name==$n) | .id' | head -n1)"

  if [[ -n "${pool_id}" ]]; then
    log "Reusing existing pool ${pool_id} (${pool_name})"
    cf_api PUT "/accounts/${CF_ACCOUNT_ID}/load_balancers/pools/${pool_id}" "${payload}" >/dev/null
    log "Updated pool ${pool_name}"
  else
    pool_id="$(cf_api POST "/accounts/${CF_ACCOUNT_ID}/load_balancers/pools" "${payload}" | jq -r '.result.id')"
    log "Created pool ${pool_id} (${pool_name})"
  fi
  echo "${pool_id}"
}

PC_ORIGIN_ADDRESS="pc-origin.furlpay.example"
if [[ -n "${PC_TUNNEL_UUID}" ]]; then
  PC_ORIGIN_ADDRESS="${PC_TUNNEL_UUID}.cfargotunnel.com"
else
  log "WARNING: PC_TUNNEL_UUID not set - using placeholder origin ${PC_ORIGIN_ADDRESS}"
fi

PC_POOL_PAYLOAD="$(jq -n \
  --arg name "${PC_POOL_NAME}" \
  --arg monitor "${MONITOR_ID}" \
  --arg address "${PC_ORIGIN_ADDRESS}" \
  --arg host "${LB_HOSTNAME}" \
  '{
    name: $name,
    monitor: $monitor,
    minimum_origins: 1,
    enabled: true,
    origins: [
      { name: "win11-pc-01", address: $address, enabled: true, weight: 1,
        header: { Host: [$host] } }
    ]
  }')"
PC_POOL_ID="$(ensure_pool "${PC_POOL_NAME}" "${PC_POOL_PAYLOAD}")"

ANDROID_POOL_PAYLOAD="$(jq -n \
  --arg name "${ANDROID_POOL_NAME}" \
  --arg monitor "${MONITOR_ID}" \
  --arg address "${ANDROID_DO_ORIGIN}" \
  --arg host "${LB_HOSTNAME}" \
  '{
    name: $name,
    monitor: $monitor,
    minimum_origins: 1,
    enabled: true,
    origins: [
      { name: "android-edge-01", address: $address, enabled: true, weight: 1,
        header: { Host: [$host], "x-furlpay-role": ["secondary"] } }
    ]
  }')"
ANDROID_POOL_ID="$(ensure_pool "${ANDROID_POOL_NAME}" "${ANDROID_POOL_PAYLOAD}")"

FALLBACK_POOL_PAYLOAD="$(jq -n \
  --arg name "${FALLBACK_POOL_NAME}" \
  --arg monitor "${MONITOR_ID}" \
  --arg address "${FALLBACK_ORIGIN}" \
  '{
    name: $name,
    monitor: $monitor,
    minimum_origins: 1,
    enabled: true,
    origins: [
      { name: "cloud-maintenance", address: $address, enabled: true, weight: 1 }
    ]
  }')"
FALLBACK_POOL_ID="$(ensure_pool "${FALLBACK_POOL_NAME}" "${FALLBACK_POOL_PAYLOAD}")"

# ---------------------------------------------------------------------------
# 5. Load balancer ("off" steering = ordered / failover)
# ---------------------------------------------------------------------------
LB_PAYLOAD="$(jq -n \
  --arg name "${LB_HOSTNAME}" \
  --arg desc "${LB_DESC}" \
  --arg pc "${PC_POOL_ID}" \
  --arg android "${ANDROID_POOL_ID}" \
  --arg fallback "${FALLBACK_POOL_ID}" \
  '{
    name: $name,
    description: $desc,
    default_pools: [$pc, $android],
    fallback_pool: $fallback,
    steering_policy: "off",
    session_affinity: "cookie",
    session_affinity_attributes: { samesite: "Lax", secure: "Always", drain_duration: 30 },
    proxied: true,
    enabled: true,
    ttl: 30
  }')"

LB_ID="$(cf_api GET "/zones/${CF_ZONE_ID}/load_balancers" \
  | jq -r --arg n "${LB_HOSTNAME}" '.result[] | select(.name==$n) | .id' | head -n1)"

if [[ -n "${LB_ID}" ]]; then
  log "Updating existing load balancer ${LB_ID} (${LB_HOSTNAME})"
  cf_api PUT "/zones/${CF_ZONE_ID}/load_balancers/${LB_ID}" "${LB_PAYLOAD}" >/dev/null
else
  log "Creating load balancer ${LB_HOSTNAME}"
  LB_ID="$(cf_api POST "/zones/${CF_ZONE_ID}/load_balancers" "${LB_PAYLOAD}" | jq -r '.result.id')"
fi
log "Load balancer ${LB_ID} -> [primary:${PC_POOL_ID}, failover:${ANDROID_POOL_ID}] fallback:${FALLBACK_POOL_ID}"

# ---------------------------------------------------------------------------
# 6. Monitor group template (readiness gate + quorum)
# ---------------------------------------------------------------------------
MONITOR_GROUP_ID="$(cf_api GET "/accounts/${CF_ACCOUNT_ID}/load_balancers/monitor_groups?per_page=100" \
  | jq -r --arg n "${MONITOR_GROUP_NAME}" '.result[] | select(.name==$n) | .id' | head -n1)"

MG_PAYLOAD="$(jq -n \
  --arg name "${MONITOR_GROUP_NAME}" \
  --arg desc "FurlPay edge readiness: /healthz must be healthy" \
  --arg monitor "${MONITOR_ID}" \
  '{
    name: $name,
    description: $desc,
    monitors: [
      { monitor_id: $monitor, must_be_healthy: true }
    ]
  }')"

if [[ -n "${MONITOR_GROUP_ID}" ]]; then
  log "Updating existing monitor group ${MONITOR_GROUP_ID} (${MONITOR_GROUP_NAME})"
  cf_api PUT "/accounts/${CF_ACCOUNT_ID}/load_balancers/monitor_groups/${MONITOR_GROUP_ID}" "${MG_PAYLOAD}" >/dev/null
else
  log "Creating monitor group ${MONITOR_GROUP_NAME}"
  MONITOR_GROUP_ID="$(cf_api POST "/accounts/${CF_ACCOUNT_ID}/load_balancers/monitor_groups" "${MG_PAYLOAD}" | jq -r '.result.id')"
fi

# ---------------------------------------------------------------------------
# Summary
# ---------------------------------------------------------------------------
echo
log "Done. Provisioned resources:"
jq -n \
  --arg monitor "${MONITOR_ID}" \
  --arg pc "${PC_POOL_ID}" \
  --arg android "${ANDROID_POOL_ID}" \
  --arg fallback "${FALLBACK_POOL_ID}" \
  --arg lb "${LB_ID}" \
  --arg mg "${MONITOR_GROUP_ID}" \
  '{ monitor_id: $monitor, pc_pool_id: $pc, android_pool_id: $android, fallback_pool_id: $fallback, load_balancer_id: $lb, monitor_group_id: $mg }'
