# Troubleshooting

Do not turn a security check off to make a symptom disappear. The fixes below keep the check.

| Symptom | Cause | What to do |
| :--- | :--- | :--- |
| `npm run dev` fails on `node:sqlite` | Node is older than 22 | Install Node 22 and run `node --version` |
| Console is unstyled after a build | `next build` replaced the directory `next dev` is serving | Use `scripts/start-operator.ps1` or set a distinct `MOBILECLOUD_NEXT_DIST_DIR`. Stop the dev server before a production build. |
| Sign-in says the origin is not trusted | `MOBILECLOUD_PUBLIC_ORIGIN` or `MOBILECLOUD_TRUSTED_ORIGINS` does not list this browser origin | Add the exact origin, including scheme and port. A forged `Host` header will not do it. Restart the process. |
| Passkey fails with a relying-party error | `MOBILECLOUD_WEBAUTHN_RP_ID` is not a bare hostname of this console | Set a hostname such as `localhost` or the parent domain. Restart. |
| Deploy returns 403 | `MOBILECLOUD_BUILDER_URL` and `MOBILECLOUD_BUILDER_TOKEN` are not both set | That is the default. Set both only when an engine is actually listening. The engine checks the project, clone URL, and ref again. |
| Preview or deployment returns 401 | The listener requires a project token or `MOBILECLOUD_OPERATOR_TOKEN` | Send `Authorization: Bearer`. Anonymous access exists only when `MOBILECLOUD_DEPLOYMENT_PUBLIC=1`. |
| Android cannot reach the console | The app refuses cleartext, and the URL was not confirmed | Use HTTPS, or loopback only if you have terminated TLS yourself. Confirm the origin on the login screen before the password is sent. |
| `JAVA_HOME` is an invalid directory | The variable points at a zip or a missing folder | Set it to the JDK directory that contains `bin/java` for this shell only. |
| Gradle cannot find the SDK | `android-app/local.properties` has no `sdk.dir` | Point it at the Android SDK. Do not commit a machine-specific path if it contains a home directory you do not want published. |
| `node scripts/integrity-manifest.mjs` prints `CHANGED` | A tracked file's bytes differ from `INTEGRITY_MANIFEST.sha256` | Review the diff. Run `node scripts/integrity-manifest.mjs --write` only after that review. |
| Webhook delivery never leaves the machine | The target is loopback or private | The SSRF client refuses it. `MOBILECLOUD_WEBHOOK_ALLOW_PRIVATE=1` is ignored in production. |
| `cargo test` cannot find OpenSSL or libgit2 | The system library is missing | Install the development package. Do not vendor a random binary. |
| Port 53 will not bind | The DNS crate wants a privileged port | The console does not need port 53. Start `mc-dns-authority` only if you intend to run that server, and give it a port you can bind. |

QR pairing, a physical ARM64 install, and a signed release APK still need a device. A passing `assembleDebug` does not prove those.
