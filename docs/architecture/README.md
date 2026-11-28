# Architecture

| Page | Contents |
| :--- | :--- |
| [SYSTEM-OVERVIEW.md](SYSTEM-OVERVIEW.md) | Clients, SQLite, and the Rust programs that are not the clients |
| [../ARCHITECTURE.md](../ARCHITECTURE.md) | The earlier dataflow note |
| [../REALTIME-SYNC.md](../REALTIME-SYNC.md) | Outbox, WebSocket, cursor recovery |

Component status in one word:

| Component | Status |
| :--- | :--- |
| Web console | IMPLEMENTED |
| Android console | IMPLEMENTED |
| SQLite control plane | IMPLEMENTED |
| Realtime gateway | IMPLEMENTED |
| CLI device grant and PKCE | IMPLEMENTED |
| Passkeys | IMPLEMENTED. Attestation is `none`. |
| Deployment listener auth | IMPLEMENTED. Public only with `MOBILECLOUD_DEPLOYMENT_PUBLIC=1`. |
| Preview cookie strip | IMPLEMENTED |
| Image path confinement | IMPLEMENTED |
| Network records | IMPLEMENTED as stored rows. NOT_DEPLOYED as public DNS, CDN, or mesh. |
| Proof of reserve | TESTNET_ONLY for the Soroban contract. The console is unverified without a signer registry. |
| Trading engine | SIMULATED |
| DNS authority | IMPLEMENTED as a crate. NOT_DEPLOYED by the console. |
| Edge shield | NOT_DEPLOYED. The crate is not mounted. |
| Fleet mesh traffic | NOT_IMPLEMENTED beyond enrollment and heartbeats. |
| Payments | NOT_IMPLEMENTED |
