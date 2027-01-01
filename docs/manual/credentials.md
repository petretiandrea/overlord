# Credentials

## Codex

Complete the ChatGPT login with the Codex CLI or the device flow in Integrations.
Compose mounts CODEX_AUTH_FILE read-only; the updated private copy lives in the data volume.
Compute receives only the Codex credential needed for its own execution.

## GitHub App

In Integrations create the App via manifest or enter the App ID and PEM private key.
Install the App on the required repositories. Permissions: contents write and pull_requests write.
The private key stays in the controller. Only the checkout/push process and the publisher receive a token limited
to the chosen repository; the agent receives a tools token limited to the execution.
Author and committer: `<app-slug>[bot]`, email `<bot-user-id>+<app-slug>[bot]@users.noreply.github.com`.
The bot user ID is read from GitHub. Push rejects new commits with a different author or committer.
The identity lookup uses an authenticated installation token, even before repositories are chosen;
it does not depend on the anonymous API limit. The token stays in the controller.

## Linear

Configure the public HTTPS URL, client ID, client secret and webhook secret in Integrations.
The manifest uses callback /linear/callback and webhook /linear/webhook.
Complete the OAuth installation with actor=app and scopes read, write, app:assignable, app:mentionable.
Installation credentials are tied to the organization; rules must be created explicitly.
The HMAC signature and payload timestamp are verified before recording a delivery.

## Console sign-in with OpenID Connect

Optional. Without it the console asks for `OVERLORD_API_TOKEN`; with it, it also offers **Sign in with SSO**
([ADR 0024](../adr/0024-accesso-oidc.md)). Every user who signs in is an administrator.

Register a client at the provider with the authorization code grant, PKCE (`S256`), redirect URI
`https://<your-overlord>/auth/callback` and, for a confidential client, `client_secret_basic`. Then set:

| Variable | Value |
| --- | --- |
| `OVERLORD_OIDC_ISSUER` | Issuer URL (`https`), where `/.well-known/openid-configuration` is served |
| `OVERLORD_OIDC_CLIENT_ID` | Client ID |
| `OVERLORD_OIDC_CLIENT_SECRET` | Client secret; leave unset for a public client |
| `OVERLORD_OIDC_REDIRECT_URL` | The redirect URI above, exactly as registered |
| `OVERLORD_OIDC_ALLOWED_GROUPS` | Comma-separated groups that may sign in |
| `OVERLORD_OIDC_ALLOWED_EMAILS` | Comma-separated emails; the provider must mark them `email_verified` |
| `OVERLORD_OIDC_SCOPES` | Default `openid profile email groups`; drop `groups` if the provider rejects it |
| `OVERLORD_OIDC_GROUPS_CLAIM` | Default `groups` |

At least one of the two allowlists is required, and the controller refuses to start on a partial configuration.
The controller must be able to reach the issuer. Claims are read from the ID token and from UserInfo.

Compose reads the variables from `.env`. With the Helm chart, put them in the Secret named by
`secrets.existingSecret`, or set them as values:

```yaml
controller:
  deployment:
    env:
      OVERLORD_OIDC_ISSUER: { value: https://auth.example.com }
      OVERLORD_OIDC_CLIENT_ID: { value: overlord }
      OVERLORD_OIDC_REDIRECT_URL: { value: https://overlord.example.com/auth/callback }
      OVERLORD_OIDC_ALLOWED_GROUPS: { value: admins }
      OVERLORD_OIDC_CLIENT_SECRET:
        valueFrom: { secretKeyRef: { name: overlord-oidc, key: client-secret } }
```
