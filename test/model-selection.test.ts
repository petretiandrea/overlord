import assert from "node:assert/strict";
import test from "node:test";
import { resolveAgentSelection } from "@overlord/core";

test("selection precedence: Linear, recipe, provider default", () => {
  const recipe = {
    type: "codex" as const,
    executable: "codex",
    model: "recipe-model",
    effort: "high",
  };
  assert.deepEqual(resolveAgentSelection(recipe, null), recipe);
  assert.deepEqual(resolveAgentSelection(recipe, { provider: "codex", model: "label-model" }), {
    ...recipe,
    model: "label-model",
  });
  assert.deepEqual(
    resolveAgentSelection(recipe, { provider: "codex", model: "default", effort: "default" }),
    { ...recipe, model: undefined, effort: undefined },
  );
  assert.throws(
    () => resolveAgentSelection({ type: "acp", command: "agent", args: [] }, { provider: "codex" }),
    /cannot override ACP recipe/,
  );
});
