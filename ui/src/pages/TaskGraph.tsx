import type { Task } from "@overlord/core/domain";
import { layoutGraph, NODE } from "../taskGraph";

const LOOK: Record<Task["status"], { rail: string; label: string }> = {
  pending: { rail: "#b5b9bc", label: "Queued" },
  ready: { rail: "#b5b9bc", label: "Ready" },
  running: { rail: "#0f6b5c", label: "Running" },
  done: { rail: "#8a9096", label: "Done" },
  failed: { rail: "#b8402f", label: "Failed" },
  conflict: { rail: "#b8402f", label: "Conflict" },
  skipped: { rail: "#b5b9bc", label: "Skipped" },
};

/** The Tasks of a plan as boxes joined by the order they wait for each other; the box colour says how each is doing. */
export function TaskGraph({
  tasks,
  busy,
  onRetry,
  durations,
}: {
  tasks: readonly Task[];
  /** How long each Task's executions took, by Task id. */
  durations?: ReadonlyMap<string, string>;
  busy: boolean;
  onRetry: (id: string) => void;
}) {
  const graph = layoutGraph(tasks);
  const taskOf = new Map(tasks.map((task) => [task.id, task]));
  return (
    <div className="task-graph">
      <div className="task-graph-canvas" style={{ width: graph.width, height: graph.height }}>
        {graph.edges.flatMap((edge) =>
          edge.segments.map((segment, index) => (
            <span
              key={`${edge.from}-${edge.to}-${index}`}
              className="task-edge"
              aria-hidden="true"
              style={segment}
            />
          )),
        )}
        {graph.nodes.map((node) => {
          const task = taskOf.get(node.id);
          if (!task) return null;
          const look = LOOK[task.status];
          const failed = task.status === "failed" || task.status === "conflict";
          return (
            <div
              key={node.id}
              className="task-node"
              style={{ left: node.x, top: node.y, width: NODE.w, height: NODE.h }}
            >
              <span className="task-rail" style={{ background: look.rail }} aria-hidden="true" />
              <strong title={task.outcome}>{task.title}</strong>
              <small className="mono">{task.agentRef?.id ?? "coordinator"}</small>
              <span className="task-state">
                <span className="task-dot" style={{ background: look.rail }} aria-hidden="true" />
                {look.label}
                {durations?.has(task.id) && ` · ${durations.get(task.id)}`}
                {task.flags.includes("maybe_stale") && " · may be stale"}
                {failed && (
                  <button
                    className="text-button"
                    disabled={busy}
                    onClick={() => onRetry(task.id)}
                    aria-label={`Retry ${task.title}`}
                  >
                    Retry
                  </button>
                )}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
