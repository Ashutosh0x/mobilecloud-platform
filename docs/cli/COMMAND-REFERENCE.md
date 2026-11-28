# mobilecloud CLI

Binary: `cli`, package `mobilecloud-cli`. It never asks for a password and it never prints a full token.

Global flags:

| Flag | Environment | Default |
| :--- | :--- | :--- |
| `--server URL` | `MOBILECLOUD_SERVER` | the server saved by `login`, otherwise a prompt |
| `--profile NAME` | `MOBILECLOUD_PROFILE` | `default` |

Build:

```bash
cargo build -p mobilecloud-cli --release
```

Commands, from `cli/src/main.rs`:

| Command | What it does |
| :--- | :--- |
| `mobilecloud login` | Device-code sign-in. Approve the short code in the console. |
| `mobilecloud login --method browser` | Authorization code plus PKCE. Loopback callback. |
| `mobilecloud login --no-browser` | Do not open a browser. |
| `mobilecloud login --scope "cli:full"` | Scope string. The default is `cli:full`. |
| `mobilecloud logout` | Revoke this machine's token and delete the saved credentials. |
| `mobilecloud whoami` | Account and token metadata. |
| `mobilecloud whoami --json` | The same as JSON. |
| `mobilecloud devices` | Linked devices. |
| `mobilecloud devices --all` | Include revoked devices. |
| `mobilecloud devices --json` | JSON. |
| `mobilecloud sessions` | Active sessions. |
| `mobilecloud sessions --json` | JSON. |
| `mobilecloud revoke-device DEVICE` | Revoke a device id or unique prefix, and its sessions. Asks first. |
| `mobilecloud revoke-device DEVICE --yes` | Skip the question. |
| `mobilecloud revoke-session SESSION` | Revoke one session. |
| `mobilecloud revoke-session SESSION --yes` | Skip the question. |

The server URL must be HTTPS, except loopback. Credentials are written to a file the CLI creates with restrictive permissions. See [../AUTH.md](../AUTH.md).
