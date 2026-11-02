import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { EnvironmentSession } from "@overlord/core";
import { codexCommand } from "./command.js";

export interface CodexModel {
  id: string;
  efforts: string[];
  defaultEffort: string | null;
  isDefault: boolean;
}

function parseCatalog(data: unknown): CodexModel[] {
  if (!Array.isArray(data)) throw new Error("Codex model/list returned invalid data");
  return data.map((item: unknown) => {
    if (!item || typeof item !== "object")
      throw new Error("Codex model/list returned invalid model");
    const value = item as Record<string, unknown>;
    if (typeof value.model !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value.model))
      throw new Error("Codex model/list returned invalid model");
    const efforts = Array.isArray(value.supportedReasoningEfforts)
      ? value.supportedReasoningEfforts.map((option: unknown) => {
          if (
            !option ||
            typeof option !== "object" ||
            !("reasoningEffort" in option) ||
            typeof option.reasoningEffort !== "string"
          )
            throw new Error("Codex model/list returned invalid effort");
          return option.reasoningEffort;
        })
      : [];
    return {
      id: value.model,
      efforts,
      defaultEffort:
        typeof value.defaultReasoningEffort === "string" ? value.defaultReasoningEffort : null,
      isDefault: value.isDefault === true,
    };
  });
}

function queryCatalog(
  open: () => ChildProcessWithoutNullStreams,
  signal?: AbortSignal,
): Promise<CodexModel[]> {
  return new Promise((resolve, reject) => {
    const child = open();
    let buffer = "";
    let done = false;
    const timer = setTimeout(() => finish(new Error("Codex model catalog timed out")), 30_000);
    const abort = () => finish(new Error("Codex model catalog cancelled"));
    const finish = (error?: Error, models?: CodexModel[]) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      child.kill();
      if (error) reject(error);
      else resolve(models ?? []);
    };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) return abort();
    const send = (message: unknown) => child.stdin.write(`${JSON.stringify(message)}\n`);
    child.on("error", () => finish(new Error("Codex app-server unavailable")));
    child.on("exit", () => finish(new Error("Codex app-server exited before model list")));
    child.stdin.on("error", () => finish(new Error("Codex app-server input failed")));
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      if (buffer.length > 1024 * 1024)
        return finish(new Error("Codex model catalog exceeds 1 MiB"));
      let end: number;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        let response: unknown;
        try {
          response = JSON.parse(line);
        } catch {
          continue;
        }
        if (!response || typeof response !== "object" || !("id" in response)) continue;
        if (response.id === 1) {
          if ("error" in response)
            return finish(new Error("Codex app-server initialization failed"));
          send({ method: "initialized", params: {} });
          send({ id: 2, method: "model/list", params: { limit: 100, includeHidden: false } });
        } else if (response.id === 2) {
          if ("error" in response) return finish(new Error("Codex model/list failed"));
          try {
            const result = "result" in response ? response.result : null;
            const data =
              result && typeof result === "object" && "data" in result ? result.data : null;
            return finish(undefined, parseCatalog(data));
          } catch (error) {
            return finish(error as Error);
          }
        }
      }
    });
    send({
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: "overlord", title: "Overlord", version: "0.1.0" } },
    });
  });
}

/** Host catalog supplies Linear choices; runtime catalog validates each run. */
export function listCodexModelCatalog(codexHome: string): Promise<CodexModel[]> {
  return queryCatalog(() => {
    const [bin, args] = codexCommand(["app-server"]);
    return spawn(bin, args, {
      env: { ...process.env, CODEX_HOME: codexHome },
      stdio: ["pipe", "pipe", "pipe"],
    });
  });
}

export async function listCodexModels(codexHome: string): Promise<string[]> {
  return (await listCodexModelCatalog(codexHome)).map((model) => model.id);
}

export function listRuntimeCodexModels(
  session: EnvironmentSession,
  executable: string,
  signal: AbortSignal,
): Promise<CodexModel[]> {
  if (!session.open) throw new Error("Runtime does not support Codex model discovery");
  return queryCatalog(() => session.open!([executable, "app-server"], signal), signal);
}

export function resolveCodexModel(
  catalog: CodexModel[],
  model?: string,
  effort?: string,
): { model: string | null; effort: string | null } {
  const selected = model
    ? catalog.find((entry) => entry.id === model)
    : catalog.find((entry) => entry.isDefault);
  if (model && !selected) throw new Error(`Codex model unavailable in runtime: ${model}`);
  if (effort && !selected)
    throw new Error("Codex default model unavailable; cannot validate effort");
  if (effort && !selected!.efforts.includes(effort))
    throw new Error(`Codex model ${selected!.id} does not support effort ${effort}`);
  return { model: selected?.id ?? null, effort: effort ?? selected?.defaultEffort ?? null };
}
