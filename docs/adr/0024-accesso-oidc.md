# 0024 OIDC sign-in for the console, beside the admin token

Status: accepted.

## Context

The only authority was `OVERLORD_API_TOKEN`, pasted into the console. Deployments that already run an identity
provider (for example Authelia) had no way to use it, and the token had to be handed to every person.

## Decision

1. The controller is an OpenID Connect relying party: authorization code flow with PKCE, `state` and `nonce`,
   through `openid-client`. It is off until `OVERLORD_OIDC_*` is set.
2. A session is an HttpOnly, SameSite=Lax cookie holding a random id; sessions live in memory for 12 hours. No token
   from the provider reaches the browser or is stored.
3. **There are no roles.** A signed-in user has the same authority as the admin token, so an allowlist of verified
   emails or of groups is mandatory.
4. Cookie-authenticated writes must carry the console's `Origin`.
5. The admin token stays for scripts, the drain hook and as the way in when the provider is down. The execution
   endpoint and its tokens ([0010](0010-endpoint-esecuzione-kubernetes.md)) are unchanged.

## Consequences

- A controller restart signs everyone out.
- Sign-out ends the Overlord session only, not the one at the provider.
- Removing a user at the provider takes effect when their session expires (12 hours at most) or at a restart.
- The audit log still does not record who made a change.
