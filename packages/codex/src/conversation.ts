import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { checked, run, type RepositoryCredentials } from "@overlord/core";
import type {
  ConversationAgent,
  ConversationTurnRequest,
  ConversationTurnResult,
} from "@overlord/core";

const outputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["reply", "workspaceRequest"],
  properties: {
    reply: { type: "string" },
    workspaceRequest: {
      anyOf: [
        { type: "null" },
        {
          type: "object",
          additionalProperties: false,
          required: ["title", "description"],
          properties: { title: { type: "string" }, description: { type: "string" } },
        },
      ],
    },
  },
};

export class CodexConversationAgent implements ConversationAgent {
  constructor(
    private readonly dataDir: string,
    private readonly credentials: { prepare(): Promise<{ source: string }> },
    private readonly repositoryCredentials?: RepositoryCredentials,
  ) {}

  async runTurn(request: ConversationTurnRequest): Promise<ConversationTurnResult> {
    const directory = await mkdtemp(join(this.dataDir, "conversation-"));
    try {
      const checkout = join(directory, "workspace");
      if (request.repository) {
        if (!request.baseBranch) throw new Error("Repository base branch required");
        const authEnv = await this.repositoryCredentials?.environment(request.repository);
        await checked(
          "git",
          [
            "clone",
            "--depth",
            "1",
            "--branch",
            request.baseBranch,
            "--",
            request.repository,
            checkout,
          ],
          {
            env: authEnv,
            signal: AbortSignal.timeout(120_000),
          },
        );
      } else {
        await mkdir(checkout);
      }
      const { source: codexHome } = await this.credentials.prepare();
      const schemaPath = join(directory, "schema.json");
      const answerPath = join(directory, "answer.json");
      await writeFile(schemaPath, JSON.stringify(outputSchema));
      const prompt = `You are Overlord's conversational agent. ${request.repository ? "Inspect the available repository when useful." : "No repository is associated with this conversation; state when repository access is needed."} Use available skills when relevant. Do not edit files, execute project code or tests, or publish changes. If the request needs project execution or code changes, set workspaceRequest with a concise title and description for the provisioned workspace; otherwise set it to null. Answer in the user's language.\n\nUser request:\n${request.prompt}`;
      const baseArgs = [
        "exec",
        "--json",
        "--sandbox",
        "read-only",
        "--ignore-user-config",
        "--cd",
        checkout,
        "--output-schema",
        schemaPath,
        "--output-last-message",
        answerPath,
      ];
      if (!request.repository) baseArgs.push("--skip-git-repo-check");
      const env: NodeJS.ProcessEnv = {
        ...Object.fromEntries(
          Object.entries(process.env).filter(
            ([name]) =>
              !/(?:TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY|CREDENTIAL)|^(?:GIT_CONFIG_|GIT_ASKPASS|GH_|GITHUB_|LINEAR_)/i.test(
                name,
              ),
          ),
        ),
        CODEX_HOME: codexHome,
        GIT_TERMINAL_PROMPT: "0",
      };
      const codex =
        process.platform === "win32"
          ? (await checked("where.exe", ["codex.ps1"])).output.trim().split(/\r?\n/)[0]
          : "codex";
      const command = process.platform === "win32" ? "powershell.exe" : codex;
      const execute = async (resumeId?: string) => {
        await rm(answerPath, { force: true });
        const args = [...baseArgs, ...(resumeId ? ["resume", resumeId] : []), "-"];
        const commandArgs =
          process.platform === "win32" ? ["-NoProfile", "-File", codex, ...args] : args;
        let threadId = resumeId;
        let turnError: string | undefined;
        const result = await run(command, commandArgs, {
          cwd: checkout,
          env,
          input: prompt,
          signal: AbortSignal.timeout(15 * 60_000),
          onLine: (line) => {
            try {
              const event = JSON.parse(line) as {
                type?: string;
                thread_id?: string;
                error?: { message?: string };
              };
              if (event.type === "thread.started" && event.thread_id) threadId = event.thread_id;
              if (event.type === "turn.failed")
                turnError = event.error?.message ?? "Codex conversation turn failed";
            } catch {
              return;
            }
          },
        });
        return { result, threadId, turnError };
      };
      let turn = await execute(request.threadId);
      if (
        request.threadId &&
        (turn.result.exitCode !== 0 || turn.turnError) &&
        /(?:session|thread|conversation|rollout).{0,100}(?:not found|does not exist|expired|unavailable)|no (?:saved session|rollout) found/i.test(
          `${turn.result.output}\n${turn.turnError ?? ""}`,
        )
      )
        turn = await execute();
      if (turn.result.exitCode !== 0)
        throw new Error(
          `Codex conversation failed (${turn.result.exitCode}): ${turn.result.output.trim()}`,
        );
      if (turn.turnError) throw new Error(turn.turnError);
      const answer = JSON.parse(await readFile(answerPath, "utf8")) as {
        reply?: unknown;
        workspaceRequest?: { title?: unknown; description?: unknown } | null;
      };
      if (typeof answer.reply !== "string" || !answer.reply.trim())
        throw new Error("Codex conversation returned no reply");
      const workspaceRequest = answer.workspaceRequest;
      if (
        workspaceRequest &&
        (typeof workspaceRequest.title !== "string" ||
          typeof workspaceRequest.description !== "string" ||
          !workspaceRequest.title.trim() ||
          !workspaceRequest.description.trim())
      )
        throw new Error("Codex conversation returned invalid workspace request");
      return {
        reply: answer.reply.trim(),
        ...(turn.threadId ? { threadId: turn.threadId } : {}),
        ...(workspaceRequest
          ? {
              workspaceRequest: {
                title: workspaceRequest.title as string,
                description: workspaceRequest.description as string,
              },
            }
          : {}),
      };
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}
