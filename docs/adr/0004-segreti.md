# 0004 Secrets never in prompts or argv

**Context.** Agents run commands in environments that must not be treated as trusted.
**Decision.** Credentials stay in the controller; the agent obtains short-lived tokens through a
broker (GitHub App, per repository), passed through an environment variable or a private file, never
in argv. Output is redacted. Credentials are allowed only if listed in `allowedCredentials`. Trusted
instructions come only from administrative configuration, never from issues or repositories.
**Consequences.** The broker can deny tokens (e.g. pending plan approval).
