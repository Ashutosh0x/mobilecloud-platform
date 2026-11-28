# Development

| Page | Contents |
| :--- | :--- |
| [ENVIRONMENT-VARIABLES.md](ENVIRONMENT-VARIABLES.md) | Variables read by the console, engine, CLI, and DNS crate |
| [TESTING.md](TESTING.md) | Commands that exist in this repository |
| [../BUILD-SYSTEM.md](../BUILD-SYSTEM.md) | Live builds. A repository target analyses. It does not execute repository code. |
| [../DEPLOYMENT.md](../DEPLOYMENT.md) | How the console is run behind a tunnel |

Database migrations run inside `openDb()` on startup. There is no standalone migrate CLI. The migration id is stored in `control_plane_migrations`.
