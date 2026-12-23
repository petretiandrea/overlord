# Trying the software factory on a real Work

A checklist for the first real runs of the design v3 work (Tasks, autonomy per step, Profiles, registry,
feedback). Everything below was built and tested with fake runtimes and backends only: nothing has run with a real
Codex or Claude login, real Linear or GitHub, Compose or kind. This is the first time it does.

Do it after the stacked PRs are merged and released, and the chart is updated in the infrastructure repository.

## Before the first Work

1. **Config files.** The strict schema refuses to start with any of these in `orchestration.json`:
   `bindings`, `execution.requirePlanApproval`, `execution.requireVerification`, `execution.playbooks`.
   Remove them first. (Playbooks become registry skills with a `match`; verification becomes the Profile's
   `requireVerification`.)
2. **A Profile** (Rules page): coordinator agent, allowed agents, default environment, autonomy per step. For the
   first run keep the defaults (`plan: approve`, everything else `auto`) and add your Linear user id under
   approvers. Set `maxParallelTasks` to 2 and, to see reminders quickly, `reminderAfterMs` to a few minutes.
3. **An intake rule** that sends a test source (a Linear project or label, or just the console) to that Profile.
4. **Registry** (Registry page): import at least the agents the Profile allows; activate them. Import one skill with a
   `match` to see a playbook appear.
5. **Logins and the repository**: Codex or Claude login done, GitHub App installed on a scratch repository.

## What to try, in order

1. **A small Work from the console** on the scratch repository ("add a README line"). Watch the Work page:
   - the agent proposes requirements; with `requirements: auto` nothing waits;
   - it writes a plan; the Tasks panel shows it and **waits for your approval** (`plan: approve`);
   - after Approve, the Task runs in its own environment and worktree, the PR is opened.
   Check `GET /work/:id/plan` and `GET /work/:id/decisions` match what the page shows.
2. **Requirements gate.** Set `requirements: approve` on the Profile, start another Work. The set waits: edit one,
   waive one, approve. Editing a requirement after approval should ask again and flag its Tasks "maybe stale".
3. **Two independent Tasks.** Ask for two changes in different files. With `maxParallelTasks: 2` both should run at
   once, then be merged into the Work's branch one at a time; the PR has both.
4. **A conflict.** Ask for two changes to the same lines. The second Task should end in `conflict` and the Work in
   needs attention. Press **Retry** on it: it should run again, not resolve the conflict by itself.
5. **Linear.** Start a Work from a Linear issue. With the plan waiting, write `/approve` in the agent session as
   yourself, then as someone not listed. First thing to look at: **does the actor id arrive in the webhook?** If you
   are refused as yourself, the id is missing or has another shape, and nobody can approve from Linear (it fails
   closed). Send me the logged payload shape.
6. **Publish gate.** Set `publish: approve`; the Work should offer "Approve publishing" right away, and a push or PR
   before it should be refused with the reason.
7. **PR feedback.** On the opened PR, comment as a member and as an outsider (or let a check fail). Only the trusted
   sender should create a correction Task; the cap is the Profile's `maxFeedbackCorrections`.
8. **Reminders.** Leave a plan waiting past `reminderAfterMs`; one reminder should appear as a comment, not a flood.

## What to note, and send back

- Anything the page shows that the API contradicts, and any buttons that do nothing (the new console parts have
  only been type-checked and built, never opened in a browser).
- Controller log lines for each Task start, integration, retry and decision.
- For every surprise: the Work id, the step you were on, and what you expected.

Do not restart the controller while executions are active.
