# 0032 A Work waiting with no reply for a week is completed

Status: accepted. Completes [0025](0025-rilascio-del-workspace.md).

## Context

Retention frees a workspace only after its Work is closed (ADR 0025). Every turn that ends without a failure leaves
the Work `waiting` for its owner, and most owners never close it: the issue is done, or forgotten. On the first
cluster ten such Works held all ten workspace volumes and every new Work waited for storage.

## Decision

1. A Work that stays `waiting` for `execution.closeWaitingAfterMs` (default 7 days) is completed, as if the owner
   had closed it. Waiting is measured from the latest of its creation, its last input and its last execution.
2. A Work with a running or queued execution, or a delivery still pending, is never closed this way.
3. `0` turns it off. The setting is editable in the console.
4. The tracker is not touched: Overlord does not move the issue to Done. A new message in the same conversation
   reopens the Work, as for any closed Work.

## Consequences

- A forgotten Work frees its workspace about `closeWaitingAfterMs + releaseAfterMs` after its last activity.
- A Work reopened after its workspace was released starts from an empty workspace: its repositories are cloned
  again, and its runtime session (ADR 0031) is gone, so the conversation is rebuilt from Overlord's history.
