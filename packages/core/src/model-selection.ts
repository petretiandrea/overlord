import type { AgentSelection, Recipe } from "./types.js";

/** Linear selection overrides recipe; `default` restores provider defaults. */
export function resolveAgentSelection(
  agent: Recipe["agent"],
  selection: AgentSelection | null,
): Recipe["agent"] {
  if (!selection) return agent;
  if (agent.type !== "codex" || selection.provider !== "codex")
    throw new Error("Codex selection cannot override ACP recipe");
  return {
    ...agent,
    model: selection.model === "default" ? undefined : (selection.model ?? agent.model),
    effort: selection.effort === "default" ? undefined : (selection.effort ?? agent.effort),
  };
}
