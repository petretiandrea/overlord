# Overlord handoff

## Update 2026-10-30: reusable environment request

Conversational Codex now installs built-in `overlord-runtime-request` skill in its dedicated `CODEX_HOME`. Structured output uses `environmentRequest: { kind: "project-execution", title, description }`; cached `workspaceRequest` turns remain readable. Core `decideEnvironmentRequest` checks repository and handoff availability. Linear adapter supplies exact project mapping and single-team handoff, then creates issue plus native Agent Session only after approval. Subsequent `AgentSessionEvent/created` persists `required_environment=project-execution` on Task; Coordinator rejects `host-readonly` recipe for such requests and otherwise uses project recipe to start Dev Container. Skill cannot choose runtime or start Docker. Real Codex conversation smoke test passed on Windows after removing explicit `-` stdin argument from PowerShell shim invocation. Conversation still runs on host with Codex read-only sandbox; isolated lightweight worker remains open work. Live Linear end-to-end mention flow remains unverified.

## Update 2026-10-30: host read-only project gate

Host read-only task Runs now require both `OVERLORD_ALLOW_HOST_READONLY=1` and project ID in comma-separated `OVERLORD_HOST_READONLY_PROJECTS`. Coordinator rejects other projects before environment start; recipe alone cannot activate host execution. This is an operator gate for trusted projects, not a filesystem isolation boundary. Codex still runs as host user and can read files allowed to that user. A restricted worker or OS sandbox remains required before admitting untrusted repositories.

## Update 2026-10-30: ACP authentication and MCP provider checks

OpenCode 1.19.5 real-provider test now asserts advertised `opencode-login` and HTTP MCP capabilities. It starts an authenticated temporary MCP HTTP server, calls `pilot_marker` through the ACP provider, checks the Bearer header and verifies lease revocation after the run. OpenCode login itself is interactive and was not tested headlessly. Separate `test/acp-auth-real.integration.test.ts` confirms `codex-acp` 0.16.0 advertises `chatgpt`, accepts `authenticate` with the existing Codex ChatGPT login and creates a native session. Prompt success is not required by that auth test; current ChatGPT account rejects tested models. Both live tests require `RUN_REAL_ACP_INTEGRATION=1`. ACP now rejects recipe auth methods absent from provider advertisement. Coordinator rejects ACP Runs lacking `agent.version` or `agent.model` pins after project rollout opt-in. Remaining work includes persistent-process recovery, host isolation, Windows worktree migration, policy consolidation and Codex app-server.

## Update 2026-10-30: ACP pilot policy and lifecycle

OpenCode 1.19.5 pilot test covers prompt, follow-up across ACP processes, stop during streamed output, denied file-read permission, transport crash after native session creation, and `session/load` recovery. Recipe pins `agent.version` and `agent.model`; runtime checks provider version. `OVERLORD_ACP_PROJECTS` gates new ACP Runs by project ID; remove ID for rollback. Test command: `RUN_REAL_ACP_INTEGRATION=1 node --import tsx --test test/acp-real.integration.test.ts` (PowerShell: set `$env:RUN_REAL_ACP_INTEGRATION='1'`). Auth and MCP results are recorded above.

## Update 2026-10-30: real ACP provider pilot

Opt-in integration test `RUN_REAL_ACP_INTEGRATION=1 node --import tsx --test test/acp-real.integration.test.ts` passes against OpenCode 1.19.5 in a Dev Container with free `opencode/beam-free`: first prompt and follow-up across separate ACP processes. Recipe v2 now supports optional `agent.model` using advertised `session/set_config_option`. `codex-acp` 0.16.0 completed initialize/new but ChatGPT account rejected its default `gpt-5.5` and explicit `gpt-6.1-sol`, `gpt-6-sol`, `gpt-5.3-codex` at prompt. Real-provider cancellation, permissions, crash and MCP remain unverified.

## Update 2026-10-30: Windows verification and consolidation

Full Windows suite: 84 pass, 0 fail, 8 skip. Five skipped cases use POSIX executable mocks; live Docker integration covers ACP plus Codex Dev Container lifecycle, follow-up and failed provisioning (3 pass). `npm run build` and `npm run lint` pass on Windows. GitHub App auth now supports Git 2.28 with `GIT_CONFIG_PARAMETERS` fallback; `GIT_CONFIG_COUNT` remains for newer Git. POSIX mode assertions run only on POSIX: Windows `stat.mode` does not verify private ACLs. Windows ACL hardening remains separate work. Local `.cyrus-research/` and `.overload/` are ignored.

## Update 2026-10-26: ACP permissions and Windows Codex CLI

ACP `allow-once` now requires both recipe setting and `OVERLORD_ALLOW_ACP_PERMISSIONS=1`; requests after turn stop are denied. Default remains deny. Windows Codex login, setup UI and model catalog use a shared PowerShell shim resolver. Build, typecheck, ACP tests, Windows login tests, targeted ESLint/Prettier and live Docker ACP test pass. Full Windows suite: 81 pass, 8 fail, 3 skip; remaining failures involve POSIX executable fixtures, POSIX mode assertions and Git URL expectation. `docs/execution-platform-tasks.md` remains authoritative; T03–T15 are incomplete. No commit or PR created.

