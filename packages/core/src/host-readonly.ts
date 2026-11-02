import { resolve } from "node:path";
import { spawn } from "node:child_process";
import { checked, run } from "./process.js";
import type { ExecutionEnvironment, EnvironmentSession } from "./environment.js";
import type { Recipe } from "./types.js";

/** Explicit opt-in for read-only Codex turns on trusted host repositories. */
export class HostReadOnlyEnvironment implements ExecutionEnvironment {
  constructor(private readonly credentials: { prepare(): Promise<{ source: string }> }) {}

  async inspect(): Promise<null> {
    return null;
  }

  async start(
    workspace: string,
    config: Recipe["environment"],
    signal: AbortSignal,
  ): Promise<EnvironmentSession> {
    if (config.type !== "host-readonly") throw new Error(`Unsupported environment: ${config.type}`);
    if (process.env.OVERLORD_ALLOW_HOST_READONLY !== "1")
      throw new Error("Host read-only execution requires OVERLORD_ALLOW_HOST_READONLY=1");
    signal.throwIfAborted();
    const codexHome = (await this.credentials.prepare()).source;
    const executable =
      process.platform === "win32"
        ? (await checked("where.exe", ["codex.ps1"], { signal })).output.trim().split(/\r?\n/)[0]
        : "codex";
    const env: NodeJS.ProcessEnv = Object.fromEntries(
      Object.entries(process.env).filter(
        ([name]) =>
          !/(?:TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY|CREDENTIAL)|^(?:GIT_CONFIG_|GIT_ASKPASS|GH_|GITHUB_|LINEAR_)/i.test(
            name,
          ),
      ),
    );
    env.CODEX_HOME = codexHome;
    env.GIT_TERMINAL_PROMPT = "0";
    const cwd = resolve(workspace);
    return {
      resource: { provider: "host-readonly", id: cwd },
      sandbox: "read-only",
      open: (args, openSignal) => {
        if (args.length !== 2 || args[0] !== "codex" || args[1] !== "app-server")
          throw new Error("Host read-only runtime permits Codex app-server discovery only");
        const command = process.platform === "win32" ? "powershell.exe" : executable;
        const commandArgs =
          process.platform === "win32"
            ? ["-NoProfile", "-File", executable, "app-server"]
            : ["app-server"];
        return spawn(command, commandArgs, {
          cwd,
          env,
          signal: openSignal,
          stdio: ["pipe", "pipe", "pipe"],
        });
      },
      run: (args, options = {}) => {
        if (args[0] !== "codex" || !["--version", "login", "exec"].includes(args[1] ?? ""))
          throw new Error("Host read-only runtime permits Codex only");
        const command = process.platform === "win32" ? "powershell.exe" : executable;
        const commandArgs =
          process.platform === "win32"
            ? ["-NoProfile", "-File", executable, ...args.slice(1)]
            : args.slice(1);
        return run(command, commandArgs, {
          ...options,
          cwd,
          env,
          signal: options.signal ?? signal,
        });
      },
    };
  }

  async stop(): Promise<void> {}
}

/** Routes starts by recipe; lifecycle actions remain safe after process restart. */
export class ExecutionEnvironments implements ExecutionEnvironment {
  private readonly owners = new Map<string, string>();

  constructor(
    private readonly container: ExecutionEnvironment,
    private readonly host: ExecutionEnvironment,
    private readonly persistedProvider: (workspace: string) => string | null = () => null,
  ) {}

  private owner(workspace: string): ExecutionEnvironment {
    return (this.owners.get(workspace) ?? this.persistedProvider(workspace)) === "host-readonly"
      ? this.host
      : this.container;
  }

  inspect(workspace: string, signal?: AbortSignal) {
    return this.owner(workspace).inspect(workspace, signal);
  }

  start(
    workspace: string,
    config: Recipe["environment"],
    signal: AbortSignal,
    onProgress?: (stage: string) => void,
    taskId?: string,
  ) {
    this.owners.set(workspace, config.type);
    return (config.type === "host-readonly" ? this.host : this.container).start(
      workspace,
      config,
      signal,
      onProgress,
      taskId,
    );
  }

  suspend(workspace: string) {
    const owner = this.owner(workspace);
    return owner.suspend?.(workspace) ?? owner.stop(workspace);
  }

  stop(workspace: string) {
    return this.owner(workspace).stop(workspace);
  }
}
