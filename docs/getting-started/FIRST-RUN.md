# First run

1. Set `MOBILECLOUD_BOOTSTRAP_PASSWORD` to a unique password of at least 12 characters.
2. Optionally set `MOBILECLOUD_BOOTSTRAP_EMAIL`. The default is `owner@mobilecloud.local`.
3. From `apps/web-dashboard`, run `npm ci` once, then `npm run dev`.
4. Open the URL the dev script prints and sign in with that email and password. After sign-in the overview looks like this local run:

![Web console overview](../images/dashboard.png)
5. Remove the bootstrap password from the environment. The hash is already in SQLite. The process does not log the password.
6. Add a passkey on the device page if you want one. The password remains the recovery path.

Public `POST` signup returns 403. A second person does not get an owner account by registering.

The database file is `apps/web-dashboard/data/mobilecloud.db` unless `MOBILECLOUD_DB` is set. Deleting that file drops the account. There is no separate migration command: `openDb()` applies migrations inside a transaction on startup.

What you should see:

- A console that loads projects from that database, empty until you create one.
- Network pages that store zones and records locally and say they are not published.
- A reserve page that stays unverified until `MOBILECLOUD_POR_SIGNERS` is set and a quorum verifies.

What you should not expect on first run:

- A phone enrolled in a mesh.
- Public DNS answers.
- A mounted edge shield.
- A payment.
- The Rust engine, unless you start it yourself and set `MOBILECLOUD_ENGINE`.
