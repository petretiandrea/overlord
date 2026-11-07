import { mcpToolName, type TaskEvent, type TaskStatus } from "@overlord/core";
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
  "container.skills": "Skill Agente disponibili nel container",
  "container.resume": "Ripresa container esistente",
  "container.config.ready": "Configurazione Dev Container pronta",
  "container.up": "Creazione container e installazione dipendenze",
  "container.ready": "Container pronto",
  "environment.ready": "Ambiente pronto per Agente",
  "agent.start": "Avvio Agente",
  "agent.ready": "Agente ha terminato",
  "checks.start": "Esecuzione verifiche progetto",
  "checks.ready": "Verifiche progetto completate",
};

export function agentActivity(event: unknown): LinearActivity | null {
  let data: Record<string, unknown>;
  try {
    const parsed = typeof event === "string" ? (JSON.parse(event) as unknown) : event;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    data = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  if (data.type === "turn.started") return { type: "thought", body: "Agente analizza il task" };
  if (data.type === "session.restarted")
    return { type: "thought", body: "Sessione Agente scaduta; riavvio dal task iniziale" };
  if (data.type !== "item.started" && data.type !== "item.completed") return null;
  const item = data.item;
  if (!item || typeof item !== "object" || Array.isArray(item)) return null;
  const detail = item as Record<string, unknown>;
  if (detail.type === "file_change" && data.type === "item.completed") {
    const count = Array.isArray(detail.changes) ? detail.changes.length : 0;
    return {
      type: "action",
      body: count ? `Agente modifica ${count} file` : "Agente modifica file",
    };
  }
  if (detail.type === "mcp_tool_call" && data.type === "item.started") {
    const name = mcpToolName(detail);
    return { type: "action", body: name ? `Agente usa ${name}` : "Agente usa uno strumento" };
  }
  if (detail.type === "web_search" && data.type === "item.started")
    return { type: "action", body: "Agente cerca sul web" };
  if (detail.type !== "command_execution") return null;
  if (data.type === "item.completed") {
    if (typeof detail.exit_code === "number" && detail.exit_code !== 0)
      return {
        type: "thought",
        body: `Agente esamina un comando non riuscito (exit ${detail.exit_code})`,
        throttle: true,
      };
    return null;
  }
  const command = typeof detail.command === "string" ? detail.command : "";
  if (/\bgh\s+pr\s+create\b/.test(command))
    return { type: "action", body: "Agente apre pull request" };
  if (/\bgh\s+pr\s+edit\b/.test(command))
    return { type: "action", body: "Agente aggiorna pull request" };
  if (/\bgit\s+push\b/.test(command)) return { type: "action", body: "Agente pubblica branch" };
  if (/\bgit\s+commit\b/.test(command)) return { type: "action", body: "Agente crea commit" };
  if (/\b(?:npm|pnpm|yarn|bun|go|uv|pytest)\s+(?:run\s+)?(?:test|check|lint|build)\b/.test(command))
    return { type: "action", body: "Agente esegue verifiche" };
  return { type: "action", body: "Agente esegue comando", throttle: true };
}

function lifecycleType(status: TaskStatus): LinearActivityType {
  if (status === "failed") return "error";
  if (status === "completed" || status === "cancelled") return "response";
  return "thought";
}

export function activityForEvent(
  event: TaskEvent,
  taskStatus: TaskStatus,
  followUp = false,
): LinearActivity | null {
  if (event.type === "agent.event") return agentActivity(event.body);
  if (event.type === "artifact.pr") return null;
  if (event.type === "run.progress") {
    if (event.body.startsWith("container.provisioning:")) {
      const seconds = Number(event.body.slice("container.provisioning:".length));
      return Number.isFinite(seconds)
        ? { type: "thought", body: `Ambiente in preparazione da ${seconds}s` }
        : null;
    }
    if (followUp)
      return event.body === "agent.start"
        ? { type: "thought", body: "Ripresa conversazione Agente" }
        : null;
    const body = stages[event.body];
    return body ? { type: "thought", body } : null;
  }
  if (event.type === "run.started")
    return followUp ? null : { type: "thought", body: "Task avviato" };
  if (event.type === "workspace.cleaning")
    return { type: "thought", body: "Arresto container e rimozione worktree" };
  if (event.type === "workspace.archived")
    return { type: lifecycleType(taskStatus), body: "Workspace archiviato; branch conservato" };
  if (event.type === "runtime.ready")
    return followUp ? null : { type: "thought", body: "Dev Container pronto" };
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
