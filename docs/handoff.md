# Overlord handoff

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
