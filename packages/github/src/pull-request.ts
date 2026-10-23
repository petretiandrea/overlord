import { spawn } from "node:child_process";
import type { Project, RepositoryCredentials } from "@overlord/core";
import { repositoryName } from "./auth.js";

/** Read-only verification of the PR created or edited by the agent. */
export async function findPullRequest(
  workspace: string,
  project: Project,
  taskId: string,
  prompt: string,
  signal: AbortSignal,
  credentials: RepositoryCredentials,
): Promise<string | null> {
  const { owner, name } = repositoryName(project.repository);
  const links = [
    ...prompt.matchAll(
      /^Linked PR: (https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/([1-9]\d*))$/gm,
    ),
  ];
  if (new Set(links.map((match) => match[1])).size > 1)
    throw new Error("Multiple linked pull requests; select one in the task");
  const linked = links[0];
  if (
    linked &&
    (linked[2].toLowerCase() !== owner.toLowerCase() ||
      linked[3].toLowerCase() !== name.toLowerCase())
  )
    throw new Error("Linked pull request belongs to another repository");
  const env = await credentials.environment(project.repository);
  if (!env?.GH_TOKEN) throw new Error("GitHub App installation token unavailable");
  return new Promise((resolve, reject) => {
    const child = spawn(
      "gh",
      linked
        ? ["pr", "view", linked[4], "--repo", `${owner}/${name}`, "--json", "url", "--jq", ".url"]
        : [
            "pr",
            "list",
            "--head",
            `overlord/${taskId}`,
            "--state",
            "open",
            "--json",
            "url",
            "--jq",
            ".[0].url // empty",
          ],
      { cwd: workspace, env, signal, stdio: ["ignore", "pipe", "pipe"] },
    );
    let output = "";
    child.stdout.on("data", (chunk) => (output += String(chunk)));
    child.stderr.on("data", (chunk) => (output += String(chunk)));
    child.on("error", reject);
    child.on("close", (code) =>
      code !== 0
        ? reject(new Error(`gh pr lookup failed (${code}): ${output.trim()}`))
        : linked && output.trim() !== linked[1]
          ? reject(new Error("Linked pull request lookup returned another URL"))
          : resolve(output.trim() || null),
    );
  });
}

export function createGitHubPrLookup(credentials: RepositoryCredentials) {
  return (
    workspace: string,
    project: Project,
    taskId: string,
    prompt: string,
    signal: AbortSignal,
  ) => findPullRequest(workspace, project, taskId, prompt, signal, credentials);
}
