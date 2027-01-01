import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

/** Longer lines are not delivered to `onLine`. */
const maxLineLength = 1024 * 1024;

export interface CommandResult {
  exitCode: number;
  output: string;
}

export interface CommandOptions {
  signal?: AbortSignal;
  input?: string;
  onLine?: (line: string, nextByte?: number) => void;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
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
    let oversized = false;
    let closed = false;
    // One decoder per stream: a character may be split across two chunks.
    const stdout = new StringDecoder("utf8");
    const stderr = new StringDecoder("utf8");
    const keep = (text: string) => {
      output = (output + text).slice(-65536);
    };
    const take = (text: string) => {
      keep(text);
      pending += text;
      let end: number;

      while ((end = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, end);
        pending = pending.slice(end + 1);
        if (!oversized && line.length <= maxLineLength) options.onLine?.(line);
        oversized = false;
      }

      // Drop what has arrived so far; the rest is dropped up to the next newline.
      if (pending.length > maxLineLength) {
        oversized = true;
        pending = "";
      }
    };

    child.on("error", reject);
    child.stdout.on("data", (chunk: Buffer) => {
      if (closed) return;
      try {
        take(stdout.write(chunk));
      } catch (error) {
        closed = true;
        child.kill();
        reject(error);
      }
    });
    child.stderr.on("data", (chunk: Buffer) => keep(stderr.write(chunk)));
    child.on("close", (code) => {
      if (closed) return;
      closed = true;
      try {
        take(stdout.end());
        keep(stderr.end());
        if (!oversized && pending) options.onLine?.(pending);
      } catch (error) {
        reject(error);
        return;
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
