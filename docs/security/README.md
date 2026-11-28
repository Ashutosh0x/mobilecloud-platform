# Security

Read the code and the audit that names its commit.

| Document | Which tree it describes |
| :--- | :--- |
| [../SECURITY-AUDIT-2026-11.md](../SECURITY-AUDIT-2026-11.md) | Commit `8305cee`. The deployment listener in that commit has no auth layer. |
| [../WEB-ANDROID-AUDIT-2026-11.md](../WEB-ANDROID-AUDIT-2026-11.md) | Web and Android register. The listener gate is on `main` after `5a0d4c7`. |
| [../SECURITY_THREAT_MODEL.md](../SECURITY_THREAT_MODEL.md) | Assets and boundaries. |
| [../ORIGINS.md](../ORIGINS.md) | Trusted origins and the WebAuthn RP id. |
| [../IDENTITY-SECURITY.md](../IDENTITY-SECURITY.md) | Identity controls. |

Controls that are in the current tree:

- Session cookie and CSRF on console writes.
- Viewer mutations rejected for DNS, regions, cache, fleet, ledger, and compliance.
- SSRF client for user-supplied URLs: private, link-local, and metadata addresses are refused, redirects are re-checked.
- Deployment listener credential, unless `MOBILECLOUD_DEPLOYMENT_PUBLIC=1`.
- Preview `Set-Cookie` is stripped.
- Image paths must remain under `static/`.
- Login and operation counters persist in SQLite table `auth_throttle`. A second database has its own counter.
- Android backup is off. Cleartext HTTP is off.

Controls that are not in front of a request:

- `mobilecloud-shield` is not mounted.
- `node:vm` is not a hostile-code sandbox.
- A local preview is not a sandbox.
- An unverified reserve payload is not a custody attestation.
