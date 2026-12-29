import { useEffect, useState } from "react";
import type { ScheduledExecution, TaskPlan, TraceSpan } from "@overlord/core/domain";
import { api } from "../api";
import { Notice, Panel } from "../components";
import { buildTrace, duration, type TraceCluster, type TraceRow } from "../trace";

const LOOK = {
  ok: { mark: "✓", label: "Succeeded" },
  failed: { mark: "✕", label: "Failed" },
  running: { mark: "●", label: "Running" },
  canceled: { mark: "⊘", label: "Canceled" },
};
const REFRESH_MS = 2000;

/** The steps of each execution and how long they took, on a shared time axis. */
export function WorkTrace({
  workId,
  executions,
  live,
}: {
  workId: string;
  executions: readonly ScheduledExecution[];
  /** Something is still running or being delivered, so the steps keep changing. */
  live: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<{ spans: TraceSpan[]; titles: Map<string, string> }>();
  const [now, setNow] = useState(() => Date.now());
  const [error, setError] = useState("");
  // A change of an execution's status is new steps, also after the last refresh of a live run.
  const revision = executions.map((execution) => execution.status).join();
  useEffect(() => {
    if (!open) return;
    let current = true;
    const path = `/work/${encodeURIComponent(workId)}`;
    const load = () =>
      Promise.all([
        api<{ spans: TraceSpan[] }>(`${path}/trace`),
        api<{ plan: TaskPlan }>(`${path}/plan`).catch(() => null),
      ])
        .then(([trace, plan]) => {
          if (!current) return;
          setData({
            spans: trace.spans,
            titles: new Map(plan?.plan.tasks.map((task) => [task.id, task.title])),
          });
          setNow(Date.now());
          setError("");
        })
        .catch((failure: Error) => current && setError(failure.message));
    void load();
    const timer = live ? setInterval(() => void load(), REFRESH_MS) : undefined;
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [workId, open, live, revision]);
  return (
    <Panel
      title="Trace"
      action={
        <button className="text-button" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "Hide trace" : "Show trace"}
        </button>
      }
    >
      {!open && <p className="helper">The steps of each turn and how long they took.</p>}
      {open && error && <Notice tone="error">{error}</Notice>}
      {open && data && (
        <TraceView clusters={buildTrace(executions, data.spans, data.titles, now)} />
      )}
    </Panel>
  );
}

export function TraceView({ clusters }: { clusters: readonly TraceCluster[] }) {
  if (!clusters.length) return <p className="helper">No steps recorded yet.</p>;
  return (
    <div className="trace">
      {clusters.map((cluster) => (
        <section key={cluster.groups[0].execution.id}>
          <div className="trace-row trace-axis">
            <span>{new Date(cluster.start).toLocaleString("en-US")}</span>
            <span />
            <span className="trace-scale">
              <span>0</span>
              <span>{duration((cluster.end - cluster.start) / 2)}</span>
              <span>{duration(cluster.end - cluster.start)}</span>
            </span>
          </div>
          {cluster.groups.map((group) => (
            <details
              key={group.execution.id}
              open={
                group === clusters.at(-1)?.groups.at(-1) ||
                group.status !== "ok" ||
                group.rows.some((row) => row.status === "failed")
              }
            >
              <summary>
                <span className={`trace-mark trace-${group.status}`} aria-hidden="true">
                  {LOOK[group.status].mark}
                </span>
                <strong>{group.title}</strong>
                <span className="helper">
                  {LOOK[group.status].label} · {duration(group.ms)}
                </span>
              </summary>
              {group.rows.map((row) => (
                <Row key={row.id} row={row} cluster={cluster} depth={0} />
              ))}
            </details>
          ))}
        </section>
      ))}
    </div>
  );
}

function Row({ row, cluster, depth }: { row: TraceRow; cluster: TraceCluster; depth: number }) {
  const [open, setOpen] = useState(row.children.length <= 30);
  const span = Math.max(1, cluster.end - cluster.start);
  return (
    <>
      <div className="trace-row">
        <span className="trace-name" style={{ paddingLeft: `${depth * 1.1}rem` }}>
          {row.children.length ? (
            <button
              className="trace-toggle"
              aria-expanded={open}
              aria-label={`${open ? "Collapse" : "Expand"} ${row.name}`}
              onClick={() => setOpen(!open)}
            >
              {open ? "▾" : "▸"}
            </button>
          ) : (
            <span className="trace-toggle" />
          )}
          <span
            className={`trace-mark trace-${row.status}`}
            role="img"
            aria-label={LOOK[row.status].label}
          >
            {LOOK[row.status].mark}
          </span>
          <span className="trace-text" title={[row.name, row.detail].filter(Boolean).join(": ")}>
            {row.name}
            {row.detail && <code>{row.detail}</code>}
          </span>
        </span>
        <span className="trace-duration">{duration(row.ms)}</span>
        <span className="trace-track" aria-hidden="true">
          {row.start !== null && (
            <span
              className={`trace-bar trace-${row.status}`}
              style={{
                left: `${((row.start - cluster.start) / span) * 100}%`,
                width: `${(row.ms / span) * 100}%`,
              }}
            />
          )}
        </span>
      </div>
      {row.error && <p className="trace-error">{row.error}</p>}
      {open &&
        row.children.map((child) => (
          <Row key={child.id} row={child} cluster={cluster} depth={depth + 1} />
        ))}
    </>
  );
}
