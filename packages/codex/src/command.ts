import { execFileSync } from "node:child_process";

/** Resolve npm's PowerShell shim on Windows, where spawn cannot execute it directly. */
export function codexCommand(args: string[]): [string, string[]] {
  if (process.platform !== "win32") return ["codex", args];
  const script = execFileSync("where.exe", ["codex.ps1"], { encoding: "utf8" })
    .trim()
    .split(/\r?\n/)[0];
  if (!script) throw new Error("Codex CLI not found");
  return ["powershell.exe", ["-NoProfile", "-File", script, ...args]];
}
