import { spawn } from "node:child_process";

export interface CommandResult {
  exitCode: number;
  output: string;
}

export class RunDetachedError extends Error {
  constructor() {
    super("Run detached for service shutdown");
    this.name = "RunDetachedError";
  }
}

export interface CommandOptions {
  signal?: AbortSignal;
  input?: string;
  onLine?: (line: string, nextByte?: number) => void;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  runId?: string;
  fromByte?: number;
}

export function run(
  command: string,
  args: string[],
  options: CommandOptions = {},
): Promise<CommandResult> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(command, args, {
      stdio: ["pipe", "pipe", "pipe"],
      signal: options.signal,
      env: options.env,
      cwd: options.cwd,
    });
    let output = "";
    let pending = "";
    let closed = false;

    child.on("error", reject);
    child.stdout.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      output = (output + text).slice(-65536);
      pending += text;
      let end: number;

      while ((end = pending.indexOf("\n")) >= 0) {
        try {
          options.onLine?.(pending.slice(0, end));
        } catch (error) {
          closed = true;
          child.kill();
          reject(error);
          return;
        }
        pending = pending.slice(end + 1);
      }

      if (pending.length > 1024 * 1024) {
        closed = true;
        child.kill();
        reject(new Error(`${command} output line exceeds 1 MiB`));
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      output = (output + chunk.toString()).slice(-65536);
    });
    child.on("close", (code) => {
      if (closed) return;
      closed = true;
      if (pending) {
        try {
          options.onLine?.(pending);
        } catch (error) {
          reject(error);
          return;
        }
      }
      resolveRun({ exitCode: code ?? 1, output });
    });
    child.stdin.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE") reject(error);
    });
    child.stdin.end(options.input ?? "");
  });
}

export async function checked(
  command: string,
  args: string[],
  options?: CommandOptions,
): Promise<CommandResult> {
  const result = await run(command, args, options);
  if (result.exitCode !== 0)
    throw new Error(`${command} failed (${result.exitCode}): ${result.output.trim()}`);
  return result;
}
