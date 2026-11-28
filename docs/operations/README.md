# Operations

Windows instance scripts, from the repository root:

| Script | What it does |
| :--- | :--- |
| `scripts/start-operator.ps1` | Console on port 3210, operator database, `.next-operator` |
| `scripts/start-demo.ps1` | A second console and database |
| `scripts/start-production.ps1` | A third console and database |
| `scripts/health-mobilecloud.ps1` | Health, assets, isolation |
| `scripts/stop-mobilecloud.ps1` | Stops this repository's processes |
| `scripts/restart-mobilecloud.ps1` | Restart helper |

```powershell
.\scripts\health-mobilecloud.ps1
.\scripts\stop-mobilecloud.ps1
```

Integrity:

```bash
node scripts/integrity-manifest.mjs
```

The manifest hashes a fixed list of files. It is an inventory inside the same git repository. It is not an external signature.

Backup is a copy of the SQLite file named by `MOBILECLOUD_DB`, taken while writes are quiesced or with the SQLite backup API. Deleting the file deletes the account. There is no second region in this process.

The identity container notes are [../FURLPAY-DEPLOYMENT.md](../FURLPAY-DEPLOYMENT.md). That document is the tunnel and Docker path. It does not mean every FurlPay payment service is in this repository.
