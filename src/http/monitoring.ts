import { timingSafeEqual } from "node:crypto";
import express from "express";
import type {
  ExecutionRepository,
  InboxRepository,
  OutboxRepository,
  WorkRepository,
} from "@overlord/core/application";
import type { HttpExtension } from "@overlord/provider";

/** Without a successful scheduler tick for this long the engine counts as stuck (it ticks twice a second). */
export const STUCK_AFTER_MS = 60_000;

export interface MonitoringDeps {
  stores: {
    executions: Pick<ExecutionRepository, "countExecutionsByStatus">;
    inbox: Pick<InboxRepository, "countUnroutableEvents">;
    works: Pick<WorkRepository, "countWorks">;
    outbox: Pick<OutboxRepository, "countOutboxByStatus">;
  };
  scheduler: { tickHealth(): { staleForMs: number | null; failures: number } };
  reconciliation(): { staleForMs: number | null; errors: number };
  /** Problems the preflight of each backend found when it last ran. */
  backends(): { key: string; problems: number }[];
  /** Whether each runtime an enabled agent uses can authenticate. */
  logins(): Promise<{ runtime: string; ready: boolean }[]>;
  /** Any of these opens /metrics. */
  tokens: (string | undefined)[];
}

interface Sample {
  labels?: Record<string, string>;
  value: number;
}
interface Metric {
  name: string;
  help: string;
  type: "gauge" | "counter";
  samples: Sample[];
}

const seconds = (ms: number) => Math.round(ms) / 1000;
const escapeLabel = (value: string) =>
  value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");

/** Prometheus text exposition format; a metric without samples is left out. */
function exposition(metrics: Metric[]): string {
  return metrics
    .filter((metric) => metric.samples.length)
    .map(
      ({ name, help, type, samples }) =>
        `# HELP ${name} ${help}\n# TYPE ${name} ${type}\n` +
        samples
          .map(({ labels, value }) => {
            const set = Object.entries(labels ?? {})
              .map(([key, label]) => `${key}="${escapeLabel(label)}"`)
              .join(",");
            return `${name}${set ? `{${set}}` : ""} ${value}\n`;
          })
          .join(""),
    )
    .join("");
}

function opens(tokens: (string | undefined)[], authorization = ""): boolean {
  const provided = Buffer.from(authorization.replace(/^Bearer /i, ""));
  return tokens.some((token) => {
    const expected = Buffer.from(token ?? "");
    return (
      expected.length > 0 &&
      provided.length === expected.length &&
      timingSafeEqual(provided, expected)
    );
  });
}

/** What tells whether the engine is working: the counters of /health and the Prometheus /metrics. */
export function monitoringHttp(deps: MonitoringDeps): HttpExtension {
  const { executions, inbox, works, outbox } = deps.stores;

  const metrics = async (): Promise<Metric[]> => {
    const tick = deps.scheduler.tickHealth();
    const reconciliation = deps.reconciliation();
    const gauge = (name: string, help: string, samples: Sample[]): Metric => ({
      name,
      help,
      type: "gauge",
      samples,
    });
    const age = (staleForMs: number | null) =>
      staleForMs === null ? [] : [{ value: seconds(staleForMs) }];
    const byStatus = <Status extends string>(
      statuses: readonly Status[],
      count: (status: Status) => number,
    ) => statuses.map((status) => ({ labels: { status }, value: count(status) }));
    return [
      gauge(
        "overlord_scheduler_last_successful_tick_age_seconds",
        "Time since the scheduler last completed a tick.",
        age(tick.staleForMs),
      ),
      {
        name: "overlord_scheduler_tick_failures_total",
        help: "Failures met by scheduler ticks, including those of a single record.",
        type: "counter",
        samples: [{ value: tick.failures }],
      },
      gauge(
        "overlord_reconcile_last_completed_age_seconds",
        "Time since an environment reconciliation last ran to the end.",
        age(reconciliation.staleForMs),
      ),
      gauge("overlord_reconcile_errors", "Environments the last reconciliation could not settle.", [
        { value: reconciliation.errors },
      ]),
      gauge(
        "overlord_backend_preflight_problems",
        "Problems found by the last preflight of an execution backend.",
        deps.backends().map(({ key, problems }) => ({
          labels: { backend: key },
          value: problems,
        })),
      ),
      gauge(
        "overlord_runtime_login_ready",
        "1 when the login of a runtime used by an enabled agent can authenticate.",
        (await deps.logins()).map(({ runtime, ready }) => ({
          labels: { runtime },
          value: ready ? 1 : 0,
        })),
      ),
      gauge(
        "overlord_executions",
        "Executions that are waiting or in progress.",
        byStatus(["queued", "provisioning", "running"], (status) =>
          executions.countExecutionsByStatus(status),
        ),
      ),
      gauge(
        "overlord_works",
        "Works that stopped and wait for the owner.",
        byStatus(["needs_attention", "failed"], (status) => works.countWorks([status])),
      ),
      gauge(
        "overlord_outbox_actions",
        "External actions not delivered.",
        byStatus(["pending", "failed", "needs_attention"], (status) =>
          outbox.countOutboxByStatus(status),
        ),
      ),
      gauge("overlord_unroutable_events", "Inbound events no rule could route.", [
        { value: inbox.countUnroutableEvents() },
      ]),
    ];
  };

  const publicRouter = express.Router();
  publicRouter.get("/metrics", async (request, response) => {
    if (!opens(deps.tokens, request.headers.authorization)) {
      response.status(401).json({ error: "Unauthorized" });
      return;
    }
    response.type("text/plain; version=0.0.4").send(exposition(await metrics()));
  });

  return {
    publicRouter,
    healthy: () => (deps.scheduler.tickHealth().staleForMs ?? 0) <= STUCK_AFTER_MS,
    // /health is public: numbers only, no names of runtimes or backends.
    health: async () => {
      const tick = deps.scheduler.tickHealth();
      return {
        queued: executions.countExecutionsByStatus("queued"),
        provisioning: executions.countExecutionsByStatus("provisioning"),
        running: executions.countExecutionsByStatus("running"),
        unroutable: inbox.countUnroutableEvents(),
        ...(tick.staleForMs === null
          ? {}
          : { lastSuccessfulTickAgeSeconds: seconds(tick.staleForMs) }),
        worksNeedingAttention: works.countWorks(["needs_attention"]),
        outboxFailed:
          outbox.countOutboxByStatus("failed") + outbox.countOutboxByStatus("needs_attention"),
        reconcileErrors: deps.reconciliation().errors,
        backendProblems: deps.backends().reduce((total, backend) => total + backend.problems, 0),
        loginsMissing: (await deps.logins()).filter((login) => !login.ready).length,
      };
    },
    close: async () => {},
  };
}
