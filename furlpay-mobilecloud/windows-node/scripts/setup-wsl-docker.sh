#!/usr/bin/env bash
#
# setup-wsl-docker.sh
# ---------------------------------------------------------------------------
# Installs native Docker Engine (docker-ce) + the Compose plugin INSIDE a
# systemd-enabled WSL2 Ubuntu distribution, then enables and starts the daemon.
#
# This is the production path for unattended, pre-login container hosting on
# Windows 11: Docker Desktop is a user-session app and cannot host containers
# before an interactive logon, but docker-ce under systemd=true runs headless.
#
# Run once inside WSL2 (as a user with sudo):
#     sudo bash setup-wsl-docker.sh
#
# Prerequisites:
#   * /etc/wsl.conf contains  [boot] systemd=true   (see wsl/wsl.conf)
#   * `wsl --shutdown` has been run from Windows and the distro restarted so
#     systemd is PID 1 (verify: `ps -p 1 -o comm=` prints "systemd").
# ---------------------------------------------------------------------------
set -euo pipefail

log() { printf '\033[36m==> %s\033[0m\n' "$*"; }
die() { printf '\033[31mERROR: %s\033[0m\n' "$*" >&2; exit 1; }

[[ "$(id -u)" -eq 0 ]] || die "must run as root (use: sudo bash setup-wsl-docker.sh)"

# --- 0. Verify systemd is actually running ---------------------------------
if [[ "$(ps -p 1 -o comm= 2>/dev/null | tr -d ' ')" != "systemd" ]]; then
    die "systemd is not PID 1. Set [boot] systemd=true in /etc/wsl.conf, run 'wsl --shutdown' from Windows, then retry."
fi

# --- 1. Base prerequisites --------------------------------------------------
log "Installing base prerequisites"
apt-get update
DEBIAN_FRONTEND=noninteractive apt-get install -y ca-certificates curl gnupg

# --- 2. Add Docker's official APT repository --------------------------------
log "Adding Docker APT keyring and repository"
install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg \
    | gpg --dearmor -o /etc/apt/keyrings/docker.gpg
chmod a+r /etc/apt/keyrings/docker.gpg

# shellcheck disable=SC1091
ARCH="$(dpkg --print-architecture)"
# shellcheck disable=SC1091
CODENAME="$(. /etc/os-release && echo "${VERSION_CODENAME}")"
echo "deb [arch=${ARCH} signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu ${CODENAME} stable" \
    > /etc/apt/sources.list.d/docker.list

# --- 3. Install Docker Engine + Compose plugin ------------------------------
log "Installing docker-ce, docker-ce-cli, containerd.io and docker-compose-plugin"
apt-get update
DEBIAN_FRONTEND=noninteractive apt-get install -y \
    docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin

# --- 4. Enable + start the daemon via systemd -------------------------------
log "Enabling and starting the Docker service"
systemctl enable --now docker

# --- 5. Verify --------------------------------------------------------------
log "Verifying installation"
systemctl is-active --quiet docker || die "docker.service failed to start"
docker version --format 'docker-client={{.Client.Version}} server={{.Server.Version}}'
docker compose version

log "Docker Engine is installed and running headlessly under systemd."
log "Next: copy docker/compose.yaml to /opt/furlpay/compose.yaml and start the stack."
