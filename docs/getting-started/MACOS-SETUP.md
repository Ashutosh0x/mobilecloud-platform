# macOS setup

Install Git, a current Rust toolchain (`rustup`), and Node.js 22. Homebrew is one way to install Git and Node. It is not required by the repository.

```bash
git clone https://github.com/Ashutosh0x/mobilecloud-platform.git
cd mobilecloud-platform
git --version
rustc --version
cargo --version
node --version
npm --version
```

Web console:

```bash
cd apps/web-dashboard
npm ci
export MOBILECLOUD_BOOTSTRAP_EMAIL="owner@example.com"
export MOBILECLOUD_BOOTSTRAP_PASSWORD="replace-with-12-or-more-chars"
npm run dev
```

Open `http://localhost:3210`, then unset `MOBILECLOUD_BOOTSTRAP_PASSWORD`.

Rust and the CLI use the same commands as Linux: `cargo test` from the repository root. The PowerShell instance scripts are Windows-only. On macOS, run one console with `npm run dev` and set `MOBILECLOUD_DB` if you need a second database file.

Android still needs a JDK and an Android SDK. `./gradlew :app:assembleDebug :app:lintDebug` from `android-app` matches CI's debug job.
