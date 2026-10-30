import { spawn } from "node:child_process";
import { codexCommand } from "./command.js";

/** Query Codex's picker catalog without starting an agent turn. */
export function listCodexModels(codexHome: string): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const [bin, args] = codexCommand(["app-server"]);
    const child = spawn(bin, args, {
      env: { ...process.env, CODEX_HOME: codexHome },
      stdio: ["pipe", "pipe", "ignore"],
    });
    let buffer = "";
    let done = false;
    const timer = setTimeout(() => finish(new Error("Codex model catalog timed out")), 10_000);
    const send = (message: unknown) => child.stdin.write(`${JSON.stringify(message)}\n`);
    const finish = (error?: Error, models?: string[]) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.kill();
      if (error) reject(error);
      else resolve(models ?? []);
    };

    child.on("error", () => finish(new Error("Codex app-server unavailable")));
    child.on("exit", () => finish(new Error("Codex app-server exited before model list")));
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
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
          const data =
            "result" in response &&
            response.result &&
            typeof response.result === "object" &&
            "data" in response.result
              ? response.result.data
              : null;
          if (!Array.isArray(data))
            return finish(new Error("Codex model/list returned invalid data"));
          const models = data.map((item: unknown) =>
            item && typeof item === "object" && "model" in item ? item.model : null,
          );
          if (
            !models.every(
              (model) => typeof model === "string" && /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(model),
            )
          )
            return finish(new Error("Codex model/list returned invalid model"));
          return finish(undefined, models as string[]);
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
