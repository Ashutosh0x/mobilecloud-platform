# Environment variables

Confirmed in source. A blank cell means the code does not substitute a default. Secrets are never printed by the CLI and must not be committed.

Restart the process after a change. The console reads these at startup or on the request that uses them. It does not watch the environment.

| Variable | Component | Required | Default | Security |
| :--- | :--- | :--- | :--- | :--- |
| `MOBILECLOUD_BOOTSTRAP_PASSWORD` | web | first boot only | none. Without it, no owner is seeded. | Secret. At least 12 characters. Remove after the account exists. |
| `MOBILECLOUD_BOOTSTRAP_EMAIL` | web | no | `owner@mobilecloud.local` | Not a secret. |
| `MOBILECLOUD_DB` | web | no | `data/mobilecloud.db` under the data root | Path to the account database. |
| `MOBILECLOUD_DATA_ROOT` | web | no | `data` next to the process, or the directory of `MOBILECLOUD_DB` | Filesystem path. |
| `PORT` | web | no | `3210` | Bind port. |
| `MOBILECLOUD_REALTIME_PORT` | web | no | `3211` | Gateway port. |
| `MOBILECLOUD_REALTIME_URL` | web | no | `http://127.0.0.1:` plus the realtime port | Where the console probes the gateway. |
| `MOBILECLOUD_PUBLIC_ORIGIN` | web | production | unset | Exact origin. HTTPS in production. |
| `MOBILECLOUD_TRUSTED_ORIGINS` | web | no | empty | Comma-separated exact origins. |
| `MOBILECLOUD_WEBAUTHN_RP_ID` | web | for passkeys | derived from the origin | Bare hostname. |
| `MOBILECLOUD_ISSUER` | OIDC | no | the console origin | Origin only. No path, user, or query. |
| `MOBILECLOUD_OIDC_PRIVATE_KEY` | OIDC | no | a key is generated if unset | Secret PEM. |
| `MOBILECLOUD_OIDC_ACCESS_TTL` | OIDC | no | code default when unset | Seconds. |
| `MOBILECLOUD_TRUST_PROXY` | web | no | off unless `1` | Trust forwarded headers only behind a proxy you control. |
| `MOBILECLOUD_ENGINE` | web | no | null | Engine base URL for health. |
| `MOBILECLOUD_DNS_API` | web | no | null | DNS crate health URL. The console does not start the server. |
| `MOBILECLOUD_BUILDER_URL` | web | both or neither | unset | Engine deploy URL. Missing pair returns 403. |
| `MOBILECLOUD_BUILDER_TOKEN` | web and engine | both or neither | unset | Shared secret. |
| `MOBILECLOUD_IN_PROCESS_RUNTIME` | web | production opt-in | fail closed in production | `1` allows the `node:vm` functions runtime. That runtime is not a jail. |
| `MOBILECLOUD_ISOLATED_RUNTIME` | web | no | off | `1` runs a function in a child process. Still not a filesystem or network jail. |
| `MOBILECLOUD_WEBHOOK_ALLOW_PRIVATE` | web | no | off | `1` allows private webhook targets in development only. Ignored in production. |
| `MOBILECLOUD_POR_SIGNERS` | web | no | empty, which means unverified | Hex Ed25519 public keys. Not a custody attestation. |
| `MOBILECLOUD_POR_QUORUM` | web | no | every unique signer | Integer. |
| `FURLPAY_OIDC_ENABLED` | web | no | off | `1`, `true`, `yes`, or `on`. |
| `FURLPAY_OIDC_REDIRECT_URI` | web | when FurlPay OIDC is on | none | HTTPS, or loopback HTTP in development. |
| `FURLPAY_OIDC_CLIENT_ID` | web | no | `furlpay` | Public client id. |
| `FURLPAY_OIDC_CLIENT_SECRET` | web | no | none | Secret when the client is confidential. |
| `FURLPAY_OIDC_SCOPES` | web | no | `openid profile email` | |
| `FURLPAY_OIDC_POST_LOGOUT_REDIRECT_URI` | web | no | empty | HTTPS if set. |
| `FURLPAY_OIDC_BACKCHANNEL_LOGOUT_URI` | web | no | empty | HTTPS if set. |
| `CLOUDFLARE_TUNNEL_ID` | web | no | unset | Used when a tunnel id is configured. Not proof the tunnel is up. |
| `MOBILECLOUD_OPERATOR_TOKEN` | engine | for the operator API and for a private deployment listener | empty rejects every bearer | Secret. |
| `MOBILECLOUD_PROJECT_TOKENS` | engine | no | empty | `name=token` pairs. |
| `MOBILECLOUD_DEPLOYMENT_PUBLIC` | engine | no | off | `1` or `true` serves a single non-shared project with no credential. |
| `MOBILECLOUD_BIND` | engine | no | `127.0.0.1:3000` | Operator API. Loopback helper. |
| `MOBILECLOUD_DEPLOY_BIND` | engine | no | `127.0.0.1:3001` | Deployment listener. |
| `MOBILECLOUD_HOME` | engine | no | code default for the data directory | Path. |
| `MOBILECLOUD_PREVIEW_PROJECTS` | engine | when more than the built-in project is needed | unset is an error if the loader requires it | JSON. |
| `MOBILECLOUD_TERMINAL_ORIGINS` | engine | recommended | falls back to `MOBILECLOUD_PUBLIC_ORIGIN` | Browser origins for the terminal. |
| `MOBILECLOUD_TERMINAL_TOKEN` | engine | with the local terminal | empty | Secret. |
| `MOBILECLOUD_ENABLE_LOCAL_TERMINAL` | engine | no | off | `1` plus the terminal token. |
| `MOBILECLOUD_ENABLE_LOCAL_SSH` | engine | no | off | `1` starts SSH. Non-loopback still needs an authorized key. |
| `MOBILECLOUD_TRUSTED_LOCAL_PREVIEW` | engine | no | off | Flag. |
| `MOBILECLOUD_WEBHOOK_SECRET` | engine | no | empty | Secret. Empty fails closed. |
| `MOBILECLOUD_SERVER` | CLI | no | saved profile, else a prompt | Console origin. |
| `MOBILECLOUD_PROFILE` | CLI | no | `default` | Credential profile name. |
| `MC_DNS_UDP` `MC_DNS_TCP` `MC_DNS_API` `MC_DNS_STORE` `MC_DNS_DEFAULT_REGION` `MC_DNS_API_TOKEN` | dns-authority | when that binary is started | see the crate | The token is a secret. The console pages do not set these. |
| `MOBILECLOUD_RELAY_ID` | tunnel relay | when the relay binary is started | code default | Not the console. |
| `FURLPAY_ATTESTOR_KEYS` | por-attestor | when signing | empty | Directory of seed files. Secret. |
| `NODE_ENV` | web | no | development locally | `production` changes fail-closed gates. |
| `MOBILECLOUD_STELLAR_NETWORK` | trading-engine | no | paper | `paper` never signs. `testnet` needs the authorize flag. `mainnet` is rejected. |
| `MOBILECLOUD_STELLAR_AUTHORIZE` | trading-engine | for testnet | unset | Must be exactly `1` before a testnet payment. Does not enable mainnet. |
| `MOBILECLOUD_STELLAR_SECRET` | trading-engine | for a live testnet payment | unset | Testnet seed only. Never commit it, log it, or put it in the web or Android client. |
| `MOBILECLOUD_STELLAR_DESTINATION` | trading-engine test | for the ignored live test | unset | A different funded testnet account. |
| `MOBILECLOUD_STELLAR_DB` | trading-engine and web | no | unset | Path to the engine's `stellar_intents` database. The console reads it and does not sign. |
| `MOBILECLOUD_STELLAR_HORIZON` | trading-engine | no | `https://horizon-testnet.stellar.org` | Override is accepted only for that host or loopback. |
| `MOBILECLOUD_STELLAR_RECONCILE_MAX_ATTEMPTS` | trading-engine | no | `120` | How many times one intent is read back before the engine stops polling it. The intent is then `unconfirmed` — never failed, and never submitted again. |

Quota caps use `MOBILECLOUD_QUOTA_<METER>` as described in the README spend-cap row. The suffix is the meter name in code, not a list invented here.
