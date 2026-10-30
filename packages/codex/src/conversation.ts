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
  required: ["reply", "environmentRequest"],
  properties: {
    reply: { type: "string" },
    environmentRequest: {
      anyOf: [
        { type: "null" },
        {
          type: "object",
          additionalProperties: false,
          required: ["kind", "title", "description"],
          properties: {
            kind: { type: "string", enum: ["project-execution"] },
            title: { type: "string" },
            description: { type: "string" },
          },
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
    const codexHome = (await this.credentials.prepare()).source;
    const skillDirectory = join(codexHome, "skills", "overlord-runtime-request");
    const skillContent = await readFile(
      new URL("../skills/overlord-runtime-request/SKILL.md", import.meta.url),
      "utf8",
    );
    await mkdir(skillDirectory, { recursive: true, mode: 0o700 });
    const skillFile = join(skillDirectory, "SKILL.md");
    const marker = join(skillDirectory, ".overlord-managed");
    const installedSkill = await readFile(skillFile, "utf8").catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      },
    );
    if (installedSkill !== null && installedSkill !== skillContent) {
      const managed = await readFile(marker, "utf8").then(
        () => true,
        () => false,
      );
      if (!managed) throw new Error("Reserved Overlord runtime request skill already exists");
    }
    if (installedSkill !== skillContent) {
      await writeFile(skillFile, skillContent, { mode: 0o600 });
      await writeFile(marker, "", { mode: 0o600 });
    }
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
      const schemaPath = join(directory, "schema.json");
      const answerPath = join(directory, "answer.json");
      await writeFile(schemaPath, JSON.stringify(outputSchema));
      const prompt = `You are Overlord's conversational agent. Use $overlord-runtime-request. ${request.repository ? "Inspect the available repository when useful." : "No repository is associated with this conversation; state when repository access is needed."} Do not edit files, execute project code or tests, or publish changes. Return environmentRequest only when project execution is needed; otherwise set it to null. Answer in the user's language.\n\nUser request:\n${request.prompt}`;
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
        const args = [...baseArgs, ...(resumeId ? ["resume", resumeId] : [])];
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
        environmentRequest?: {
          kind?: unknown;
          title?: unknown;
          description?: unknown;
        } | null;
      };
      if (typeof answer.reply !== "string" || !answer.reply.trim())
        throw new Error("Codex conversation returned no reply");
      const environmentRequest = answer.environmentRequest;
      if (
        environmentRequest &&
        (environmentRequest.kind !== "project-execution" ||
          typeof environmentRequest.title !== "string" ||
          typeof environmentRequest.description !== "string" ||
          !environmentRequest.title.trim() ||
          !environmentRequest.description.trim())
      )
        throw new Error("Codex conversation returned invalid environment request");
      return {
        reply: answer.reply.trim(),
        ...(turn.threadId ? { threadId: turn.threadId } : {}),
        ...(environmentRequest
          ? {
              environmentRequest: {
                kind: "project-execution" as const,
                title: environmentRequest.title as string,
                description: environmentRequest.description as string,
              },
            }
          : {}),
      };
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}
