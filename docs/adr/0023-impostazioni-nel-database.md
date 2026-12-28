# 0023 The controller's settings live in the database; the file only seeds the first start

Status: accepted. Finishes what [0017](0017-profilo-e-regola-di-ingresso.md) and
[0019](0019-registry-agenti.md) started: Profiles, intake rules and agents already left the file.

## Context

`orchestration.json` held environments, workspaces, integrations, execution limits, the security perimeter
(`allowedCredentials`, `allowedActions`, the GitHub permissions) and the remote backends. Profiles, intake rules and
agents already moved to versioned stores; the file kept the rest. That left two problems:

- A security change (for example granting a repository the `workflows` permission) meant editing the file inside the
  Pod and restarting the controller. The console had no page for it, nothing recorded who changed what, and a reset of
  the volume lost the edit.
- The seed written by the chart and the edits made in the console lived in the same file, so a reader could not tell
  which one was in force.

## Decision

1. **The database owns the settings.** One versioned row per section in `settings_sections` (`execution`,
   `integrations`, `workspaces`, `environments`, `environmentManagement`, `workspaceRetention`, `sshBackends`,
   `outboundIntegrations`), validated by the existing schema. Agents, Profiles and intake rules keep their stores.
2. **The file is a seed.** On the first start, when no section is saved, the controller imports `orchestration.json`
   once with its revision. Later starts ignore the file; the chart still writes it only when it is missing. Secrets stay
   environment variables: the settings hold only their names.
3. **Every change is traced.** A write checks the revision the writer read, in one transaction, and adds a line to
   `settings_audit` (section, version, revision, before, after, time). The console shows it as the History tab.
4. **Live or at restart, per key.** Running components take `execution` from one provider, called at each use: it
   gives the live keys as saved and the others as the controller started, and its result is never edited in place.
   - Live: `allowedCredentials`, `allowedActions`, `github`, `budget`, `maxFollowUps`, `feedbackOwners`,
     `maxConcurrent`, `leaseMs`, `runTimeoutMs`, `maxAttempts`, `retryBaseMs`, `contextMaxChars`, `detectToolchains`,
     `allowNetworkEgress` and the automations; outside `execution`, `workspaceRetention` and `outboundIntegrations`. Revoking an action or a credential binds the next use, also inside a running execution,
     which keeps the token it already holds. Nothing running is interrupted: a lower `maxConcurrent` only holds back
     new starts, `leaseMs` and `runTimeoutMs` stay as they were when the execution or delivery started, and a running
     environment keeps the network it was created with. Retention times are read at each pass, so a shorter one can
     archive or delete on the next. The publishers of `outboundIntegrations` are replaced when a change is saved.
   - At restart, because an object is built from them once: `execution.enabled` (whether the scheduler is attached),
     `backends` and `sshBackends` (the backend registry).
     The console lists them as pending and offers a restart that is refused while any execution runs.
   - `environmentManagement` is only used to validate a write, so it never waits for a restart.
   - Environment variables and `kubernetes.json` are not settings: they are read when the process starts.
5. **Two doors.** The routing pages (environments, workspaces, integrations, automations) can change only their own
   sections, as before. `/settings` can change the security perimeter and the limits, with the admin token, and nothing
   else; agents, Profiles and intake rules are refused there.

## Consequences

- Granting `workflows: write` to a repository is a console action with a record, not a file edit.
- There is no second place to edit: the old "copy the file out, edit, copy it back" procedure no longer has an effect
  after the first start.
- A section that is built at start can differ from what is saved; `pendingRestart` makes the difference visible.
- The admin token is still the only authority. The audit log records what changed, not who.
