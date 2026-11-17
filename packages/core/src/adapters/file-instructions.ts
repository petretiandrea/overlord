import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { ExecutionFailure } from "../domain/execution-policy.js";
import type { Work } from "../domain/orchestration.js";
import type { AgentInstructions } from "../application/scheduler.js";

/** Trusted administrator-owned instructions, never issue/repository text. */
export class FileAgentInstructions implements AgentInstructions {
  constructor(private readonly root: string) {}
  async load(work: Work, signal: AbortSignal): Promise<string> {
    return this.loadReference(work.route.agent.instructionsRef, signal);
  }
  async loadReference(reference: string, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    try {
      const root = await realpath(this.root);
      const target = await realpath(resolve(root, reference));
      const child = relative(root, target);
      if (!child || child.startsWith("..") || isAbsolute(child))
        throw new Error("Unsafe instructions path");
      const content = await readFile(target, { encoding: "utf8", signal });
      if (content.length > 12000) throw new Error("Instructions exceed budget");
      return content;
    } catch {
      throw new ExecutionFailure(
        "policy_denied",
        "Trusted agent instructions missing, outside root or above 12000 characters",
      );
    }
  }
}
