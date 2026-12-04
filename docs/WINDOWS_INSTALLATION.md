# Windows Installation Guide

**Product:** MobileCloud Windows Node (`MobileCloud-Setup-x64.exe`)
**Platform:** Windows 10 / 11 / Server 2019+, x64 only.

---

## 1. What you get

| Artifact | Purpose |
|----------|---------|
| `MobileCloud-Setup-x64.exe` | The installer. Creates an uninstaller, registers the Windows service, configures startup and recovery. |
| `MobileCloud-Portable-x64.zip` | The same binaries without registering anything. For diagnostics and for machines where a service is not permitted. |
| `SHA256SUMS.txt` | Checksums for every artifact. Verify before installing. |
| `release-metadata.json` | Version, build timestamp, service configuration, signing status. |

---

## 2. Verify before you install

```powershell
cd C:\path\to\release\mobilecloud
Get-Content SHA256SUMS.txt
Get-FileHash -Algorithm SHA256 .\MobileCloud-Setup-x64.exe
```

The two hashes must match. If they do not, do not install the file — obtain a
fresh copy.

### Code signing status

**The installer shipped in this release is NOT Authenticode-signed.** No
legitimate code-signing certificate was available on the build host, and
fabricating a self-signed "trusted" certificate would be worse than shipping
an honestly unsigned binary: it would train operators to click through
warnings for every future release too.

Before distributing this installer outside your own organisation, sign it:

```powershell
# Requires a real certificate in the CurrentUser\My store.
signtool sign /fd SHA256 /tr http://timestamp.digicert.com /td SHA256 `
    /f "C:\certs\your-code-signing.pfx" /p $env:CERT_PASSWORD `
    "MobileCloud-Setup-x64.exe"

# Confirm it.
signtool verify /pa /v "MobileCloud-Setup-x64.exe"
```

If no certificate is available, publish the SHA-256 checksum out of band
(signed email, release notes) so users have a way to verify the download.

---

## 3. Prerequisites

The installer checks these itself and refuses to continue on the first two.

| Prerequisite | Required | Notes |
|--------------|----------|-------|
| 64-bit Windows | **Yes** | The installer aborts on 32-bit Windows. |
| Windows 10 or newer | **Yes** | The installer aborts on older releases. |
| Administrator rights | **Yes** | The installer requests elevation. |
| WSL2 + Docker CE | Only for the container stack | See §6. Without it the node runs but the Docker-backed components report `FAILED`. |
| TPM 2.0 | Recommended | For the node's mTLS identity. A software key can be used instead. |

---

## 4. Install

1. Double-click `MobileCloud-Setup-x64.exe`.
2. Accept the licence.
3. On the component page choose:
   * **MobileCloud Supervisor (required)** — always selected.
   * **Node runtime binaries** — the Rust core engine and the WebSocket
     tunnel client. Select this if the installer shipped them.
   * **Start menu shortcuts** and **Desktop shortcut** — optional.
4. Choose the install directory. The default is `C:\Program Files\MobileCloud`.
   An existing installation is detected and upgraded in place.
5. Install.

### What the installer does

```
[1] Checks x64 and Windows version.
[2] Creates %ProgramData%\MobileCloud\{logs,data}.
[3] Locks the data directory to SYSTEM + Administrators via icacls.
    The node's TLS material and device identity live here.
[4] Copies binaries to %ProgramFiles%\MobileCloud\bin.
[5] Writes the configuration on a FIRST install only.
    On an upgrade the existing file is preserved and copied to
    mobilecloud-supervisor.toml.previous - production configuration is
    never overwritten.
[6] Stops any running MobileCloudSupervisor service.
[7] Registers the service:
        sc create MobileCloudSupervisor
           binPath= "...\mobilecloud-supervisor.exe" --service
           start= delayed-auto
           DisplayName= "MobileCloud Supervisor"
           depend= "Tcpip/Dnscache"
[8] Sets the description and the recovery actions:
        sc failure MobileCloudSupervisor reset= 86400
           actions= restart/5000/restart/15000/restart/30000/restart/60000
        sc failureflag MobileCloudSupervisor 1
[9] Starts the service.
[10] Appends a line to %ProgramData%\MobileCloud\logs\install.log.
```

### Silent installation

```powershell
Start-Process .\MobileCloud-Setup-x64.exe -Wait -ArgumentList `
    "/S", "/D=C:\Program Files\MobileCloud"
```

`/S` suppresses the UI; `/D` must be last and unquoted.

### Verifying the installation

```powershell
Get-Service MobileCloudSupervisor
sc qfailure MobileCloudSupervisor
& "C:\Program Files\MobileCloud\bin\mobilecloudctl.exe" status
& "C:\Program Files\MobileCloud\bin\mobilecloudctl.exe" diagnose
```

`diagnose` prints the configuration validity, the SCM state, every managed
component with its dependency list and health probe, live connectivity probe
results, the current status file and the tail of the supervisor log.

---

## 5. Day-to-day commands

```powershell
$ctl = "C:\Program Files\MobileCloud\bin\mobilecloudctl.exe"

& $ctl status              # SCM state + live component states
& $ctl diagnose            # full diagnostic report
& $ctl diagnose --json     # the same, machine readable

& $ctl start               # start the service and clear an admin stop
& $ctl stop                # stop the service
& $ctl stop --admin        # stop AND stay stopped (sticky admin stop)
& $ctl restart             # stop then start

