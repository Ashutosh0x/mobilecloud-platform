# Windows setup

PowerShell 5.1 is enough. Run these from the repository root after `git clone`.

```powershell
git --version
rustc --version
cargo --version
node --version
npm --version
java -version
```

Node must be 22 or newer. If `java` is missing or `JAVA_HOME` points at a zip path, point it at a real JDK for the current process only:

```powershell
$env:JAVA_HOME = "C:\Program Files\Microsoft\jdk-21.0.9.10-hotspot"
```

Use the JDK path that exists on the machine. Do not commit that path.

Web console:

```powershell
Set-Location apps\web-dashboard
npm ci
$env:MOBILECLOUD_BOOTSTRAP_EMAIL = "owner@example.com"
$env:MOBILECLOUD_BOOTSTRAP_PASSWORD = "replace-with-12-or-more-chars"
npm run dev
```

Open `http://localhost:3210`. Remove `MOBILECLOUD_BOOTSTRAP_PASSWORD` from the session after the account exists. There is no public signup.

Several consoles at once, from the repository root:

```powershell
.\scripts\start-operator.ps1
.\scripts\start-demo.ps1
.\scripts\start-production.ps1
.\scripts\health-mobilecloud.ps1
.\scripts\stop-mobilecloud.ps1
```

Each script owns its own Next output directory (`.next-operator`, `.next-demo`, `.next-production`) and its own database. Do not run `npm run build` in a tree where `npm run dev` is already using `.next`.

Rust tests:

```powershell
cargo test
cargo test -p mobilecloud-cli
cargo test -p por-verifier
```

Android, from `android-app`, with `local.properties` pointing at the SDK:

```powershell
Set-Location android-app
.\gradlew.bat :app:assembleDebug :app:lintDebug
```

`installDebug` needs a device or emulator. The debug compile does not.
