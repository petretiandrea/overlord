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
