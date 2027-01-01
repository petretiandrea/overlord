# Isolation and security

Status verified by reading `packages/docker/src/execution-backend.ts` and the configuration.

## What is in place

- **One Docker container per execution**: read-only root filesystem, `--cap-drop ALL`,
  `no-new-privileges`, non-root user, `--pids-limit 256`, `/tmp` as a 256 MiB tmpfs,
  CPU and memory per environment definition (validated), only the workspace mounted at `/workspace`.
- **Network**: `none` by default. `egress` requires `execution.allowNetworkEgress` and is all or nothing
  (`bridge` network): there is no allowlist of permitted destinations.
- **Secrets**: stay in the controller, short-lived tokens via broker, redacted output
  ([ADR 0004](../adr/0004-segreti.md)).
- **Publication**: mandatory verification and optional plan approval
  ([ADR 0005](../adr/0005-controlli-pubblicazione.md)).
- **External inputs**: signed GitHub and Slack webhooks (HMAC, time window for Slack); channels
  accept only listed users.

## What is missing (not done)

- **Controlled egress**: no host allowlist; whoever enables the network opens it entirely.
- **Disk and I/O limits** beyond CPU, memory and processes; no custom seccomp profile.
- **Untrusted repositories**: there is no dedicated mode with tighter per-repository limits.
- **Windows**: no ACL hardening of the state files in `OVERLORD_DATA_DIR`; the controller
  is meant to run in Docker on Linux.
- The verification gate does not cover native `git push`/`gh pr create` without plan approval.

## What agents may use

Two lists in Settings → Security decide what an execution may receive and do. An id missing from them is refused,
whatever the agent asks.

| `execution.allowedCredentials` | Gives the execution                                   |
| ------------------------------ | ----------------------------------------------------- |
| `codex.login`, `claude.login` | The login of its engine                              |
| `repository.write`             | Overlord clones and publishes the Work's repositories |
| `github.write`                 | Comments and pull requests through the GitHub App; with `repository.write` and `github.cli`, the agent's own GitHub token |
| `linear.read`                  | The Linear MCP server, read-only                      |
| `linear.write`                 | Writes through it, together with the `linear.mcp` action |
| `slack.write`                  | Replies in Slack threads                              |

| `execution.allowedActions` | Lets Overlord, on the agent's behalf                        |
| -------------------------- | ----------------------------------------------------------- |
| `resource.comment`         | Comment on the issue or thread the Work came from           |
| `resource.link`            | Attach a link (for example the pull request) to it          |
| `resource.update`          | Change its title, description or state                      |
| `pull_request.ensure`      | Open or update the pull request                             |
| `reply.post`               | Post the reply of a webhook or schedule                     |
| `linear.mcp`               | Let the Linear MCP server write (with `linear.write`)       |
| `github.cli`               | Give the agent a short-lived GitHub token for native `git` and `gh` |

The seeds of Compose and the chart enable all of them.

## Agent GitHub access

- The agent uses native `git` and `gh`. The token belongs to the GitHub App, limited to **one repository** and to the
  **minimum permissions** required, **never shared** between executions and **revoked** (`DELETE
/installation/token`) at the end of the execution. Internal operations (clone, verification) use a
  read-only token (`contents: read`); PR creation uses `pull_requests: write` + `contents: read`.
- The agent's permissions are configured in `execution.github`, from the console (Settings → Security) or the
  `/settings` API, and every change is recorded in the History tab. A change applies to the next execution:

```json
"github": {
  "permissions": { "contents": "write", "pull_requests": "write" },
  "repositories": { "acme/docs": { "contents": "write", "issues": "write" } }
}
```

Allowed keys: `contents`, `pull_requests`, `issues`, `checks`, `statuses`, `actions`, `workflows` (`read` or
`write`). The permission must also be granted to the App on GitHub, otherwise the token is not
issued. `gh issue comment` (GitHub channel, T15) requires `issues: write`.

**Creating or changing a workflow (`.github/workflows/*`).** GitHub refuses a push that touches a workflow file unless
the token has `workflows: write`. Grant it only to the repository that needs it, in `execution.github.repositories`
(for example `"acme/api": { "contents": "write", "workflows": "write" }`), and enable _Workflows: Read and write_ on
the App (_Settings → Developer settings → GitHub Apps →_ your App _→ Permissions_), then accept the change on the
installation. Apps created from the console do not request it, so the default token cannot edit CI.

**Reading a PR's CI.** For the agent to see check results (`gh pr checks`, run logs)
it needs `checks`, `statuses` and `actions` set to `read`. Apps created from the console already request them; an App
created earlier must be updated by hand: on GitHub, _Settings → Developer settings → GitHub Apps →_ your App →
_Permissions_, set Checks, Commit statuses and Actions to _Read-only_ and accept the change
in the installation. Then add `checks`/`statuses`/`actions: "read"` to `execution.github.permissions` in
Settings → Security; the next execution gets them. If the GitHub permission is missing, GitHub responds 422 and no token is issued.

- No `push_repository` tool. `create_pull_request` checks that the branch assigned on the
  remote matches `HEAD` and that every new commit has the App bot as author and committer.
- The rest of the perimeter is enforced by GitHub: default-branch protection, required checks,
  no bypass for the App. Overlord cannot prevent a native `git push` to an unprotected branch.

## What the agent receives (harness)

- **Trust**: Claude Code starts with `--setting-sources user --strict-mcp-config`, so `CLAUDE.md`,
  `.claude/` (rules, skills, settings) and `.mcp.json` from repositories do **not** enter the context.
  Verified with a capture proxy (without the flags they reached the model if present in the working
  folder). Codex has `project_doc_max_bytes=0` for `AGENTS.md`. Not verified for Codex: other
  project files such as `.codex/`.
- **Repository rules**: the root `AGENTS.md` and `CLAUDE.md` reach the agent only as Overlord reads
  them through the GitHub API from the repository's **default branch**, never from a checkout: the
  agent chooses the branch of a checkout and can edit its files. They come back with
  `checkout_repository` and are part of the instructions of later runs, at most 16 KiB per file and
  32 KiB in total. Whoever can merge to the default branch can instruct agents working there.
  Nested rule files and `@` imports are not followed.
- **Registry MCP tools** are not delivered to agents. An agent that lists one cannot be activated,
  and one activated earlier fails its Tasks with that reason.
- **Tools**: `overlord_repositories` MCP server (repositories + Work, filtered by policy), `linear` only
  for Linear Works, `playwright` only with the `browser` capability.
- **Layered prompt**: a short static base and one section for each capability present
  (`trustedAgentContext`). The turn state (plan, approval, verification) travels with the turn
  (`workProgressContext`), not in the system prompt, which Claude Code may pin at the first request.
- **Skills**: playbooks (registry skills with a `match`) become on-demand
  skills. Claude Code: `CLAUDE_CONFIG_DIR/skills/<id>/SKILL.md` (only the description is in the prompt,
  the text is loaded when needed; verified). Codex has no skills: files in
  `/tmp/overlord-codex/skills/` and an index in the prompt. Those relevant to the request are
  flagged as such.
