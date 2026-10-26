import type { TaskEvent, TaskStatus } from "@overlord/core";
import type { LinearActivityType } from "./client.js";

export interface LinearActivity {
  type: LinearActivityType;
  body: string;
  throttle?: boolean;
}

const stages: Record<string, string> = {
  "repository.prepare": "Preparazione Workspace",
  "repository.clone": "Clonazione repository Git condiviso",
  "repository.fetch": "Aggiornamento ref Git",
  "workspace.create": "Creazione worktree e branch dedicati",
  "workspace.reuse": "Riuso Workspace esistente",
  "repository.ready": "Worktree pronto",
  "recipe.ready": "Configurazione ambiente verificata",
  "environment.start": "Avvio Dev Container",
  "container.credentials": "Preparazione credenziali container",
  "container.skills": "Skill Codex disponibili nel container",
  "container.resume": "Ripresa container esistente",
  "container.config.ready": "Configurazione Dev Container pronta",
  "container.up": "Creazione container e installazione dipendenze",
  "container.ready": "Container pronto",
  "environment.ready": "Ambiente pronto per Codex",
  "agent.start": "Avvio Codex",
  "agent.ready": "Codex ha terminato",
  "checks.start": "Esecuzione verifiche progetto",
  "checks.ready": "Verifiche progetto completate",
};

function agentActivity(body: string): LinearActivity | null {
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(body) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (data.type === "turn.started") return { type: "thought", body: "Codex analizza il task" };
  if (data.type === "session.restarted")
    return { type: "thought", body: "Sessione Codex scaduta; riavvio dal task iniziale" };
  if (data.type !== "item.started" && data.type !== "item.completed") return null;
  const item = data.item;
  if (!item || typeof item !== "object" || Array.isArray(item)) return null;
  const detail = item as Record<string, unknown>;
  if (detail.type === "file_change" && data.type === "item.completed") {
    const count = Array.isArray(detail.changes) ? detail.changes.length : 0;
    return { type: "action", body: count ? `Codex modifica ${count} file` : "Codex modifica file" };
  }
  if (detail.type !== "command_execution") return null;
  if (data.type === "item.completed") {
    if (typeof detail.exit_code === "number" && detail.exit_code !== 0)
      return {
        type: "thought",
        body: `Codex esamina un comando non riuscito (exit ${detail.exit_code})`,
        throttle: true,
      };
    return null;
  }
  const command = typeof detail.command === "string" ? detail.command : "";
  if (/\bgh\s+pr\s+create\b/.test(command))
    return { type: "action", body: "Codex apre pull request" };
  if (/\bgh\s+pr\s+edit\b/.test(command))
    return { type: "action", body: "Codex aggiorna pull request" };
  if (/\bgit\s+push\b/.test(command)) return { type: "action", body: "Codex pubblica branch" };
  if (/\bgit\s+commit\b/.test(command)) return { type: "action", body: "Codex crea commit" };
  if (/\b(?:npm|pnpm|yarn|bun|go|uv|pytest)\s+(?:run\s+)?(?:test|check|lint|build)\b/.test(command))
    return { type: "action", body: "Codex esegue verifiche" };
  return { type: "action", body: "Codex esegue comando", throttle: true };
}

function lifecycleType(status: TaskStatus): LinearActivityType {
  if (status === "failed") return "error";
  if (status === "completed" || status === "cancelled") return "response";
  return "thought";
}

export function activityForEvent(event: TaskEvent, taskStatus: TaskStatus): LinearActivity | null {
  if (event.type === "agent.event") return agentActivity(event.body);
  if (event.type === "artifact.pr") return null;
  if (event.type === "run.progress") {
    if (event.body.startsWith("container.provisioning:")) {
      const seconds = Number(event.body.slice("container.provisioning:".length));
      return Number.isFinite(seconds)
        ? { type: "thought", body: `Dev Container in preparazione da ${seconds}s` }
        : null;
    }
    const body = stages[event.body];
    return body ? { type: "thought", body } : null;
  }
  if (event.type === "run.started") return { type: "thought", body: "Task avviato" };
  if (event.type === "workspace.cleaning")
    return { type: "thought", body: "Arresto container e rimozione worktree" };
  if (event.type === "workspace.archived")
    return { type: lifecycleType(taskStatus), body: "Workspace archiviato; branch conservato" };
  if (event.type === "runtime.ready") return { type: "thought", body: "Dev Container pronto" };
  if (event.type === "runtime.suspended")
    return { type: "thought", body: "Dev Container sospeso per inattività" };
  if (event.type === "runtime.stopped")
    return { type: lifecycleType(taskStatus), body: "Dev Container fermato" };
  if (event.type === "run.warning") return { type: "thought", body: event.body };
  if (event.type === "run.completed") return { type: "response", body: event.body };
  if (event.type === "run.failed") return { type: "error", body: event.body };
  if (event.type.endsWith(".failed") || event.type === "runtime.unverified")
    return { type: "error", body: event.body || event.type };
  return null;
}
