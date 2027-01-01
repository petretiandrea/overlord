# 0036 Old history, images and caches are pruned on request

Status: accepted. Completes [0025](0025-rilascio-del-workspace.md), which covers workspaces.

## Context

Traces, execution outputs, event payloads, processed webhooks, environment records and audit rows were never
removed. An unreachable backend added an audit row every minute. A changed blueprint left its old image and cache
volume on the Docker daemon.

## Decision

1. **One setting, off until asked:** `dataRetention.enabled`, with `afterMs` (default 30 days, at least 1). What it
   deletes does not come back. One pass an hour, read at each pass (ADR 0023).
2. **Of a Work closed longer than `afterMs`** it deletes trace spans, execution outputs except the last successful
   one, terminated environments with their allocations, environment audit rows and event payloads. Audit rows of no
   Work and payloads of events of no Work age on their own date.
3. **What stays:** Works, inputs, plans, execution rows (usage and quality reports read them), inbound events and
   outbox actions (they refuse duplicates), settings audit.
4. **Processed Linear webhooks** keep their row, delivery id and body hash, and lose the payload: a replay is still
   refused.
5. **Images and caches:** a backend with an image port may implement `prune`. Docker (local, worker, SSH) removes
   `overlord-blueprint:*` images that neither a configured environment nor an open Work uses, each with this
   installation's cache volume. Nothing is forced. Kubernetes has neither: the kubelet collects images and `/cache`
   is an `emptyDir`.
6. **A failure is audited when it starts**, not at every reconciliation. This does not depend on the setting.

## Consequences

- SQLite reuses the freed pages: the files stop growing but do not shrink without a `VACUUM`.
- A Work reopened after `afterMs` continues from its inputs and last answer only.
- Installations sharing one Docker daemon may remove each other's unused blueprint images, which are then rebuilt.
- Not covered: the cache volume of an image that was removed by hand, the bundled base image and Docker's build
  cache.
