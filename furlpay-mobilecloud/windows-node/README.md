# FurlPay MobileCloud — Windows 11 Primary Compute Node (`windows-node`)

Unattended, pre-login hosting subsystem for the **Windows 11 PC** acting as the
`primary` node (`node_id: pc-win11-primary-01`, `platform: windows-11`) of the
FurlPay MobileCloud mesh.

> **Design stance (2026):** Docker Desktop is a user-session app and **cannot**
> host containers before an interactive logon. Production therefore runs
> **Docker Engine (`docker-ce`) inside a `systemd`-enabled WSL2 distribution**,
> started at boot by Task Scheduler, with a persistent keepalive process. Sleep
> is disabled on **AC power only** (never held off on battery).

---

## 1. Layout

```
windows-node/
├─ agent/                        # pc-sync-agent (Node/TS)
│  ├─ pc-sync-agent.ts
│  ├─ package.json
│  └─ tsconfig.json
├─ cloudflared/
│  └─ config.yml                 # tunnel config (quic, ingress, origin mTLS)
├─ docker/
│  └─ compose.yaml               # furlpay-web, furlpay-edge-api, autoheal
├─ scripts/
│  ├─ configure-power.ps1
│  ├─ setup-wsl-docker.sh
│  ├─ start-wsl-headless.ps1
│  ├─ register-boot-task.ps1
│  ├─ provision-tpm-mtls.ps1
│  ├─ install-cloudflared-service.ps1
│  └─ furlpay-watchdog.ps1
└─ wsl/
   ├─ wsl.conf                   # [boot] systemd=true
   └─ .wslconfig                 # resource bounds + 24h idle timeouts
```

---

## 2. Setup order

Perform steps in this order. PowerShell steps require **Administrator**; the
`.sh` step runs **inside WSL2 Ubuntu**.

### Step 0 — Power policy (AC no-sleep) and BIOS checklist

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\configure-power.ps1
```

Inspects `powercfg /a`, disables AC sleep/hibernate/disk spin-down, keeps a
15-minute monitor timeout, applies conservative DC timeouts, enables wake timers
on AC, prints `powercfg /requests`, and prints the mandatory BIOS/UEFI checklist.
**Manually set in UEFI:** *Restore on AC/Power Loss = Power On*, *Wake-on-LAN =
Enabled*, *Fast Boot = Disabled*.

### Step 1 — WSL2 config

- Deploy `wsl/wsl.conf` to `/etc/wsl.conf` inside the distro.
- Deploy `wsl/.wslconfig` to `%UserProfile%\.wslconfig` on the Windows host.
- Apply: `wsl --shutdown` (then restart the distro).

### Step 2 — Native Docker CE inside WSL2

```bash
# inside WSL2 Ubuntu
sudo bash setup-wsl-docker.sh
```

Installs `docker-ce`, `docker-ce-cli`, `containerd.io`, `docker-buildx-plugin`
and `docker-compose-plugin`, then `systemctl enable --now docker`.

### Step 3 — Deploy the compose stack

```bash
sudo mkdir -p /opt/furlpay/certs
sudo cp docker/compose.yaml /opt/furlpay/compose.yaml
# place internal-ca.crt / server certs under /opt/furlpay/certs as needed
cd /opt/furlpay && sudo docker compose up -d --remove-orphans
```

### Step 4 — Build/run the sync agent

The `furlpay-edge-api` image runs `pc-sync-agent`. To run it standalone for
development/testing:

```powershell
cd agent
npm install
npm run build
$env:OPS_TOKEN="<strong-random-token>"
$env:TLS_CERT_PATH="C:\...\client.crt"   # see §4 for TLS/TPM material
$env:TLS_KEY_PATH="C:\...\client.key"
npm start
```

### Step 5 — TPM-backed mTLS certificate

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\provision-tpm-mtls.ps1
# record the printed thumbprint
```

### Step 6 — cloudflared tunnel + service

```powershell
# one-time tunnel creation (interactive, own profile)
C:\Cloudflared\bin\cloudflared.exe login
C:\Cloudflared\bin\cloudflared.exe tunnel create furlpay-pc-primary
# replace <PC_TUNNEL_UUID> in cloudflared\config.yml, then:
powershell -ExecutionPolicy Bypass -File .\scripts\install-cloudflared-service.ps1 `
    -ConfigYmlSource .\cloudflared\config.yml
```

Creates `C:\Cloudflared\bin` and the LocalSystem profile `.cloudflared` dir,
copies credentials/config, installs the service, and configures SCM recovery:
`restart/5000/restart/15000/restart/30000`, `reset= 86400`, `failureflag 1`,
`start= delayed-auto`, verified with `sc.exe qfailure cloudflared`.

### Step 7 — Register the boot task

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\register-boot-task.ps1 `
    -StartScript "C:\FurlPay\scripts\start-wsl-headless.ps1"
