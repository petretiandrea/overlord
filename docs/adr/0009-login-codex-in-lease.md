# 0009 Codex login lease: one Codex execution at a time

## Context

Codex authenticates with the ChatGPT login (`auth.json` from `codex login --device-auth`). The
refresh token rotates and reuse is rejected (`refresh_token_reused`); OpenAI asks not to share the
same file between concurrent jobs. Today every environment receives a copy of the controller's
`auth.json`, Codex refreshes it inside the environment and the new token never comes back: with
several Codex Works in parallel (already the case with Docker, `maxConcurrent` = 2) the first
refresh invalidates the other copies, including the controller's. The stateless alternatives
(`CODEX_API_KEY`, `CODEX_ACCESS_TOKEN`) were discarded: Overlord uses only the agents' logins
(ChatGPT for Codex, OAuth token for Claude).

## Decision

1. **One login per agent**: Codex = ChatGPT login, Claude = OAuth token (`CLAUDE_CODE_OAUTH_TOKEN`).
   No API key: `ANTHROPIC_API_KEY` is removed from `ClaudeCredentials`; `CODEX_API_KEY` and
   `CODEX_ACCESS_TOKEN` do not come in.
2. **Lease per execution**: at most one active Codex execution per ChatGPT login. The lease is taken
   when the execution starts and released after the write-back, not for the whole life of the Work.
3. **Wait in the scheduler**: the lease is a capacity slot (fixed at 1, not configurable); an
   execution that does not obtain it stays queued with a visible reason, it does not fail.
4. **Fresh copy and write-back**: at every start the controller overwrites the environment's
   `auth.json` with its own copy; at the end of the execution (success, error or cancel) it reads it
   back and saves it atomically if valid and newer (`last_refresh`).
5. **Lost write-back = new login**: if the refresh happens and the write-back does not (Pod dead,
   controller restart, exec dropped), the authentication error marks the login as "login required"
   (UI and `ReadinessCheck`) and the execution fails as `policy_denied`, not retryable. No recovery
   from the PVC.
6. **No keep-alive**: the token stays fresh thanks to executions; refreshing from the controller is
   deferred to the research on the broker.
7. **Backend-independent**: it lives in the controller's credentials layer; backends receive only
   what the controller passes (env or the Work's Secret).

## Consequences

- Codex Works are serialized among themselves; Claude and the other agents stay parallel.
- The UI shows the Codex login state (active / in use by Work X / login required) and the button for
  the device-code login; for Claude, only the OAuth token field.
- A broker (refresh only in the controller, Pods with only the access token) would make Codex
  parallel: it depends on facts about Codex still to be verified, see the dedicated research on the
  Kubernetes map.
