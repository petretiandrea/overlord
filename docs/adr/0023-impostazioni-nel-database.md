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
4. **Live or at restart, per setting.** Running components take `execution` from one provider, called at each use: it
   gives the settings as saved, and its result is never edited in place.
   - Live: all of `execution`, `workspaceRetention`, `outboundIntegrations` and `sshBackends`. Revoking an action or a
     credential binds the next use, also inside a running execution, which keeps the token it already holds. Nothing
     running is interrupted: a lower `maxConcurrent` only holds back new starts, `leaseMs` and `runTimeoutMs` stay as
     they were when the execution or delivery started, and a running environment keeps the network it was created with.
     Retention times are read at each pass, so a shorter one can archive or delete on the next. The publishers of
     `outboundIntegrations` are replaced when a change is saved.
   - `execution.enabled` off works like a drain: no execution starts, while running ones, deliveries and cleanup go on.
   - `sshBackends` adds and removes machines in the backend registry. A save is refused, and nothing changes, when the
     key variables are not in the controller's environment, when an alias points to another endpoint, or when it
     removes a machine that still has executions, environments or workspaces.
   - At restart: `backends`, which switches the local Docker and Kubernetes backends on or off. Changing it while
     running would be invasive and of no practical use. The console lists it as pending and offers a restart that is
     refused while any execution runs.
   - `environmentManagement` is only used to validate a write, so it never waits for a restart.
   - Each section is declared once, in `settingsSections`: its schema, whether it waits for a restart, and which
     console pages may change it. The pending list is read from that declaration.
   - Profiles and intake rules are sections with a schema too, although their store owns them. A Profile saved by an
     older release is read without the per-repository modes since refused, so it cannot stop the controller.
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
