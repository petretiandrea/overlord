# Operations

What to watch, how to upgrade, and how to keep storage under control once Overlord is running.

## Health

| Endpoint          | Answers                                                                                           |
| ----------------- | ------------------------------------------------------------------------------------------------- |
| `GET /health/live` | 200 while the process serves HTTP. Use it for readiness, so the console stays reachable.         |
| `GET /health`     | 503 when no scheduler tick has succeeded for 60 seconds: the engine is stuck. Use it for liveness. |
| `GET /metrics`    | Prometheus metrics; needs the API token or `OVERLORD_METRICS_TOKEN`.                               |
| `GET /engine/status` | Queued, provisioning and running executions, and whether the engine is draining (admin token). |

`/health` also reports, as numbers only, what is worth an alert: unroutable requests, Works needing attention,
failed deliveries, environments the last reconciliation could not settle, backend problems and missing logins.
The console shows the same state in the sidebar and on the Board.

On Kubernetes the chart wires the probes this way and can add a ServiceMonitor and alert rules
([Kubernetes](install-kubernetes.md#health-metrics-and-alerts)).

## When something is stuck

| You see                                          | Look at                                                                                   |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| A Linear issue got no answer                     | Settings → Triggers, "Requests without a rule": no Intake rule matched. Fix the rule and reprocess. |
| A Work stays queued                              | `execution.enabled`, `maxConcurrent`, the Codex login lease (one Codex run at a time), and on Kubernetes whether the Pod fits (`kubectl -n <release>-agents get pods`). |
| A Work needs attention                           | The Work page says why: a failed or conflicting Task, the budget, a refused permission, an uncertain delivery. Fix the cause and press Retry. |
| "Cannot start" on a new Work                     | The environment's readiness check (Settings → Environments → Environment check): definition, logins, image, GitHub. |
| The agent cannot push or open a PR               | Settings → Security: the GitHub permissions, and whether the App has them on GitHub ([Security](security.md#agent-github-access)). |
| A pushed workflow file is refused                | `workflows: write` for that repository, in Settings → Security and on the GitHub App.     |
| Kubernetes Work waits for storage                | Free space from closed Works (below), or the ResourceQuota.                               |

The controller log has one line per Task start, retry, decision and delivery. `GET /work/{id}` and
`GET /work/{id}/plan` return what the Work page shows.

## Upgrades

Every release publishes the controller image, the agent image (and its toolchain variants) and the Helm chart.
Upgrades keep data: databases change only through new migration steps, and settings stay in the database.

- **Drain first.** On SIGTERM the controller starts no new execution and waits up to
  `OVERLORD_SHUTDOWN_DRAIN_SECONDS` (chart: `upgrade.drainTimeout`) for the running ones, while still answering
  agents, webhooks and the console. Past the timeout the remaining executions are interrupted.
- **By hand:** `POST /engine/drain`, wait until `GET /engine/status` shows no active execution, upgrade, and the
  new controller starts where the old one stopped. `POST /engine/resume` cancels a drain.
- **Compose:** `node deploy/release.mjs` builds, drains, swaps the image and checks `/health`, restoring the previous
  image on failure ([Docker Compose](install-compose.md#safe-release)).
- **Kubernetes:** `helm upgrade` with a `--timeout` longer than `upgrade.drainTimeout`
  ([Kubernetes](install-kubernetes.md#upgrade-with-drain)). With GitOps, bump the chart version in your
  infrastructure repository.
- **Agent image.** Environments on the agent image follow the controller's release on Kubernetes; a Work already
  open gets the new image on its next Pod.

Never restart the controller while executions are active unless you accept that they are interrupted, and never run
`docker compose down -v`: it deletes the data and the logins.

## Storage

Each Work keeps its files until it is closed, so storage grows with open Works. Three mechanisms keep it bounded:

### Closing forgotten Works

A Work waiting for its owner longer than `execution.closeWaitingAfterMs` (7 days) is completed. A new message
reopens it.

### Workspace retention

With `workspaceRetention.enabled`, a closed Work's Workspace is archived after `archiveAfterMs` (2 days) and its
storage released after `releaseAfterMs` (7 days); on Kubernetes that deletes the PVC. A Work reopened after that
starts from empty files: its repositories are cloned again ([ADR 0025](../adr/0025-rilascio-del-workspace.md)).

To free space now, Settings → Repositories → Work Files has **Free space** on each closed Work and **Free space of
all closed Works**.

### Data retention

With `dataRetention.enabled`, history older than `afterMs` (30 days), blueprint images no environment uses and
unused cache volumes are deleted. What it deletes does not come back
([ADR 0036](../adr/0036-retention-dei-dati.md)).

## Backups

Back up the data directory (the Compose volume `overlord_data`, or the controller PVC on Kubernetes). It holds the
databases, the settings and the logins. Stop or drain the controller first, or copy the SQLite files with a tool that
takes a consistent snapshot. Workspaces of running Works can be rebuilt from their repositories and are not needed
for a restore.