## Update 2026-10-26: execution platform implementation in progress

`docs/execution-platform-tasks.md` tracks 15 tasks. T01–T02 completed; remainder partial. New `agent_sessions` table separates native session identity from Task/Workspace and links Runs. Recipe `version: 2` supports `host-readonly` with `OVERLORD_ALLOW_HOST_READONLY=1`, plus ACP agent inside Dev Container. `POST /tasks/:id/turn/stop` interrupts current turn while keeping follow-up possible; task cancellation remains separate. API/UI show agent session and runtime. Windows creates standalone Git clones for new workspaces because worktree Git metadata cannot mount at Windows path inside Linux Docker container. Legacy Windows worktrees are rejected with explicit error until migrated.

ACP adapter handles stdio JSON-RPC, initialize/auth, new/load session, events, permission denial, MCP HTTP when advertised, cancellation and process teardown. Fake ACP protocol tests pass. `RUN_DOCKER_INTEGRATION=1 node --import tsx --test test/acp-docker.integration.test.ts` passed against Docker Desktop (`node:20` image). `npm run build` and targeted tests passed. Last full Windows suite before newest focused tests: 73 pass, 10 fail, 3 skip; failures match existing Windows executable-shim, POSIX mode and Git URL expectations. Real ACP provider, Codex app-server, capability policy, existing Windows worktree migration and persistent-process recovery remain.

## Update 2026-10-26 (uncommitted)

Project-comment mentions now enter a source-independent conversation platform in `packages/core`. Codex can inspect a temporary repository checkout without a Dev Container and return a `workspaceRequest`; the Linear adapter then creates an issue and native Agent Session. Conversation turns and webhook replies are persisted for retry. See `docs/conversation-platform.md`. Existing `issueCommentMention` notifications remain non-triggering to avoid duplicate native sessions.

Focused tests, typecheck, targeted ESLint and Prettier checks pass. Full `npm test` on Windows had 64 passing, 2 skipped, 11 failures, including executable-script `ENOENT` and POSIX file-mode expectations; no live Linear/Codex round trip was run. Current checkout also contains an untracked `.cyrus-research/` clone and pre-existing `.overload/` data. Do not include either in commits.

## Suggested skills

- `ponytail` for focused implementation and low-noise decisions.
- `mattpocock-skills:diagnosing-bugs` when continuing investigation of Linear triggers or runtime failures.
- `mattpocock-skills:code-review` before broad changes or publishing follow-up work.
- `mattpocock-skills:domain-modeling` if changing the relationship among Linear issues, projects, workspaces, and runtime resources.

## Repository state

- Repository: `/Users/andrea/Projects/overlord`
- Branch: `main`
- Latest pushed commit: `d8b98541944ceaa7601d8ac7481093d2f24d5f82` (`feat: add React console and agent settings`)
- `HEAD` matched `origin/main` after push.
- Only remaining untracked path was `.agents/`, a local skills bundle; it was deliberately excluded from the commit and push.
- Validation before commit: `npm run lint` passed; `npm test` passed with 72 tests passing and 2 Docker integration tests skipped because they require a live Docker runtime.

## Recent shipped work

Commit `d8b9854` adds the React UI and agent configuration for skills/MCP, updates setup/server integration, adds docs/tests, and includes the other staged Overlord changes. See the commit and `docs/ui-and-agent-settings.md`; do not recreate or duplicate that work.

The Linear API guide is `docs/linear-agent-api-guide.md`.

## Linear project-comment mention finding

The user tested `@Overlord` in a Linear project comment. Linear delivered `AppUserNotification` with action `projectCommentMention`, not `AgentSessionEvent`.

We retried the notification after the app was restarted. The official SDK mutation `agentSessionCreateOnComment({ commentId })` was rejected by Linear with: `Comment must be on an issue - Agent sessions can only be created for comment threads on issues.` No Overlord task was created. The failed inbox deliveries were marked done to stop retries. Project-comment mentions are therefore not a native Agent Session trigger in the tested workspace/API behavior. The guide documents this limitation and says not to start Codex directly from that notification without an explicitly designed separate flow. Issue mentions/delegation remain the native supported flow.

No task/session was created on Linear as a workaround. If the user wants project-comment mentions to launch work anyway, first decide/design a non-AgentSession flow and make its limitations clear (especially status/progress reporting); avoid claiming Linear's native Agent Session lifecycle supports project comments.

## User preferences and architecture context

- Overlord core should stay integration-independent; Linear is the primary integration, with room for others.
- Linear should use official Agent API lifecycle and SDK, not an ad hoc issue workflow.
- Host is router/orchestrator/environment provisioner; coding agent runs inside the configured Dev Container and owns repository changes/publication.
- Runtime/workspace lifecycle, reuse, and transparency are important; avoid hardcoded project-specific fallback behavior.
- User prefers concise Italian responses and wants work completed without unnecessary permission questions.

## Handoff instructions

Start by checking `git status --short` and recent log. Do not overwrite or include `.agents/` unless the user asks; it was intentionally left local. Any new code edits after the pushed commit require a new commit/push authorization only if the user asks to publish again.
