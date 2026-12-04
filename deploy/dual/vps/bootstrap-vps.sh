#!/usr/bin/env bash
# ============================================================================
# bootstrap-vps.sh - prepare the relay VPS for the FurlPay / MobileCloud edge.
#
# Run once, as root, on the VPS whose public IP furlpay.com points to:
#     sudo bash bootstrap-vps.sh
#
# It is idempotent. It:
#   1. installs WireGuard + nftables
#   2. enables IPv4 forwarding
#   3. brings up wg0 from /etc/wireguard/wg0.conf (place it first)
#   4. DNATs public :80/:443 over the tunnel to the workstation (10.66.0.2)
#   5. masquerades tunnel traffic so replies route back through wg0
#   6. opens UDP/51820 and enables wg-quick on boot
#
# TLS stays on the workstation (Caddy). This box only relays L4 traffic, so
# nothing is terminated or cached here.
# ============================================================================
set -euo pipefail

WG_IF="wg0"
WG_PORT="51820"
WG_SUBNET="10.66.0.0/24"
WIN_IP="10.66.0.2"
WG_CONF="/etc/wireguard/${WG_IF}.conf"

log() { printf '\033[36m[vps]\033[0m %s\n' "$*"; }
die() { printf '\033[31m[vps] %s\033[0m\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "run as root (sudo bash $0)"

# --- 1. packages ------------------------------------------------------------
if command -v apt-get >/dev/null 2>&1; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -y
  apt-get install -y wireguard wireguard-tools nftables curl
elif command -v dnf >/dev/null 2>&1; then
  dnf install -y wireguard-tools nftables curl
elif command -v yum >/dev/null 2>&1; then
  yum install -y epel-release || true
  yum install -y wireguard-tools nftables curl
else
  die "unsupported distro: install wireguard-tools + nftables manually"
fi

[ -f "$WG_CONF" ] || die "missing $WG_CONF - copy deploy/dual/wireguard/wg0-server.conf first"
grep -q "REPLACE_ME" "$WG_CONF" && die "$WG_CONF still contains REPLACE_ME placeholders"

# --- 2. forwarding ----------------------------------------------------------
log "enabling IPv4 forwarding"
cat >/etc/sysctl.d/99-furlpay-edge.conf <<'EOF'
net.ipv4.ip_forward = 1
net.ipv4.conf.all.src_valid_mark = 1
EOF
sysctl --system >/dev/null

# --- determine the public interface -----------------------------------------
PUB_IF="$(ip -4 route show default | awk '{print $5; exit}')"
[ -n "$PUB_IF" ] || die "could not detect the default network interface"
log "public interface: $PUB_IF"

# --- 3. tunnel --------------------------------------------------------------
log "bringing up $WG_IF"
systemctl enable "wg-quick@${WG_IF}" >/dev/null 2>&1 || true
wg-quick down "$WG_IF" >/dev/null 2>&1 || true
wg-quick up "$WG_IF"

# --- 4/5. NAT: :80/:443 -> workstation, masqueraded -------------------------
log "installing nftables relay rules"
cat >/etc/nftables.conf <<EOF
#!/usr/sbin/nft -f
flush ruleset

table inet furlpay_filter {
  chain input {
    type filter hook input priority 0; policy accept;
    ct state established,related accept
    iif lo accept
    udp dport ${WG_PORT} accept
  }
  chain forward {
    type filter hook forward priority 0; policy accept;
    iifname "${WG_IF}" accept
    oifname "${WG_IF}" accept
  }
}

table ip furlpay_nat {
  chain prerouting {
    type nat hook prerouting priority dstnat; policy accept;
    iifname "${PUB_IF}" tcp dport { 80, 443 } dnat to ${WIN_IP}
  }
  chain postrouting {
    type nat hook postrouting priority srcnat; policy accept;
    ip daddr ${WIN_IP} masquerade
  }
}
EOF
nft -f /etc/nftables.conf
systemctl enable nftables >/dev/null 2>&1 || true
systemctl restart nftables >/dev/null 2>&1 || true

# --- open host firewall if present ------------------------------------------
if command -v ufw >/dev/null 2>&1 && ufw status | grep -q active; then
  log "opening ufw (51820/udp, 80/tcp, 443/tcp)"
  ufw allow "${WG_PORT}/udp" >/dev/null || true
  ufw allow 80/tcp >/dev/null || true
  ufw allow 443/tcp >/dev/null || true
fi

log "done."
log "workstation peer should show a recent handshake:   wg show"
log "verify relay:  curl -I http://${WIN_IP}/  (from the VPS, once Caddy is up)"
