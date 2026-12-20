import {
  chmod,
  copyFile,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";

export type CodexLoginStatus = "active" | "login_required";

/** `last_refresh` of a usable Codex ChatGPT login, or null when the content is not one. */
function lastRefresh(text: string): number | null {
  try {
    const auth = JSON.parse(text) as {
      tokens?: { access_token?: unknown; refresh_token?: unknown };
      last_refresh?: unknown;
    };
    if (
      typeof auth.tokens?.access_token !== "string" ||
      typeof auth.tokens.refresh_token !== "string" ||
      typeof auth.last_refresh !== "string"
    )
      return null;
    const time = Date.parse(auth.last_refresh);
    return Number.isNaN(time) ? null : time;
  } catch {
    return null;
  }
}

/**
 * The controller's single Codex ChatGPT login (ADR 0009). Environments only ever get a copy;
 * the refreshed copy comes back through {@link writeBack}.
 */
export class CodexChatGptCredentials {
  constructor(
    private readonly dataDir: string,
    private readonly source = process.env.OVERLORD_CODEX_AUTH_FILE ??
      join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json"),
  ) {}

  private get home() {
    return resolve(this.dataDir, "codex-home");
  }

  async prepare(): Promise<{ source: string }> {
    const home = this.home;
    const destination = join(home, "auth.json");
    await mkdir(home, { recursive: true, mode: 0o700 });

    try {
      await stat(destination);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      try {
        await copyFile(this.source, destination);
        await chmod(destination, 0o600);
      } catch (sourceError) {
        if ((sourceError as NodeJS.ErrnoException).code === "ENOENT") {
          throw new Error("Codex ChatGPT login missing. Run `npm run auth -- setup` first.");
        }
        throw sourceError;
      }
    }

    return { source: home };
  }

  /** Controller copy handed to a starting execution; it overwrites the environment's file. */
  async fresh(): Promise<string> {
    if ((await this.status()) === "login_required")
      throw new Error("Codex login required. Run `npm run auth -- setup` and log in again.");
    const { source } = await this.prepare();
    return readFile(join(source, "auth.json"), "utf8");
  }

  /** Save the environment's `auth.json` if valid and more recent than the controller's. */
  async writeBack(candidate: string): Promise<"saved" | "ignored"> {
    const incoming = lastRefresh(candidate);
    if (incoming === null) return "ignored";
    const { source } = await this.prepare();
    const target = join(source, "auth.json");
    const current = lastRefresh(await readFile(target, "utf8"));
    if (current !== null && incoming <= current) return "ignored";
    const temporary = join(source, `.auth-${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, candidate, { mode: 0o600 });
      await rename(temporary, target);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
    return "saved";
  }

  /** The stored login can no longer refresh: only a new device-code login recovers it. */
  async markLoginRequired(): Promise<void> {
    await mkdir(this.home, { recursive: true, mode: 0o700 });
    const marker = join(this.home, "login-required");
    await writeFile(marker, "", { mode: 0o600 });
    // Same-millisecond saves must still count as "newer than the login".
    const now = new Date(Date.now() + 1);
    await utimes(marker, now, now);
  }

  /** "login_required" until a new login rewrites `auth.json` after the marker. */
  async status(): Promise<CodexLoginStatus> {
    try {
      const marker = await stat(join(this.home, "login-required"));
      const auth = await stat(join(this.home, "auth.json")).catch(() => null);
      return auth && auth.mtimeMs > marker.mtimeMs ? "active" : "login_required";
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "active";
      throw error;
    }
  }
}
