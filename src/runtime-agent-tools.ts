import { createHash, randomBytes } from "node:crypto";
import {
  appendFile,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import express from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { checked } from "@overlord/core";
import type {
  ConversationRuntimeToolLease,
  ConversationRuntimeTools,
  ConversationTurnRequest,
  ConversationTurnResult,
} from "@overlord/core";

interface Lease {
  token: string;
  runId?: string;
  projectId?: string;
  workspace?: string;
  request?: ConversationTurnResult["environmentRequest"];
  generalAttached?: boolean;
  credentialOutput?: string;
  expiresAt?: number;
}

interface RepositoryAccess {
  listRepositories(): Promise<{ fullName: string; cloneUrl: string; defaultBranch: string }[]>;
  environment(repository: string): Promise<NodeJS.ProcessEnv | undefined>;
  lease?(repository: string): Promise<{ token: string; expiresAt: number } | null>;
}

/** Conversation-scoped runtime requests. Overlord applies policy after the turn. */
export class RuntimeAgentTools implements ConversationRuntimeTools {
  private readonly leases = new Map<string, Lease>();
  private server?: Server;
  private port?: number;
  private starting?: Promise<void>;

  constructor(
    private readonly repositories?: RepositoryAccess,
    private readonly dataDir?: string,
    private readonly listenPort = 0,
    private readonly onRepositoryAttached?: (
      workspace: string,
      repository: string,
      checkoutPath: string,
      branch: string | null,
    ) => void | Promise<void>,
  ) {}

  async recoverLeases(): Promise<void> {
    if (!this.dataDir) return;
    const root = join(this.dataDir, "capability-leases");
    const files = await readdir(root).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const name of files.filter((entry) => /^runtime-[A-Za-z0-9_-]+\.json$/.test(entry))) {
      const file = join(root, name);
      try {
        const saved = JSON.parse(await readFile(file, "utf8")) as Lease;
        if (saved.expiresAt && saved.expiresAt > Date.now() && /^[a-f0-9]{64}$/.test(saved.token))
          this.leases.set(saved.token, saved);
        else await rm(file, { force: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT")
          console.error("Runtime capability lease recovery failed", name, error);
      }
    }
    if (this.leases.size) await this.listen();
  }

  async open(
    request: ConversationTurnRequest,
    credentialOutput?: string,
  ): Promise<ConversationRuntimeToolLease> {
    await this.listen();
    const file =
      request.runId && this.dataDir && /^[A-Za-z0-9_-]{1,128}$/.test(request.runId)
        ? join(this.dataDir, "capability-leases", `runtime-${request.runId}.json`)
        : undefined;
    const saved = file
      ? await readFile(file, "utf8").then(
          (value) => JSON.parse(value) as Lease,
          () => null,
        )
      : null;
    const validSaved =
      saved?.expiresAt && saved.expiresAt > Date.now() && /^[a-f0-9]{64}$/.test(saved.token)
        ? saved
        : null;
    const token = validSaved?.token ?? randomBytes(32).toString("hex");
    const lease: Lease = {
      token,
      ...(file ? { runId: request.runId } : {}),
      projectId: request.projectId,
      workspace: request.workspace,
      credentialOutput,
      request: validSaved?.request,
      expiresAt: Date.now() + 2 * 60 * 60_000,
    };
    this.leases.set(token, lease);
    if (file) await this.persistLease(lease);
    return {
      url: `http://host.docker.internal:${this.port}/mcp`,
      token,
      request: () => lease.request,
      close: () => {
        this.leases.delete(token);
        if (file)
          void rm(file, { force: true }).catch((error) =>
            console.error("Runtime lease cleanup failed", error),
          );
      },
    };
  }

  async close(): Promise<void> {
    this.leases.clear();
    if (this.server) await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = undefined;
    this.port = undefined;
  }

  private async listen(): Promise<void> {
    if (this.server) return;
    if (this.starting) return this.starting;
    this.starting = this.startServer();
    try {
      await this.starting;
    } finally {
      this.starting = undefined;
    }
  }

  private async startServer(): Promise<void> {
    const app = express();
    app.use(express.json({ limit: "32kb" }));
    app.post("/mcp", async (request, response) => {
      const token = request.headers.authorization?.replace(/^Bearer /i, "") ?? "";
      const lease = this.leases.get(token);
      if (!lease) {
        response.status(401).json({ error: "Unauthorized" });
        return;
      }
      const mcp = this.createMcp(lease);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      try {
        await mcp.connect(transport);
        await transport.handleRequest(request, response, request.body);
      } catch (error) {
        console.error("Runtime agent tool failed", error);
        if (!response.headersSent)
          response.status(500).json({ error: "Runtime agent tool failed" });
      } finally {
        await transport.close();
        await mcp.close();
      }
    });
    app.all("/mcp", (_request, response) => response.sendStatus(405));

    const server = createServer(app);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.listenPort, "0.0.0.0", resolve);
    });
    this.server = server;
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Runtime tool server unavailable");
    this.port = address.port;
  }

  private createMcp(lease: Lease): McpServer {
    const mcp = new McpServer({ name: "overlord-runtime", version: "0.1.0" });
    const output = (value: unknown) => ({
      content: [{ type: "text" as const, text: JSON.stringify(value) }],
    });
    mcp.registerTool(
      "list_repositories",
      {
        description: "List repositories accessible through Overlord's GitHub App.",
      },
      async () =>
        output({
          repositories:
            (await this.repositories?.listRepositories())?.map((repo) => repo.fullName) ?? [],
        }),
    );
    mcp.registerTool(
      "attach_repository",
      {
        description:
          "Clone one GitHub App repository into the current isolated workspace. Repeat for multiple repositories. No project mapping required.",
        inputSchema: { repository: z.string().trim().min(3).max(255) },
      },
      async ({ repository }) => {
        if (!lease.workspace || !this.repositories)
          return output({ status: "rejected", reason: "Workspace unavailable" });
        const available = await this.repositories.listRepositories();
        const selected = available.find(
          (repo) => repo.fullName.toLowerCase() === repository.toLowerCase(),
        );
        if (!selected || !/^[\w.-]+\/[\w.-]+$/.test(selected.fullName))
          return output({ status: "rejected", reason: "Repository not available to GitHub App" });
        const [owner, name] = selected.fullName.split("/");
        if ([owner, name].some((part) => part === "." || part === ".."))
          return output({ status: "rejected", reason: "Invalid repository name" });
        const target = join(lease.workspace, "repositories", owner, name);
        const workspaceRoot = await realpath(lease.workspace);
        const repositoryRoot = join(lease.workspace, "repositories");
        await mkdir(repositoryRoot, { recursive: true });
        const rootPart = relative(workspaceRoot, await realpath(repositoryRoot));
        if (
          !rootPart ||
          rootPart === ".." ||
          rootPart.startsWith(`..${sep}`) ||
          isAbsolute(rootPart)
        )
          return output({ status: "rejected", reason: "Repository path escapes workspace" });
        await mkdir(dirname(target), { recursive: true });
        const parent = await realpath(dirname(target));
        const part = relative(workspaceRoot, parent);
        if (!part || part === ".." || part.startsWith(`..${sep}`) || isAbsolute(part))
          return output({ status: "rejected", reason: "Repository path escapes workspace" });
        try {
          if ((await lstat(target)).isSymbolicLink())
            return output({ status: "rejected", reason: "Repository path is a symlink" });
          const remote = await checked("git", ["-C", target, "remote", "get-url", "origin"]);
          if (remote.output.trim() !== selected.cloneUrl)
            return output({
              status: "rejected",
              reason: "Existing directory is another repository",
            });
          await this.attachCredentials(lease, selected.fullName, selected.cloneUrl);
          const branch =
            (await checked("git", ["-C", target, "branch", "--show-current"])).output.trim() ||
            null;
          await this.onRepositoryAttached?.(
            lease.workspace,
            selected.cloneUrl,
            `/workspace/repositories/${owner}/${name}`,
            branch,
          );
          return output({ status: "attached", path: `/workspace/repositories/${owner}/${name}` });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        const env = await this.repositories.environment(selected.cloneUrl);
        await checked(
          "git",
          ["clone", "--branch", selected.defaultBranch, "--", selected.cloneUrl, target],
          {
            env,
          },
        );
        const branch = `overlord/${createHash("sha256").update(lease.workspace).digest("hex").slice(0, 16)}`;
        await checked("git", ["-C", target, "checkout", "-b", branch]);
        await this.attachCredentials(lease, selected.fullName, selected.cloneUrl);
        await this.onRepositoryAttached?.(
          lease.workspace,
          selected.cloneUrl,
          `/workspace/repositories/${owner}/${name}`,
          branch,
        );
        return output({ status: "attached", path: `/workspace/repositories/${owner}/${name}` });
      },
    );
    mcp.registerTool(
      "create_runtime",
      {
        description:
          "Request a recipe runtime when the current workspace lacks required dependencies. Overlord applies project policy and resumes work there after this turn. Current workspace already supports file changes and GitHub publication.",
        inputSchema: {
          title: z.string().trim().min(1).max(255),
          description: z.string().trim().min(1).max(20_000),
        },
      },
      async ({ title, description }) => {
        if (!lease.projectId) {
          lease.generalAttached = true;
          return output({
            status: "attached",
            message: "Isolated workspace available at /workspace",
          });
        }
        if (lease.request) return output({ status: "queued", request: lease.request });
        lease.request = { kind: "project-execution", title, description };
        if (lease.runId) await this.persistLease(lease);
        return output({ status: "queued", message: "Overlord will apply policy after this turn" });
      },
    );
    mcp.registerTool(
      "attach_runtime",
      {
        description:
          "Confirm handoff to a requested recipe runtime. Overlord resumes the agent session there after policy approval.",
      },
      async () =>
        output(
          lease.generalAttached
            ? { status: "attached", message: "Continue in /workspace" }
            : lease.request
              ? {
                  status: "pending",
                  message: "Attach occurs after this turn in the project runtime",
                }
              : { status: "rejected", reason: "Call create_runtime first" },
        ),
    );
    return mcp;
  }

  private async persistLease(lease: Lease): Promise<void> {
    if (!this.dataDir || !lease.runId) return;
    const file = join(this.dataDir, "capability-leases", `runtime-${lease.runId}.json`);
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(file, JSON.stringify(lease), { mode: 0o600 });
  }

  private async attachCredentials(lease: Lease, fullName: string, cloneUrl: string): Promise<void> {
    if (!lease.credentialOutput || !this.repositories?.lease) return;
    const credential = await this.repositories.lease(cloneUrl);
    if (!credential || credential.expiresAt <= Date.now())
      throw new Error("GitHub App credentials unavailable");
    const directory = join(lease.credentialOutput, "github-auth");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const name = fullName.toLowerCase();
    const file = `token-${createHash("sha256").update(name).digest("hex")}`;
    await writeFile(join(directory, file), credential.token, { mode: 0o600 });
    await appendFile(join(directory, "map"), `${name} ${file}\n`);
  }
}
