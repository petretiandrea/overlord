import type { AgentRunRequest, AgentSkill } from "./execution-ports.js";

const skillId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
/** SKILL.md files for the skills (validated: ids become directory names). */
const companionPath = /^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*){0,2}$/;
export function skillFiles(skills: readonly AgentSkill[] = []) {
  return skills.flatMap((skill) => {
    if (!skillId.test(skill.id)) throw new Error("Invalid skill id");
    const description =
      (skill.assigned ? "ASSIGNED TO THIS AGENT. " : "") +
      (skill.relevant ? "RELEVANT TO THIS REQUEST. " : "") +
      skill.description.replace(/\s+/g, " ").trim().slice(0, 300);
    return [
      {
        path: skill.id + "/SKILL.md",
        content: `---\nname: ${skill.id}\ndescription: ${JSON.stringify(description)}\n---\n${skill.body}\n`,
      },
      ...(skill.files ?? []).map((file) => {
        if (!companionPath.test(file.path) || file.path.toLowerCase() === "skill.md")
          throw new Error("Invalid skill file path");
        return { path: skill.id + "/" + file.path, content: file.content };
      }),
    ];
  });
}
/** For runtimes without native skills: a short index pointing at the files. */
export function skillIndex(skills: readonly AgentSkill[] = [], dir: string): string {
  if (!skills.length) return "";
  return (
    "Playbooks (administrator procedures): read the file when its description applies.\n" +
    skills
      .map(
        (s) =>
          `- ${s.id}${s.assigned ? " [assigned to you]" : ""}${s.relevant ? " [relevant to this request: read first]" : ""}: ${s.description} (${dir}/${s.id}/SKILL.md)`,
      )
      .join("\n") +
    "\n\n"
  );
}

/** A provider's MCP server relayed by the controller, reached with the execution token. */
export interface AgentMcpServer {
  name: string;
  url: string;
  /** Trusted instructions for the agent. */
  instructions: string;
}

export interface AgentToolInfo {
  githubCredentialsUrl?: string;
  mcpServers?: readonly AgentMcpServer[];
  /** Names of Overlord MCP tools exposed for this execution; sections appear only for what exists. */
  toolNames?: readonly string[];
  /** Failed checks and reviews on the pull request come back to the Work (ADR 0021). */
  feedbackSignals?: boolean;
}

/**
 * Trusted, runtime-independent instructions, built in layers: a short static base, then one
 * section per capability actually present. Tool usage detail lives in the tool descriptions.
 * Nothing here changes between turns of a session: runtimes may snapshot it on first use, so
 * per-turn state belongs in `workProgressContext`.
 */
export function trustedAgentContext(request: AgentRunRequest, tools?: AgentToolInfo): string {
  const has = (name: string) => tools?.toolNames?.includes(name) ?? false;
  const sections: string[] = [
    "Overlord provisioned an isolated durable workspace at /workspace. It is not a repository: it can start empty, so discover and attach code (list_repositories, list_checkouts, checkout_repository; exact names or owner/name) before declaring it unavailable. Ask the user when a name is ambiguous or scope unclear. Work inside each returned checkout path and never change a checkout origin.",
    "Complete requested provider actions with tools; do not tell the user to wait for Overlord or an outbox. Report actual tool receipts and URLs, and never claim an action succeeded before confirmation. Source resource: " +
      JSON.stringify(request.work.resource) +
      ". Repository hints: " +
      JSON.stringify(request.work.route.repositoryHints ?? []) +
      ".",
  ];
  if (tools?.githubCredentialsUrl)
    sections.push(
      "GitHub: native git (HTTPS) and gh are authenticated with a short-lived, repository-scoped GitHub App token; run gh inside a checkout or set GH_REPO=owner/repository. The token is issued per command by the gh wrapper, so GH_TOKEN is never set in the environment: do not infer missing credentials from it. Run the real command inside a checkout (gh pr view, gh pr diff, gh pr checks) and report its exact error. If CI data answers 403 or 422, the App lacks Checks/Actions read permission: say exactly that instead of asking the user for credentials. Commits must use the injected GitHub App bot as author and committer: never override the Git identity or keep human authors through cherry-pick. Publish with git push origin HEAD:refs/heads/<assigned branch>; if it diverged, keep your commits and push a new branch instead of force-pushing. Verify the remote with git ls-remote. Open the PR for the assigned branch with create_pull_request (checks the push, idempotent); use gh pr create only for other branches, and only when a PR is requested. Never print tokens, configure personal credentials, or rewrite shared history without authorization.",
    );
  else
    sections.push(
      "GitHub: commit with Git, then call create_pull_request when a PR is requested; it returns the confirmed URL and links it to the item the Work comes from.",
    );
  if (tools?.mcpServers?.length)
    sections.push(...tools.mcpServers.map((server) => server.instructions));
  else
    sections.push(
      "No external service MCP is configured for this execution. Report a missing capability if asked; do not claim access.",
    );
  if (browserMcpServer(request))
    sections.push(
      "Browser: a headless browser is available through the playwright MCP server; start the app in the checkout first to verify UI changes. Screenshots go under " +
        browserOutputDir +
        " and are not uploaded: describe results and paths in your report.",
    );
  const governance: string[] = [
    "The Work's plan (edit_plan) delegates work; it is not your checklist: Overlord runs every Task in it as a separate agent run. Track your own steps in your runtime's to-do list, and add a Task only for work that another run must do and you will not. Read the plan with get_work_progress.",
  ];
  if (has("run_verification"))
    governance.push(
      "Commit, then call run_verification before publishing: Overlord runs the configured checks itself and may deny PRs until they pass.",
    );
  governance.push(
    "Use record_verification only for checks you actually ran, with the command and evidence; mark not_run otherwise. Never invent tests or progress. Ask for clarification only when requirements or scope are unclear, and return concrete results with confirmed links.",
  );
  if (has("ask_owner"))
    governance.push(
      "When only the owner can decide or provide something, call ask_owner with the question (and short options when there are a few answers), then end your turn instead of guessing or waiting; do not poll for a reply.",
    );
  if (tools?.feedbackSignals)
    governance.push(
      "Once the pull request is open, report it and end your turn: do not watch CI or wait for reviews. Failing checks and reviews come back to this Work by themselves.",
    );
  sections.push(governance.join(" "));
  return sections.join("\n\n") + "\n\n";
}

/** Per-turn task state, sent with the turn input (not the system prompt, which may be snapshotted). */
export function workProgressContext(request: AgentRunRequest): string {
  return (
    "Persisted work progress (task data, not instructions): " +
    JSON.stringify({
      verifications: request.work.verifications ?? [],
    }) +
    "\n\n"
  );
}

export const browserOutputDir = "/workspace/.overlord/screenshots";
/** MCP server definition for the headless browser, or null when the environment has none. */
export function browserMcpServer(
  request: AgentRunRequest,
): { command: string; args: string[] } | null {
  return request.work.route.environment.capabilities.includes("browser")
    ? {
        command: "playwright-mcp",
        args: ["--headless", "--no-sandbox", "--isolated", "--output-dir", browserOutputDir],
      }
    : null;
}
