# Integrations

| Integration | Document | Boundary |
| :--- | :--- | :--- |
| GitHub OAuth and webhooks | [../GITHUB-INTEGRATION.md](../GITHUB-INTEGRATION.md) | Token sealed at rest. Unsigned webhooks are refused when no secret is set. |
| Live builds | [../BUILD-SYSTEM.md](../BUILD-SYSTEM.md) | `web` and `android` run fixed commands. `repository` analyses only. |
| OIDC, SAML, SCIM | [../SSO.md](../SSO.md) | This console can be an identity provider. |
| FurlPay as a relying party | [../FURLPAY-INTEGRATION.md](../FURLPAY-INTEGRATION.md) | SSO does not authorize a payment. |
| Cloudflare tunnel for the identity edge | [../FURLPAY-DEPLOYMENT.md](../FURLPAY-DEPLOYMENT.md) | Optional deploy path. Not required for `npm run dev`. |

FurlPay is a separate product. A document in this repository does not make an outside company a partner.
