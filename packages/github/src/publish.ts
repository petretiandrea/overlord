import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Project } from "@overlord/core";
import type { RepositoryCredentials } from "@overlord/core";

async function command(
  bin: string,
  args: string[],
  cwd: string,
  signal: AbortSignal,
  env?: NodeJS.ProcessEnv,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd, stdio: ["ignore", "pipe", "pipe"], signal, env });
    let output = "";
    child.stdout.on("data", (chunk) => {
      output = (output + String(chunk)).slice(-65536);
    });
    child.stderr.on("data", (chunk) => {
      output = (output + String(chunk)).slice(-65536);
    });
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0
        ? resolve(output.trim())
        : reject(new Error(`${bin} failed (${code}): ${output.trim()}`)),
    );
  });
}

/** Commit, push, and open or update a GitHub PR when the agent changed files. */
export async function publishChanges(
  workspace: string,
  project: Project,
  taskId: string,
  prompt: string,
  summary: string,
  signal: AbortSignal,
  credentials?: RepositoryCredentials,
): Promise<string | null> {
  const changes = await command("git", ["status", "--porcelain"], workspace, signal);
  if (!changes) return null;
  await command("git", ["add", "-A"], workspace, signal);
  await command("git", ["commit", "-m", `Overlord: ${taskId}`], workspace, signal);
  const branch = `overlord/${taskId}`;
  const env = await credentials?.environment(project.repository);
  await command("git", ["push", "-u", "origin", branch], workspace, signal, env);
  const existing = await command(
    "gh",
    [
      "pr",
      "list",
      "--head",
      branch,
      "--state",
      "open",
      "--json",
      "url",
      "--jq",
      ".[0].url // empty",
    ],
    workspace,
    signal,
    env,
  );
  if (existing) return existing;
  const title = prompt.replace(/\s+/g, " ").trim().slice(0, 72) || `Overlord task ${taskId}`;
  const body = summary.replace(/\[([^\]]+)\]\(\/workspaces\/[^)]+\)/g, "$1");
  const temporary = await mkdtemp(join(tmpdir(), "overlord-pr-"));
  try {
    const bodyFile = join(temporary, "body.md");
    await writeFile(bodyFile, body, { mode: 0o600 });
    return await command(
      "gh",
      [
        "pr",
        "create",
        "--draft",
        "--base",
        project.baseBranch,
        "--head",
        branch,
        "--title",
        title,
        "--body-file",
        bodyFile,
      ],
      workspace,
      signal,
      env,
    );
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

export function createGitHubPublisher(credentials: RepositoryCredentials) {
  return (
    workspace: string,
    project: Project,
    taskId: string,
    prompt: string,
    summary: string,
    signal: AbortSignal,
  ) => publishChanges(workspace, project, taskId, prompt, summary, signal, credentials);
}
