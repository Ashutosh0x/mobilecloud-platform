# System overview

MobileCloud answers one question for an account: what is stored, what was measured, and what is only a crate on disk.

```mermaid
flowchart LR
  subgraph clients [Clients]
    Web["Web console<br/>Next.js :3210"]
    Phone["Android console<br/>does not run the engine"]
    CLI["mobilecloud CLI"]
  end
  subgraph plane [Control plane]
    API["HTTP API"]
    DB["SQLite WAL"]
    RT["Realtime gateway :3211"]
  end
  subgraph rust [Separate Rust programs]
    Engine["core-engine"]
    DNS["dns-authority<br/>not started by the console"]
    Shield["mobilecloud-shield<br/>not mounted"]
    Tunnel["mobilecloud-tunnel"]
  end
  Web --> API
  Phone --> API
  CLI --> API
  API --> DB
  DB --> RT
  RT --> Web
  RT --> Phone
  Web -.->|"only if MOBILECLOUD_ENGINE is set"| Engine
  API -.-> DNS
  Shield -.->|"no production mount"| Engine
```

The web console and the Android app are two sessions on one API. A mutation writes the row and an outbox event in the same transaction. The gateway tails that log. The socket can drop. The row cannot, as long as the transaction committed.

The Rust engine is a second process. Deploy, rollback, and deployment lookup reach it only when `MOBILECLOUD_BUILDER_URL` and `MOBILECLOUD_BUILDER_TOKEN` are both set. Otherwise the console records the attempt as blocked and returns 403.

FurlPay is a different product. This repository can act as its OIDC provider when `FURLPAY_OIDC_ENABLED` is on. A MobileCloud session does not authorize a FurlPay payment, transfer, withdrawal, wallet signature, or agent spend.
