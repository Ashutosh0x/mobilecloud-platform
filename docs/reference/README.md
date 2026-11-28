# Reference

| Page | Contents |
| :--- | :--- |
| [../development/ENVIRONMENT-VARIABLES.md](../development/ENVIRONMENT-VARIABLES.md) | Environment variables found in source |
| [../cli/COMMAND-REFERENCE.md](../cli/COMMAND-REFERENCE.md) | `mobilecloud` subcommands |
| [../web/README.md](../web/README.md) | npm scripts and where the API lives |
| [../getting-started/TROUBLESHOOTING.md](../getting-started/TROUBLESHOOTING.md) | Failures and the check to keep |

Error codes that the handlers throw and that tests assert:

| Status | When |
| :--- | :--- |
| 401 | Missing or rejected session, or a deployment listener without a credential |
| 403 | Viewer mutation, public signup, or a deploy with no builder URL and token |
| 404 | Unknown deployment host, or an API path the handler does not recognize |
| 429 | Login or operation throttle, or a spend cap |

Other statuses exist on individual handlers. Read `lib/server/api.ts` for the path you are calling.
