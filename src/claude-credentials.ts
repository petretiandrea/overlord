import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import express from "express";
import type { HttpExtension } from "./server.js";

export type ClaudeCredentialKind = "oauth" | "api_key";
const variable: Record<ClaudeCredentialKind, string> = {
  oauth: "CLAUDE_CODE_OAUTH_TOKEN",
  api_key: "ANTHROPIC_API_KEY",
};

/**
 * Claude Code credential held by the controller (0600 file in the data directory), never returned
 * by any API and only injected into the runtime process at execution time. The environment
 * variables the controller started with remain a fallback for operators who prefer them.
 */
export class ClaudeCredentials {
  private readonly path: string;
  constructor(
    private readonly dataDir: string,
    private readonly environment: NodeJS.ProcessEnv = process.env,
  ) {
    this.path = join(dataDir, "claude-credentials.json");
  }
  private async stored(): Promise<{ kind: ClaudeCredentialKind; value: string } | null> {
    try {
      const parsed = JSON.parse(await readFile(this.path, "utf8")) as {
        kind?: string;
        value?: string;
      };
      return (parsed.kind === "oauth" || parsed.kind === "api_key") && parsed.value
        ? { kind: parsed.kind, value: parsed.value }
        : null;
    } catch {
      return null;
    }
  }
  async status(): Promise<{
    configured: boolean;
    source: "stored" | "environment" | null;
    kind: ClaudeCredentialKind | null;
  }> {
    const stored = await this.stored();
    if (stored) return { configured: true, source: "stored", kind: stored.kind };
    if (this.environment.CLAUDE_CODE_OAUTH_TOKEN)
      return { configured: true, source: "environment", kind: "oauth" };
    if (this.environment.ANTHROPIC_API_KEY)
      return { configured: true, source: "environment", kind: "api_key" };
    return { configured: false, source: null, kind: null };
  }
  async save(kind: ClaudeCredentialKind, value: string): Promise<void> {
    const secret = value.trim();
    if (!/^[\x21-\x7e]{20,2000}$/.test(secret))
      throw new Error("Credenziale non valida: niente spazi o a capo, almeno 20 caratteri");
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    await writeFile(this.path, JSON.stringify({ kind, value: secret }), { mode: 0o600 });
    await chmod(this.path, 0o600).catch(() => {});
  }
  async clear(): Promise<void> {
    await rm(this.path, { force: true });
  }
  /** Variables for the Claude Code process: the stored credential wins over the environment. */
  async env(): Promise<Record<string, string>> {
    const stored = await this.stored();
    if (stored) return { [variable[stored.kind]]: stored.value };
    // An OAuth token takes precedence: Claude Code must not see two competing credentials.
    if (this.environment.CLAUDE_CODE_OAUTH_TOKEN)
      return { CLAUDE_CODE_OAUTH_TOKEN: this.environment.CLAUDE_CODE_OAUTH_TOKEN };
    return this.environment.ANTHROPIC_API_KEY
      ? { ANTHROPIC_API_KEY: this.environment.ANTHROPIC_API_KEY }
      : {};
  }
}

export function claudeCredentialsHttp(credentials: ClaudeCredentials): HttpExtension {
  const protectedRouter = express.Router();
  protectedRouter.get("/setup/claude", async (_req, res) => res.json(await credentials.status()));
  protectedRouter.put("/setup/claude", async (req, res) => {
    const kind = req.body?.kind;
    if ((kind !== "oauth" && kind !== "api_key") || typeof req.body?.value !== "string") {
      res.status(400).json({ error: "kind (oauth|api_key) e value richiesti" });
      return;
    }
    try {
      await credentials.save(kind, req.body.value);
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : "Non valido" });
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
