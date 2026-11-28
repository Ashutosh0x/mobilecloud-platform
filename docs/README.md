# MobileCloud documentation

MobileCloud is a control plane with two clients and several Rust programs that are not those clients.

| Piece | Where it lives | What it is |
| :--- | :--- | :--- |
| Web console | `apps/web-dashboard` | Next.js 15.5 account console. SQLite is the database. |
| Android console | `android-app` | The same API on a phone. It does not run the Rust engine. |
| Core engine | `core-engine` | Operator API and a separate deployment listener. |
| CLI | `cli` | `mobilecloud` login, devices, and sessions. |
| Proof of reserve | `por-kernel`, `contracts/por-verifier` | Reconciliation math and a Soroban verifier exercised on Stellar testnet. |
| DNS authority | `dns-authority` | A separate DNS server. The console does not start it. |
| Edge shield | `edge/mobilecloud-shield` | A Tower layer that is not mounted on a listener. |
| Edge tunnel | `edge/mobilecloud-tunnel` | A reverse tunnel. It is not the console firewall. |
| Fleet mesh | `fleet-mesh` | Enrollment and heartbeats. No phone mesh is carrying traffic. |
| Trading engine | `trading-engine` | Paper routing. Not live execution. |
| FurlPay | separate product | An OIDC relying party in `integrations/furlpay`. SSO does not authorize a payment. |

Start with [getting-started/INSTALLATION.md](getting-started/INSTALLATION.md). The public site is [index.html](index.html).

Historical audits stay where they are. They describe the commit named in each file, not automatically the current tree.
