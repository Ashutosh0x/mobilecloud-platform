#!/usr/bin/env bash
# ============================================================================
# setup-relay.sh - one-shot VPS relay bring-up for the FurlPay / MobileCloud
#                  self-hosted edge (VPS + WireGuard + Caddy-on-Windows).
#
# Run ONCE, as root, on the relay VPS:
#     sudo bash setup-relay.sh
#
# It is idempotent and safe to re-run. It:
#   1. installs wireguard-tools (so `wg genkey` is available)
#   2. generates the VPS keypair if one does not already exist
#   3. writes /etc/wireguard/wg0.conf with the Windows peer key baked in
#   4. prints the VPS public key (paste it back to the workstation)
#   5. hands off to bootstrap-vps.sh (NAT + forwarding + boot units)
#
# Nothing is terminated or cached on this box: it only relays L4 :80/:443
# over the tunnel. TLS lives on the workstation (Caddy + Let's Encrypt).
# ============================================================================
set -euo pipefail

# --- the workstation public key produced by install-edge.ps1 ----------------
WIN_PUBKEY="+5rSowjpFyanqr13UhDGFHMzEAJVRvDru85I+kHS/EM="

WG_IF="wg0"
WG_PORT="51820"
WG_SUBNET="10.66.0.0/24"
VPS_IP="10.66.0.1"
WIN_IP="10.66.0.2"
WG_DIR="/etc/wireguard"
WG_CONF="${WG_DIR}/${WG_IF}.conf"

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

log() { printf '\033[36m[relay]\033[0m %s\n' "$*"; }
die() { printf '\033[31m[relay] %s\033[0m\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "run as root (sudo bash $0)"

# --- 1. tools ---------------------------------------------------------------
if ! command -v wg >/dev/null 2>&1; then
  log "installing wireguard-tools"
  if command -v apt-get >/dev/null 2>&1; then
    export DEBIAN_FRONTEND=noninteractive
    apt-get update -y && apt-get install -y wireguard wireguard-tools
  elif command -v dnf >/dev/null 2>&1; then
    dnf install -y wireguard-tools
  elif command -v yum >/dev/null 2>&1; then
    yum install -y epel-release || true
    yum install -y wireguard-tools
  else
    die "unsupported distro: install wireguard-tools manually"
  fi
fi

# --- 2. keypair -------------------------------------------------------------
mkdir -p "$WG_DIR"; chmod 700 "$WG_DIR"
if [ -f "${WG_DIR}/vps.private" ] && [ -s "${WG_DIR}/vps.private" ]; then
  log "reusing existing VPS keypair at ${WG_DIR}/vps.private"
else
  log "generating VPS keypair"
  ( umask 077; wg genkey > "${WG_DIR}/vps.private" )
  wg pubkey < "${WG_DIR}/vps.private" > "${WG_DIR}/vps.public"
fi
VPS_PRIV="$(cat "${WG_DIR}/vps.private")"
VPS_PUB="$(cat "${WG_DIR}/vps.public")"

# --- 3. server config -------------------------------------------------------
log "writing ${WG_CONF}"
cat > "$WG_CONF" <<EOF
[Interface]
Address = ${VPS_IP}/24
ListenPort = ${WG_PORT}
PrivateKey = ${VPS_PRIV}

# --- workstation (Caddy / Let's Encrypt TLS endpoint) ---
[Peer]
PublicKey = ${WIN_PUBKEY}
AllowedIPs = ${WIN_IP}/32
EOF
chmod 600 "$WG_CONF"

# --- 4. print the key the workstation needs --------------------------------
echo
echo "=================================================================="
echo " VPS PUBLIC KEY  ->  paste as -VpsPublicKey on the workstation:"
echo
echo "     ${VPS_PUB}"
echo
echo " VPS endpoint    ->  <vps-public-ip>:${WG_PORT}"
echo "=================================================================="
echo

# --- 5. hand off to the relay bootstrap ------------------------------------
if [ -f "${HERE}/bootstrap-vps.sh" ]; then
  log "running bootstrap-vps.sh"
  bash "${HERE}/bootstrap-vps.sh"
else
  log "bootstrap-vps.sh not found next to this script; run it manually"
fi

log "workstation should now connect; verify with:  wg show"
