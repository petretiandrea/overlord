import { chmod, copyFile, mkdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export interface ContainerCredentials {
  prepare(): Promise<{ source: string; target: string; env: string }>;
}

/** Share one writable Codex session across tasks without mounting the host home. */
export class CodexChatGptCredentials implements ContainerCredentials {
  constructor(
    private readonly dataDir: string,
    private readonly source = process.env.OVERLORD_CODEX_AUTH_FILE ??
      join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json"),
  ) {}

  async prepare(): Promise<{ source: string; target: string; env: string }> {
    const home = resolve(this.dataDir, "codex-home");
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

    return { source: home, target: "/overlord/codex-home", env: "CODEX_HOME" };
  }
}
