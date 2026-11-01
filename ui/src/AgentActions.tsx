import { useState } from "react";
import { date } from "./api";
import { Empty } from "./components";

export interface ActionRecord {
  id: string | number;
  body: string;
  createdAt: string;
  taskId?: string | null;
  runId?: string | null;
}

interface Action {
  kind: "command" | "files" | "tool" | "web" | "permission" | "session";
  phase: "started" | "completed" | "failed" | "denied";
  label: string;
  detail?: string;
}

const kinds: Record<Action["kind"], string> = {
  command: "Comandi",
  files: "File",
  tool: "Strumenti",
  web: "Web",
  permission: "Permessi",
  session: "Sessione",
};

const phases: Record<Action["phase"], string> = {
  started: "Avviata",
  completed: "Completata",
  failed: "Fallita",
  denied: "Negata",
};

function parse(body: string): Action | null {
  try {
    const value: unknown = JSON.parse(body);
    if (!value || typeof value !== "object") return null;
    const action = value as Partial<Action>;
    if (!action.kind || !(action.kind in kinds) || !action.label || !action.phase) return null;
    return action as Action;
  } catch {
    return null;
  }
}

export function AgentActions({ records }: { records: ActionRecord[] }) {
  const [filter, setFilter] = useState<Action["kind"] | "all">("all");
  const actions = records
    .map((record) => ({ record, action: parse(record.body) }))
    .filter((entry): entry is { record: ActionRecord; action: Action } => entry.action !== null);
  const visible = actions.filter(({ action }) => filter === "all" || action.kind === filter);
  if (!actions.length)
    return (
      <Empty title="Nessuna azione" description="Comandi, file e strumenti appariranno qui." />
    );
  return (
    <div className="stack compact">
      <div className="action-filters" role="group" aria-label="Filtra azioni agente">
        <button className={filter === "all" ? "selected" : ""} onClick={() => setFilter("all")}>
          Tutte · {actions.length}
        </button>
        {(Object.keys(kinds) as Action["kind"][]).map((kind) => {
          const count = actions.filter((entry) => entry.action.kind === kind).length;
          return count ? (
            <button
              key={kind}
              className={filter === kind ? "selected" : ""}
              onClick={() => setFilter(kind)}
            >
              {kinds[kind]} · {count}
            </button>
          ) : null;
        })}
      </div>
      {visible.length ? (
        <ol className="action-list">
          {[...visible]
            .sort(
              (a, b) =>
                b.record.createdAt.localeCompare(a.record.createdAt) ||
                String(b.record.id).localeCompare(String(a.record.id)),
            )
            .map(({ record, action }) => (
              <li key={record.id}>
                <span className={`action-phase ${action.phase}`}>{phases[action.phase]}</span>
                <div>
                  <strong>{action.label}</strong>
                  {action.detail && <small>{action.detail}</small>}
                  {record.taskId && <small>Task {record.taskId.slice(0, 8)}</small>}
                </div>
                <time dateTime={record.createdAt}>{date(record.createdAt)}</time>
              </li>
            ))}
        </ol>
      ) : (
        <Empty title="Nessuna azione in filtro" description="Scegli altra categoria." />
      )}
    </div>
  );
}
