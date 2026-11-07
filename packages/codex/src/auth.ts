import { chmod, copyFile, cp, mkdir, readdir, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ContainerCredentials } from "@overlord/core";

/** Share one writable Codex session across tasks without mounting the host home. */
export class CodexChatGptCredentials implements ContainerCredentials {
  constructor(
    private readonly dataDir: string,
    private readonly source = process.env.OVERLORD_CODEX_AUTH_FILE ??
      join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json"),
  ) {}

  async prepare(): Promise<{ source: string; target: string; env: string; skillsSource: string }> {
    const home = resolve(this.dataDir, "codex-home");
    const skillsSource = resolve(this.dataDir, "skills");
    const destination = join(home, "auth.json");
    await mkdir(home, { recursive: true, mode: 0o700 });
    await mkdir(skillsSource, { recursive: true, mode: 0o700 });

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

    const skillsTarget = join(home, "skills");
    await mkdir(skillsTarget, { recursive: true, mode: 0o700 });
    const skills = await readdir(skillsSource, { withFileTypes: true });
    const names = new Set(skills.map((skill) => skill.name));
    for (const old of await readdir(skillsTarget, { withFileTypes: true })) {
      if (!old.isDirectory() || names.has(old.name)) continue;
      const marker = join(skillsTarget, old.name, ".overlord-managed");
      if (
        await stat(marker).then(
          () => true,
          () => false,
        )
      )
        await rm(join(skillsTarget, old.name), { recursive: true });
    }
    for (const skill of skills) {
      if (!skill.isDirectory() || !/^[a-z][a-z0-9-]{0,63}$/.test(skill.name)) continue;
      await cp(join(skillsSource, skill.name), join(skillsTarget, skill.name), {
        recursive: true,
        force: true,
      });
    }
    return { source: home, target: "/overlord/codex-home", env: "CODEX_HOME", skillsSource };
  }
}
