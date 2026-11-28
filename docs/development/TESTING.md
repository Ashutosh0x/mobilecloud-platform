# Testing

From the repository root unless a path is given.

```bash
cargo test
cargo test -p mobilecloud-cli
cargo test -p por-verifier
cargo test -p core-engine
```

Web console, from `apps/web-dashboard`:

```bash
npm test
npx tsc --noEmit
```

`npm test` is `node --experimental-strip-types --test lib/server/*.test.ts`.

Feature status and the integrity inventory:

```bash
node scripts/render-feature-status.mjs --check
node scripts/integrity-manifest.mjs
node scripts/check-docs.mjs
```

Android, from `android-app`:

```bash
./gradlew :app:assembleDebug :app:lintDebug
```

Windows uses `.\gradlew.bat` and the same task names.

A green `cargo test` does not mean the Android screens were opened. A green `npm test` does not mean every route was clicked in a browser. Say which command you ran.
