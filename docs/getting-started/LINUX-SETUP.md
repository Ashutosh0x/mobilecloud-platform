# Linux setup

CI uses `ubuntu-latest` with Node 22, stable Rust, the `wasm32-unknown-unknown` target, and Temurin 17 for Android. A Debian or Ubuntu host with those tools matches the workflow. Other distributions are unverified here.

```bash
git clone https://github.com/Ashutosh0x/mobilecloud-platform.git
cd mobilecloud-platform
sudo apt-get update
sudo apt-get install -y build-essential pkg-config libssl-dev
```

`libssl-dev` and a C compiler are the usual native dependencies of the Rust crates that link OpenSSL or git2. If `cargo test` names a missing library, install that library. Do not skip the error.

```bash
node --version
cargo test
cd apps/web-dashboard
npm ci
export MOBILECLOUD_BOOTSTRAP_PASSWORD="replace-with-12-or-more-chars"
npm run dev
```

The console listens on port 3210. The realtime gateway listens on 3211. Both come from `npm run dev` (`server/run.mjs`).

DNS on port 53 needs permission to bind a privileged port. The console Network pages do not bind port 53. The `dns-authority` binary does, and only when you start it.
