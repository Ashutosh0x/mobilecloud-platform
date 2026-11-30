# Self-hosted edge — relay VPS, WireGuard and Caddy

`furlpay.com` is served by a small **relay VPS**. The relay forwards L4
`:80`/`:443` over a WireGuard tunnel to the operator's own machine, where
**Caddy terminates TLS** with a Let's Encrypt (HTTP-01) certificate. Nothing is
terminated, cached or inspected at the relay.

## Why a relay

The origin host sits behind carrier-grade NAT and a second private hop, so it
cannot accept an inbound `:80`/`:443` connection — the public address belongs to
the carrier, not the router, and no port-forward can change that. The VPS has
its own public IPv4, so it is the smallest piece that can be public.

```
client
  │  furlpay.com  (A → relay VPS public IP)
  ▼
relay VPS            DNAT :80/:443 → 10.66.0.2 over wg0
  │
  ▼  WireGuard tunnel 10.66.0.0/24
this host (10.66.0.2)
  │  Caddy terminates TLS (Let's Encrypt HTTP-01)
  ▼
127.0.0.1:3000   FurlPay web app
127.0.0.1:3230   MobileCloud console
127.0.0.1:3231   realtime gateway (/api/realtime)
```

## Layout

| File | Role |
| :--- | :--- |
| `deploy/dual/vps/setup-relay.sh` | One-shot, idempotent relay bring-up: installs WireGuard, generates the VPS keypair, writes `wg0.conf` with the workstation key baked in, and prints the VPS public key. |
| `deploy/dual/vps/bootstrap-vps.sh` | Enables IPv4 forwarding, brings up `wg0`, DNATs public `:80`/`:443` to `10.66.0.2`, and masquerades the tunnel with `nftables`. |
| `deploy/dual/install-edge.sh` | Linux/POSIX twin of the Windows installer: keypair, `wg-quick`, a host firewall scoped to the tunnel subnet, the Caddyfile and a `caddy.service` unit. |
| `scripts/install-edge.ps1` | Windows installer: WireGuard tunnel service, a firewall rule for `:80`/`:443` from the tunnel subnet, and Caddy as a scheduled task. |
| `deploy/dual/caddy/Caddyfile` | The TLS terminator. `auth.furlpay.com` routes `/api/realtime` to `:3231` and everything else to `:3230`. |
| `deploy/dual/wireguard/*.conf.example` | The two tunnel configs. |

## Tunnel

| Setting | Value |
| :--- | :--- |
| Relay VPS address | `10.66.0.1` |
| This host address | `10.66.0.2/24` |
| Tunnel subnet | `10.66.0.0/24` |
| WireGuard UDP port | `51820` |
| Key exchange | Curve25519 (`wg genkey` / `wg pubkey`) |

## DNS

The apex and `www` stay on the current web host so that nothing which is not yet
hosted here breaks; only the five subdomains below point at the relay.

| Name | Type | Value |
| :--- | :--- | :--- |
| `furlpay.com` | (unchanged) | current web host |
| `www.furlpay.com` | (unchanged) | current web host |
| `app.furlpay.com` | A | relay VPS public IP |
| `auth.furlpay.com` | A | relay VPS public IP |
| `console.furlpay.com` | A | relay VPS public IP |
| `cloud.furlpay.com` | A | relay VPS public IP |
| `staging.furlpay.com` | A | relay VPS public IP |

Let's Encrypt issues the certificates over HTTP-01, so the relay must answer
`:80` for every name in the Caddyfile. A CAA record is only needed if the
provider already sets one; it must permit `letsencrypt.org`.

## Bring-up order

1. Provision a small Ubuntu (or any systemd Linux) VPS with a public IPv4, and
   point it at the relay.
2. On the VPS: `sudo bash deploy/dual/vps/setup-relay.sh`. It prints the VPS
   public key and runs the NAT bootstrap.
3. On this host: run the installer with the VPS endpoint, the VPS public key and
   an ACME email — `install-edge.sh` on Linux, `scripts/install-edge.ps1` on
   Windows.
4. Add the five `A` records above at the DNS provider and let them propagate.
5. Verify: `curl -I https://auth.furlpay.com/` should return a Let's Encrypt
   certificate and `200`.

## Status

The scripts are written and validated (`bash -n`, `caddy validate`), but **no
relay VPS has been provisioned**, no certificate has been issued, and no public
name points at the tunnel. This page describes a prepared deployment, not a live
one.