& $ctl install             # re-register the service (after moving binaries)
& $ctl uninstall           # remove the service registration
& $ctl version
```

### The administrative stop

`stop --admin` writes `%ProgramData%\MobileCloud\admin-stop.marker`. While the
marker exists the node does not start its components, even if the service is
restarted or the machine reboots. `start` clears it. This is how you take the
node out of rotation for maintenance without the supervisor undoing your
decision.

### Raw SCM commands

```powershell
sc stop MobileCloudSupervisor
sc start MobileCloudSupervisor
sc qfailure MobileCloudSupervisor     # show the recovery actions
sc qc MobileCloudSupervisor           # show the configuration
```

---

## 6. Docker stack (optional, but usually wanted)

Docker Desktop cannot host containers before an interactive logon, so the
compose stack runs inside a `systemd`-enabled WSL2 distribution.

```powershell
# 1. Enable systemd in the distro.
#    Write the shipped wsl/wsl.conf to C:\etc\wsl.conf inside the distro,
#    then: wsl --shutdown
wsl -d Ubuntu-24.04 -u root -- bash -c "cat /etc/wsl.conf"

# 2. Install Docker CE inside the distro (script shipped with the node).
wsl -d Ubuntu-24.04 -u root -- bash -lc "sudo bash setup-wsl-docker.sh"

# 3. Deploy the compose stack.
wsl -d Ubuntu-24.04 -u root -- bash -lc "sudo mkdir -p /opt/furlpay/certs"
wsl -d Ubuntu-24.04 -u root -- bash -lc "sudo cp compose.yaml /opt/furlpay/compose.yaml"
wsl -d Ubuntu-24.04 -u root -- bash -lc "cd /opt/furlpay && sudo docker compose up -d --remove-orphans"

# 4. Confirm.
wsl -d Ubuntu-24.04 -u root -- bash -lc "docker compose -f /opt/furlpay/compose.yaml ps"
```

The supervisor's `docker-stack` component runs exactly the `docker compose up
-d` command, so once the stack is deployed the supervisor owns its lifecycle.

### Power configuration

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\configure-power.ps1
```

Disables AC sleep, hibernation and disk spin-down; keeps a 15-minute monitor
timeout; enables wake timers on AC. BIOS/UEFI: *Restore on AC/Power Loss =
Power On*, *Wake-on-LAN = Enabled*, *Fast Boot = Disabled*.

---

## 7. Upgrading

Re-running the installer over an existing installation is an in-place upgrade:

* the service is stopped, the binaries are replaced, and the service is
  re-registered and started;
* **your configuration is preserved** — the installer copies the existing file
  to `mobilecloud-supervisor.toml.previous` and does not touch the live file;
* `%ProgramData%\MobileCloud` is never modified, so the node keeps its
  identity, its TLS material and its history.

If you want the new configuration defaults:

```powershell
Copy-Item "C:\Program Files\MobileCloud\config\mobilecloud-supervisor.toml.previous" `
          "C:\Program Files\MobileCloud\config\mobilecloud-supervisor.toml" -Force
```

---

## 8. Uninstalling

```powershell
& "C:\Program Files\MobileCloud\bin\mobilecloudctl.exe" uninstall
& "C:\Program Files\MobileCloud\Uninstall.exe"
```

The uninstaller removes the service registration, the binaries, the shortcuts
and the registry keys. **It deliberately keeps `%ProgramData%\MobileCloud`**,
because that directory holds the node identity and the TLS material. The
uninstaller tells you so at the end; delete the directory by hand if you want
a completely clean slate.

---

## 9. Troubleshooting

| Symptom | Likely cause | Action |
|---------|--------------|--------|
| Service will not start | Bad configuration | `mobilecloudctl diagnose` — the `config error` line names the problem. The supervisor exits with a non-zero code and the SCM logs it. |
| Service starts, components `FAILED` | The restart budget is spent | Check the log for `component_restart_budget_exhausted`. Fix the underlying cause, then `mobilecloudctl restart`. |
| `docker-stack` fails | WSL2 or Docker CE not ready | `wsl -l -v`, then `docker compose ps` inside the distro. The supervisor retries with a 120 s ceiling. |
| State stuck at `DEGRADED` | Cloud probe failing or a non-critical component unhealthy | `diagnose` shows which component and why. |
| State `RECONNECTING` | No internet, or the probe targets are blocked | `diagnose` lists each probe target and its result. Edit `net.probe_targets` if your network blocks 1.1.1.1. |
| Nothing starts after a reboot | An administrative stop marker is present | `Test-Path C:\ProgramData\MobileCloud\admin-stop.marker` — run `mobilecloudctl start` to clear it. |
| Second supervisor refuses to start | Single-instance mutex is held | Expected: one supervisor per machine. Check `Get-Service MobileCloudSupervisor`. |

### Log locations

| File | Contents |
|------|----------|
| `C:\ProgramData\MobileCloud\logs\supervisor.log` | Structured JSON events (rotated, 7 generations) |
| `C:\ProgramData\MobileCloud\logs\install.log` | Installation history |
| `C:\ProgramData\MobileCloud\status.json` | Live state, rewritten atomically each tick |
| `C:\Windows\System32\config\systemprofile\AppData\Local\Temp\` | Output of child processes that write to stdout |

---

## 10. Firewall

The installer does **not** add firewall rules. The node only makes outbound
connections (mTLS WebSocket to the cloud, HTTPS to the control plane), which
Windows permits by default.

An inbound rule is needed only if you enable the `cloudflared` component on an
intentional origin. In that case:

```powershell
New-NetFirewallRule -DisplayName "MobileCloud cloudflared" `
  -Direction Inbound -Program "C:\Cloudflared\bin\cloudflared.exe" `
  -Action Allow -Profile Any
```

Nothing in the installer opens a listening port on the node by default.
