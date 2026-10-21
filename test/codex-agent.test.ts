import assert from "node:assert/strict";
import test from "node:test";
import type { EnvironmentSession } from "@overlord/core";
import { runCodexTurn } from "@overlord/codex";

test("Codex turn failure remains a failed run even when process exits zero", async () => {
  const session: EnvironmentSession = {
    run: async (args, options) => {
      if (args.includes("login")) return { exitCode: 0, output: "Logged in using ChatGPT" };
      if (args.includes("exec")) {
        options?.onLine?.("null");
        options?.onLine?.('{"type":"turn.failed","error":{"message":"Model unavailable"}}');
      }
      return { exitCode: 0, output: "" };
    },
  };

  await assert.rejects(
    () => runCodexTurn(session, "codex", "Do work", () => {}, new AbortController().signal),
    /Model unavailable/,
  );
});
