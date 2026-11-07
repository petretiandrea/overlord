import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { lstat, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import express from "express";
import { listCodexModelCatalog, type CodexModel } from "@overlord/codex";
import type { HttpExtension } from "./server.js";

const execute = promisify(execFile);
const skillName = /^[a-z][a-z0-9-]{0,63}$/;
const mcpName = /^[a-z][a-z0-9_-]{0,63}$/;

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("JSON object required");
  return value as Record<string, unknown>;
}

export function createAgentSettingsIntegration(
  dataDir: string,
  discoverModels: (home: string) => Promise<CodexModel[]> = listCodexModelCatalog,
): HttpExtension {
  const protectedRouter = express.Router();
  const home = join(dataDir, "codex-home");
  const skillsRoot = join(dataDir, "skills");
  const codexEnv = { ...process.env, CODEX_HOME: home };

  protectedRouter.get("/agent/models", async (_request, response) => {
    response.json({ provider: "codex", models: await discoverModels(home) });
  });

  protectedRouter.get("/agent/skills", async (_request, response) => {
    await mkdir(skillsRoot, { recursive: true, mode: 0o700 });
    const entries = await readdir(skillsRoot, { withFileTypes: true });
    const skills = await Promise.all(
      entries
        .filter((entry) => entry.isDirectory() && skillName.test(entry.name))
        .map(async (entry) => {
          const directory = join(skillsRoot, entry.name);
          try {
            const content = await readFile(join(directory, "SKILL.md"), "utf8");
            const managed = await lstat(join(directory, ".overlord-managed"))
              .then(() => true)
              .catch(() => false);
            return { name: entry.name, content, managed };
          } catch {
            return null;
          }
        }),
    );
    response.json(skills.filter((skill) => skill !== null));
  });

  protectedRouter.put("/agent/skills/:name", async (request, response) => {
    const name = String(request.params.name);
    const body = object(request.body);
    const description = body.description;
    const instructions = body.instructions;
    if (!skillName.test(name)) throw new Error("Invalid skill name");
    if (typeof description !== "string" || !description.trim() || description.length > 500)
      throw new Error("Skill description required (max 500 characters)");
    if (typeof instructions !== "string" || !instructions.trim() || instructions.length > 64_000)
      throw new Error("Skill instructions required (max 64 KB)");
    const directory = join(skillsRoot, name);
    await mkdir(skillsRoot, { recursive: true, mode: 0o700 });
    try {
      const entry = await lstat(directory);
      if (!entry.isDirectory() || entry.isSymbolicLink())
        throw new Error("Skill path is not a directory");
      await lstat(join(directory, ".overlord-managed"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const existing = await lstat(directory)
        .then(() => true)
        .catch(() => false);
      if (existing) throw new Error("Skill is not managed by Overlord");
      await mkdir(directory, { mode: 0o700 });
      await writeFile(join(directory, ".overlord-managed"), "", { mode: 0o600 });
    }
    const content = `---\nname: ${name}\ndescription: ${JSON.stringify(description.trim())}\n---\n\n${instructions.trim()}\n`;
    await writeFile(join(directory, "SKILL.md"), content, { mode: 0o600 });
    response.json({ name, content, managed: true });
  });

  protectedRouter.delete("/agent/skills/:name", async (request, response) => {
    const name = String(request.params.name);
    if (!skillName.test(name)) throw new Error("Invalid skill name");
    const directory = join(skillsRoot, name);
    await lstat(join(directory, ".overlord-managed"));
    await rm(directory, { recursive: true });
    response.json({ deleted: true });
  });

  protectedRouter.get("/agent/mcp", async (_request, response) => {
    await mkdir(home, { recursive: true, mode: 0o700 });
    const { stdout } = await execute("codex", ["mcp", "list", "--json"], {
      env: codexEnv,
      timeout: 15_000,
    });
    const servers = JSON.parse(stdout) as unknown;
    if (!Array.isArray(servers)) throw new Error("Invalid Codex MCP list");
    response.json(
      servers.map((server) => {
        const item = object(server);
        const transport = object(item.transport);
        return {
          name: item.name,
          type: transport.type,
          url: transport.url,
          command: transport.command,
          args: transport.args,
        };
      }),
    );
  });

  protectedRouter.post("/agent/mcp", async (request, response) => {
    const body = object(request.body);
    const name = body.name;
    if (typeof name !== "string" || !mcpName.test(name) || name === "overlord_linear")
      throw new Error("Invalid MCP server name");
    let args: string[];
    if (body.type === "http") {
      if (typeof body.url !== "string") throw new Error("MCP URL required");
      const url = new URL(body.url);
      if (
        url.protocol !== "https:" &&
        !(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname))
      )
        throw new Error("MCP URL must use HTTPS or local loopback");
      args = ["mcp", "add", name, "--url", url.href];
    } else if (body.type === "stdio") {
      if (typeof body.command !== "string" || !body.command.trim())
        throw new Error("MCP command required");
      if (!Array.isArray(body.args) || body.args.some((arg) => typeof arg !== "string"))
        throw new Error("MCP arguments must be strings");
      args = ["mcp", "add", name, "--", body.command, ...body.args];
    } else throw new Error("Unsupported MCP transport");
    await mkdir(home, { recursive: true, mode: 0o700 });
    await execute("codex", args, { env: codexEnv, timeout: 15_000 });
    response.status(201).json({ name });
  });

  protectedRouter.delete("/agent/mcp/:name", async (request, response) => {
    const name = String(request.params.name);
    if (!mcpName.test(name) || name === "overlord_linear")
      throw new Error("Invalid MCP server name");
    await execute("codex", ["mcp", "remove", name], { env: codexEnv, timeout: 15_000 });
    response.json({ deleted: true });
  });

  return { protectedRouter, close: async () => {} };
}