```

Registers `FurlPay-WSL2-Headless-Boot` (`At startup`, `-LogonType S4U`,
`-RunLevel Highest`, restart every 1 min ×999, allowed on batteries). The task
runs `start-wsl-headless.ps1`, which boots the compose stack and holds a
`wsl.exe … sleep infinity` handle so the VM never auto-terminates.

### Step 8 — Install the watchdog as a service

Run `furlpay-watchdog.ps1` under NSSM/WinSW (with `sc.exe failure` recovery
matching the cloudflared pattern). It ensures the cloudflared service is up,
probes the readiness gate, self-heals the WSL2 stack, and heartbeats the control
plane every 10s over mTLS.

---

## 3. The readiness gate (why the PC refuses to serve on boot)

After a crash/power loss the PC may boot at `local_seq = 104` while the cloud DO
has advanced to `head_seq = 142`. If the edge API answered `200` immediately,
Cloudflare would route users to **stale** state (split brain). The agent's
`/healthz` therefore holds traffic off until caught up:

| Condition | HTTP | Body |
| :--- | :---: | :--- |
| `local_seq >= head_seq` **and** not draining | `200` | `{"status":"healthy","local_seq":N,"head_seq":N}` |
| replaying missed deltas (`local_seq < head_seq`) | `503` | `{"status":"catching_up","local_seq":N,"head_seq":M}` |
| drain/maintenance enabled | `503` | `{"status":"draining","local_seq":N,"head_seq":N}` |

`POST /ops/drain` (Bearer `OPS_TOKEN`) with `{"drain":true|false}` returns
`{"draining":bool}`. Use it before a reboot/patch so Cloudflare shifts traffic to
the Android secondary node with zero dropped connections.

---

## 4. TLS / TPM material for the agent

The production private key is **NonExportable** in the TPM (Microsoft Platform
Crypto Provider); it never leaves the TPM. Node's OpenSSL-based TLS stack cannot
bind a Windows CNG/TPM key handle directly, so provide one of the following to the
agent (see `loadTlsMaterial()` in `pc-sync-agent.ts`):

| Env | Meaning |
| :--- | :--- |
| `TLS_PFX_PATH` (+ `TLS_PFX_PASSPHRASE`) | PKCS#12 bundle |
| `TLS_CERT_PATH` + `TLS_KEY_PATH` (+ `TLS_CA_PATH`) | PEM cert / key / CA |
| `TLS_CERT_THUMBPRINT` (+ `TLS_MATERIAL_DIR`) | resolves `<thumbprint>.pfx` or `<thumbprint>.crt` + `.key` (+ `.ca`) |

The watchdog separately loads the TPM cert by thumbprint from
`Cert:\LocalMachine\My` — .NET's SslStream can use the CNG/TPM handle directly,
so its mTLS heartbeat needs no exported key.

---

## 5. Failure-mode verification checklist

**A. Simulated power loss → gate stays 503 until caught up**
1. While healthy, confirm `curl http://127.0.0.1:8443/healthz` → `200 {"status":"healthy",...}`.
2. With the PC powered off, create activity so the DO advances (`seq` increases).
3. Power the PC back on. As soon as `/healthz` is reachable it MUST return
   `503 {"status":"catching_up","local_seq":N,"head_seq":M}` with `N < M`.
4. Wait for catch-up: `/healthz` flips to `200` **only after** `local_seq >= head_seq`.

**B. Drain semantics**
1. `curl -XPOST -H "Authorization: Bearer $OPS_TOKEN" -d '{"drain":true}' http://127.0.0.1:8443/ops/drain` → `{"draining":true}`.
2. `/healthz` now returns `503 {"status":"draining",...}` even when caught up.
3. Set `{"drain":false}` → `/healthz` returns `200` again (if caught up).

**C. cloudflared crash recovery**
1. `Stop-Service cloudflared` (or `sc.exe stop cloudflared`).
2. SCM restarts it after 5s (then 15s, then 30s). Confirm with
   `sc.exe qfailure cloudflared` and `Get-Service cloudflared`.

**D. WSL2 / container self-heal**
1. `wsl -d Ubuntu-24.04 -u root -- docker stop furlpay-edge-api`.
2. The `autoheal` sidecar (or the watchdog's `docker compose up -d`) restarts it;
   `/healthz` returns to `200` once the agent re-syncs.

**E. Pre-login boot**
1. Reboot and **do not log in**.
2. Confirm the `FurlPay-WSL2-Headless-Boot` task ran:
   `Get-ScheduledTaskInfo -TaskName 'FurlPay-WSL2-Headless-Boot'`.
3. Confirm containers are up from a remote shell once the distro is reachable and
   `/healthz` eventually returns `200`.
