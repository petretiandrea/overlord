# 0031 The runtime session lives on the workspace, not in the environment

Status: accepted.

## Context

Claude Code keeps a conversation in `$CLAUDE_CONFIG_DIR/projects/<cwd>/<session>.jsonl`. Overlord pointed
`CLAUDE_CONFIG_DIR` at `/tmp/overlord-claude`, an `emptyDir` of the environment, so the runtime declared
`resumeScope: "environment"`: a session could be resumed only by the environment that created it. When that
environment was gone (idle timeout, eviction, restart, `per_execution`), `ResumeOrRehydrate` fell back to rehydrating:
the conversation was rebuilt from Overlord's history, which is slower, costs input tokens and loses what the
runtime remembered of its tools.

Keeping a session therefore meant keeping its environment: `per_work` with a 30-minute idle timeout held CPU, memory
and a Pod of the quota while a Work only waited for its owner.

## Decision

1. **Only the transcripts move to the workspace.** `$CLAUDE_CONFIG_DIR/projects` is a symlink to
   `/workspace/.overlord/sessions/claude/<id>`, where `<id>` is derived from the Overlord session ID. The rest of the
   config dir stays in the environment's temporary storage: it holds the MCP config with bearer tokens, the skills and
   the GitHub helper, written again by every run.
2. **One folder per Overlord session.** A Work's own session and each Task's session (so each agent) get their own
   folder; two sessions never share transcripts.
3. **The Claude runtime declares `resumeScope: "workspace"`.** `ResumeOrRehydrate` then resumes in any environment of
   the Work. Validation looks for the session file in that folder; a missing file still means rehydrate, and a
   runtime that answers "no conversation found" still raises `SessionUnavailable`.
4. **A folder left by a previous run is moved in.** When `projects` is a plain directory (an environment started by an
   older release), its content is copied into the workspace folder before the link is made.
5. **Native resume is the source of truth** for the conversation. Overlord keeps the Work, its inputs and executions;
   it does not checkpoint the model's state itself.

Codex keeps `resumeScope: "environment"`: its `CODEX_HOME` also holds the login (`auth.json`, ADR 0009), which must
not reach the workspace.

## Consequences

- An environment can be stopped as soon as a run ends without losing the conversation. After a run whose runtime
  resumes from the workspace, the environment stays up for `execution.resumableIdleMs` (default 5 minutes, a
  setting) instead of the Team's idle timeout, when that is shorter: a quick follow-up still finds it warm, and a
  Work waiting for its owner holds no CPU, memory or Pod. Runtimes that resume only in their environment keep the
  Team's timeout.
- The working directory must stay `/workspace`: Claude files a session under the path it was started in.
- Transcripts are sensitive (they hold tool output). They share the Work's volume, so they are released with it
  (ADR 0025) and are readable by every agent of the same Work: isolation between agents of one Work is a folder,
  not a security boundary. Works never share a volume.
- Resume does not restore running processes or an interrupted tool call: a run cut short is resumed from the last
  message the runtime saved, and a side effect it was making may have happened or not.
