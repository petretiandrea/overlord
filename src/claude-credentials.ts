import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import express from "express";
import type { HttpExtension } from "./server.js";

/** ADR 0009: one login per agent. Claude authenticates only with a subscription OAuth token. */
export type ClaudeCredentialKind = "oauth";
const variable = "CLAUDE_CODE_OAUTH_TOKEN";
const apiKeyRemedy =
  "ANTHROPIC_API_KEY is no longer supported: set CLAUDE_CODE_OAUTH_TOKEN (a `claude setup-token` token) or paste it in Connections → Claude Code";

/**
 * Claude Code credential held by the controller (0600 file in the data directory), never returned
 * by any API and only injected into the runtime process at execution time. The
 * CLAUDE_CODE_OAUTH_TOKEN the controller started with remains a fallback for operators who prefer it.
 */
export class ClaudeCredentials {
  private readonly path: string;
  constructor(
    private readonly dataDir: string,
    private readonly environment: NodeJS.ProcessEnv = process.env,
  ) {
    this.path = join(dataDir, "claude-credentials.json");
  }
  private async read(): Promise<{ kind?: string; value?: string } | null> {
    try {
      return JSON.parse(await readFile(this.path, "utf8")) as { kind?: string; value?: string };
    } catch {
      return null;
    }
  }
  private async stored(): Promise<string | null> {
    const parsed = await this.read();
    return parsed?.kind === "oauth" && parsed.value ? parsed.value : null;
  }
  async status(): Promise<{
    configured: boolean;
    source: "stored" | "environment" | null;
    kind: ClaudeCredentialKind | null;
    /** Set when the installation cannot run Claude yet and how to fix it. */
    remedy: string | null;
  }> {
    if (await this.stored())
      return { configured: true, source: "stored", kind: "oauth", remedy: null };
    if (this.environment[variable])
      return { configured: true, source: "environment", kind: "oauth", remedy: null };
    return {
      configured: false,
      source: null,
      kind: null,
      // An api_key saved by an older version is no longer used: say so instead of staying silent.
      remedy:
        this.environment.ANTHROPIC_API_KEY || (await this.read())?.kind === "api_key"
          ? apiKeyRemedy
          : null,
    };
  }
  async save(kind: ClaudeCredentialKind, value: string): Promise<void> {
    if (kind !== "oauth") throw new Error("Invalid credential: only the oauth token is accepted");
    const secret = value.trim();
    if (!/^[\x21-\x7e]{20,2000}$/.test(secret))
      throw new Error("Invalid credential: no spaces or line breaks, at least 20 characters");
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    await writeFile(this.path, JSON.stringify({ kind, value: secret }), { mode: 0o600 });
    await chmod(this.path, 0o600).catch(() => {});
  }
  async clear(): Promise<void> {
    await rm(this.path, { force: true });
  }
  /** Variables for the Claude Code process: the stored token wins over the environment. */
  async env(): Promise<Record<string, string>> {
    const token = (await this.stored()) ?? this.environment[variable];
    return token ? { [variable]: token } : {};
  }
}

export function claudeCredentialsHttp(credentials: ClaudeCredentials): HttpExtension {
  const protectedRouter = express.Router();
  protectedRouter.get("/setup/claude", async (_req, res) => res.json(await credentials.status()));
  protectedRouter.put("/setup/claude", async (req, res) => {
    const kind = req.body?.kind;
    if (kind !== "oauth" || typeof req.body?.value !== "string") {
      res.status(400).json({ error: "kind (oauth) and value are required" });
      return;
    }
    try {
      await credentials.save(kind, req.body.value);
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : "Invalid" });
      return;
    }
    res.json(await credentials.status());
  });
  protectedRouter.delete("/setup/claude", async (_req, res) => {
    await credentials.clear();
    res.json(await credentials.status());
  });
  return { protectedRouter, close: async () => {} };
}
