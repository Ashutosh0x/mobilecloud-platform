# Rust workspace

`Cargo.toml` members:

| Package | Role |
| :--- | :--- |
| `core-engine` | Operator API and deployment listener. Binary `mobilecloud-core`. |
| `por-kernel` | Checked fixed-point reconciliation. |
| `trading-engine` | Paper by default. Testnet native XLM only when authorized. Mainnet is rejected. Not a funded venue. |
| `contracts/por-verifier` | Soroban contract. Host tests plus `wasm32-unknown-unknown`. |
| `tools/por-attestor` | Signer tool. Needs `FURLPAY_ATTESTOR_KEYS` to sign. |
| `tools/por-submitter` | Testnet submitter. |
| `edge/mobilecloud-shield` | WAF, rate limit, blocklist. Not mounted. |
| `edge/mobilecloud-tunnel` | Client and relay binaries. |
| `dns-authority` | Authoritative DNS server. Not started by the console. |
| `fleet-mesh` | Enrollment and heartbeats. |
| `cli` | `mobilecloud` binary. |

```bash
cargo test
cargo test -p core-engine
cargo build -p por-verifier --target wasm32-unknown-unknown
```

The deployment listener requires a credential unless `MOBILECLOUD_DEPLOYMENT_PUBLIC=1`. Preview responses drop `Set-Cookie`. Image paths must stay under `static/` after `canonicalize`.
