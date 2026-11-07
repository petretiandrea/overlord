import type { AgentSelection, Recipe } from "./types.js";

/** Linear selection overrides recipe; `default` restores provider defaults. */
export function resolveAgentSelection(
  agent: Recipe["agent"],
  selection: AgentSelection | null,
): Recipe["agent"] {
  if (!selection) return agent;
  if (agent.type !== selection.provider)
    throw new Error("Agent selection provider does not match recipe");
  return {
    ...agent,
    model: selection.model === "default" ? undefined : (selection.model ?? agent.model),
    effort: selection.effort === "default" ? undefined : (selection.effort ?? agent.effort),
  };
}
