/** Small, bounded audit record. Never persist command arguments or tool output here. */
export interface AgentAction {
  kind: "command" | "files" | "tool" | "web" | "permission" | "session";
  phase: "started" | "completed" | "failed" | "denied";
  label: string;
  detail?: string;
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Codex MCP identifiers only; arguments and result content never enter action labels. */
export function mcpToolName(item: unknown): string | null {
  const value = object(item);
  const identifier = (part: unknown): part is string =>
    typeof part === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(part);
  return identifier(value.server) && identifier(value.tool)
    ? `${value.server}.${value.tool}`
    : null;
}

export function agentAction(event: unknown): AgentAction | null {
  const value = object(event);
  const type = value.type;
  if (type === "agent.permission")
    return {
      kind: "permission",
      phase: value.decision === "denied" ? "denied" : "completed",
      label: "Permesso strumento",
      detail: value.decision === "denied" ? "Negato" : "Consentito una volta",
    };
  if (type === "session.restarted")
    return { kind: "session", phase: "started", label: "Sessione agente riavviata" };

  if (type === "acp.session_update") {
    const update = object(value.update);
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update")
      return null;
    if (
      update.sessionUpdate === "tool_call_update" &&
      update.status !== "completed" &&
      update.status !== "failed"
    )
      return null;
    const phase =
      update.status === "failed"
        ? "failed"
        : update.status === "completed"
          ? "completed"
          : "started";
    return { kind: "tool", phase, label: "Strumento ACP" };
  }

  if (type !== "item.started" && type !== "item.completed") return null;
  const item = object(value.item);
  const phase =
    type === "item.started"
      ? "started"
      : item.status === "failed" || (typeof item.exit_code === "number" && item.exit_code !== 0)
        ? "failed"
        : "completed";
  if (item.type === "command_execution")
    return {
      kind: "command",
      phase,
      label: "Comando shell",
      ...(typeof item.exit_code === "number" ? { detail: `Exit ${item.exit_code}` } : {}),
    };
  if (item.type === "file_change")
    return {
      kind: "files",
      phase,
      label: "Modifica file",
      ...(Array.isArray(item.changes) ? { detail: `${item.changes.length} file` } : {}),
    };
  if (item.type === "mcp_tool_call") {
    const name = mcpToolName(item);
    return { kind: "tool", phase, label: name ? `Strumento ${name}` : "Strumento MCP" };
  }
  if (item.type === "web_search") return { kind: "web", phase, label: "Ricerca web" };
  return null;
}
