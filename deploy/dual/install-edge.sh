#!/usr/bin/env bash
# ============================================================================
# install-edge.sh - Linux / POSIX twin of scripts/install-edge.ps1.
#
# Same architecture, same Caddyfile, same tunnel addresses:
#   furlpay.com (public)  ->  relay VPS  ->  WireGuard  ->  THIS host  ->  Caddy
#
# The relay VPS only forwards L4 :80/:443 over the tunnel. TLS is terminated
# here with Let's Encrypt (HTTP-01), and nothing is cached at the edge.
#
#   # 1) generate this host's key and learn its public key
#   sudo bash deploy/dual/install-edge.sh
#
#   # 2) finish once the VPS side is known
#   sudo bash deploy/dual/install-edge.sh \
#       --vps-endpoint 203.0.113.10:51820 --vps-pubkey <VPS_PUBKEY> \
#       --acme-email you@furlpay.com
#
# Works on any systemd Linux (Debian/Ubuntu/Fedora/RHEL/Arch). Android/Termux
# needs userspace WireGuard (wireguard-go) + root for the TUN device - see the
# NOTE at the bottom.
# ============================================================================
set -euo pipefail

VPS_ENDPOINT=""
VPS_PUBKEY=""
ACME_EMAIL=""
TUNNEL_ADDR="10.66.0.2/24"
WG_IF="furlpay"
RELAY_SUBNET="10.66.0.0/24"

while [ $# -gt 0 ]; do
  case "$1" in
    --vps-endpoint) VPS_ENDPOINT="${2:-}"; shift 2 ;;
    --vps-pubkey)   VPS_PUBKEY="${2:-}";   shift 2 ;;
    --acme-email)   ACME_EMAIL="${2:-}";   shift 2 ;;
    --tunnel-addr)  TUNNEL_ADDR="${2:-}";  shift 2 ;;
    -h|--help) sed -n '2,26p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${HERE}/../.." && pwd)"
RUNTIME_DIR="${REPO_ROOT}/scripts/.runtime/wireguard"
CADDYFILE_SRC="${REPO_ROOT}/deploy/dual/caddy/Caddyfile"
WG_CONF="/etc/wireguard/${WG_IF}.conf"

log()  { printf '\033[36m[edge]\033[0m %s\n' "$*"; }
warn() { printf '\033[33m[edge]\033[0m %s\n' "$*"; }
die()  { printf '\033[31m[edge]\033[0m %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "run as root (sudo bash $0 ...)"

# --- 1. WireGuard tools -----------------------------------------------------
if ! command -v wg >/dev/null 2>&1; then
  log "installing wireguard-tools"
  if   command -v apt-get >/dev/null 2>&1; then export DEBIAN_FRONTEND=noninteractive; apt-get update -y && apt-get install -y wireguard wireguard-tools
  elif command -v dnf     >/dev/null 2>&1; then dnf install -y wireguard-tools
  elif command -v yum     >/dev/null 2>&1; then yum install -y wireguard-tools
  elif command -v pacman  >/dev/null 2>&1; then pacman -Sy --noconfirm wireguard-tools
  else die "unsupported distro: install wireguard-tools manually"; fi
fi

# --- 2. keypair -------------------------------------------------------------
mkdir -p "$RUNTIME_DIR"; chmod 700 "$RUNTIME_DIR"
PRIV_PATH="${RUNTIME_DIR}/win.private"
PUB_PATH="${RUNTIME_DIR}/win.public"
if [ ! -s "$PRIV_PATH" ]; then
  log "generating this host's WireGuard keypair"
  ( umask 077; wg genkey > "$PRIV_PATH" )
  wg pubkey < "$PRIV_PATH" > "$PUB_PATH"
fi
chmod 600 "$PRIV_PATH"
WIN_PUB="$(cat "$PUB_PATH")"
log "host public key: ${WIN_PUB}"

if [ -z "$VPS_ENDPOINT" ] || [ -z "$VPS_PUBKEY" ]; then
  echo
  echo "NEXT: put this key in /etc/wireguard/wg0.conf on the VPS as the [Peer] PublicKey,"
  echo "      then re-run with --vps-endpoint and --vps-pubkey:"
  echo
  echo "          ${WIN_PUB}"
  echo
  exit 0
fi

# --- 3. tunnel config -------------------------------------------------------
mkdir -p /etc/wireguard
log "writing ${WG_CONF}"
umask 077
cat > "$WG_CONF" <<EOF
[Interface]
PrivateKey = $(cat "$PRIV_PATH")
Address    = ${TUNNEL_ADDR}
DNS        = 1.1.1.1

[Peer]
PublicKey           = ${VPS_PUBKEY}
Endpoint            = ${VPS_ENDPOINT}
AllowedIPs          = ${RELAY_SUBNET}
PersistentKeepalive = 25
EOF
chmod 600 "$WG_CONF"

# --- 4. bring up the tunnel, persist across reboots -------------------------
log "bringing up ${WG_IF}"
wg-quick down "$WG_IF" >/dev/null 2>&1 || true
wg-quick up "$WG_IF"
systemctl enable "wg-quick@${WG_IF}" >/dev/null 2>&1 || warn "could not enable wg-quick@${WG_IF} at boot"
wg show

# --- 5. host firewall: allow :80/:443 from the relay subnet only ------------
if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q active; then
  log "opening ufw for 80/443 from ${RELAY_SUBNET}"
  ufw allow from "${RELAY_SUBNET}" to any port 80 proto tcp  >/dev/null || true
  ufw allow from "${RELAY_SUBNET}" to any port 443 proto tcp >/dev/null || true
elif command -v firewall-cmd >/dev/null 2>&1 && firewall-cmd --state >/dev/null 2>&1; then
  log "opening firewalld for 80/443 from ${RELAY_SUBNET}"
  firewall-cmd --permanent --add-rich-rule="rule family=ipv4 source address=${RELAY_SUBNET} port port=443 protocol=tcp accept" >/dev/null
  firewall-cmd --permanent --add-rich-rule="rule family=ipv4 source address=${RELAY_SUBNET} port port=80  protocol=tcp accept" >/dev/null
  firewall-cmd --reload >/dev/null
else
  warn "no active ufw/firewalld detected - ensure :80/:443 accept ${RELAY_SUBNET} in your firewall"
fi

# --- 6. Caddy: binary + Caddyfile + systemd ---------------------------------
CADDY_BIN="$(command -v caddy || true)"
if [ -z "$CADDY_BIN" ] && [ -x "${REPO_ROOT}/.tmp/bin/caddy" ]; then
  CADDY_BIN="${REPO_ROOT}/.tmp/bin/caddy"
fi
if [ -z "$CADDY_BIN" ] && [ -x "${REPO_ROOT}/.tmp/bin/caddy.exe" ]; then
  CADDY_BIN="${REPO_ROOT}/.tmp/bin/caddy.exe"   # WSL running the staged Windows build
fi
if [ -z "$CADDY_BIN" ]; then
  warn "caddy not found; attempting to install"
  if   command -v apt-get >/dev/null 2>&1; then export DEBIAN_FRONTEND=noninteractive; apt-get install -y caddy || true
  elif command -v dnf     >/dev/null 2>&1; then dnf install -y caddy || true
  fi
  CADDY_BIN="$(command -v caddy || true)"
fi
[ -n "$CADDY_BIN" ] || die "caddy is not installed; install it then re-run"

CFG_DIR="/etc/caddy"
mkdir -p "$CFG_DIR"
log "installing ${CFG_DIR}/Caddyfile"
cp "$CADDYFILE_SRC" "${CFG_DIR}/Caddyfile"
if [ -n "$ACME_EMAIL" ]; then
  sed -i "s/ACME_EMAIL_REPLACE_ME/${ACME_EMAIL}/g" "${CFG_DIR}/Caddyfile"
fi
grep -q "ACME_EMAIL_REPLACE_ME" "${CFG_DIR}/Caddyfile" && warn "ACME email still a placeholder - edit ${CFG_DIR}/Caddyfile before relying on it"

"$CADDY_BIN" validate --config "${CFG_DIR}/Caddyfile" || die "Caddyfile is invalid"

if systemctl list-unit-files 2>/dev/null | grep -q '^caddy\.service'; then
  log "starting the packaged caddy.service"
  systemctl enable caddy >/dev/null 2>&1 || true
  systemctl restart caddy
else
  log "installing a systemd unit for ${CADDY_BIN}"
  cat > /etc/systemd/system/caddy.service <<EOF
[Unit]
Description=Caddy (FurlPay / MobileCloud edge)
After=network-online.target wg-quick@${WG_IF}.service
Wants=network-online.target

[Service]
Type=notify
ExecStart="${CADDY_BIN}" run --config "${CFG_DIR}/Caddyfile"
ExecReload="${CADDY_BIN}" reload --config "${CFG_DIR}/Caddyfile"
Restart=on-failure
RestartSec=5
LimitNOFILE=1048576

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable caddy >/dev/null 2>&1 || true
  systemctl restart caddy
fi

sleep 2
log "done. verify:  systemctl status caddy wg-quick@${WG_IF};  curl -I https://furlpay.com/"
# NOTE (Android / Termux): there is no systemd and TUN needs root. Install
# wireguard-tools + wireguard-go, run `wg-quick up` under `sudo`, and start
# Caddy with `caddy run --config ./Caddyfile` in a persistent session.
