import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { CodexChatGptCredentials, codexCommand } from "@overlord/codex";
import { GitHubAppAuth } from "@overlord/github";

type CommandResult = { exitCode: number; output: string };

function command(
  bin: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  interactive = false,
): Promise<CommandResult> {
  return new Promise((resolveCommand, reject) => {
    const child = spawn(bin, args, {
      env,
      stdio: interactive ? "inherit" : ["ignore", "pipe", "pipe"],
    });
    let output = "";
    if (!interactive) {
      child.stdout?.on("data", (chunk) => {
        output += String(chunk);
      });
      child.stderr?.on("data", (chunk) => {
        output += String(chunk);
      });
    }
    child.on("error", reject);
    child.on("close", (code) => resolveCommand({ exitCode: code ?? 1, output }));
  });
}

export async function credentialStatus(
  dataDir: string,
): Promise<{ codex: boolean; github: boolean }> {
  const [bin, args] = codexCommand(["login", "status"]);
  const codex = await command(bin, args, {
    ...process.env,
    CODEX_HOME: join(dataDir, "codex-home"),
  });
  const github = new GitHubAppAuth(dataDir);
  await github.load();
  return {
    codex: codex.exitCode === 0 && /Logged in using ChatGPT/i.test(codex.output),
    github: github.status().configured,
  };
}

export async function setupCredentials(dataDir: string): Promise<void> {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const credentials = new CodexChatGptCredentials(dataDir);
  let status = await credentialStatus(dataDir);

  if (!status.codex) {
    try {
      await credentials.prepare();
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("login missing")) throw error;
    }
    status = await credentialStatus(dataDir);
    if (!status.codex) {
      const [bin, args] = codexCommand(["login"]);
      const login = await command(
        bin,
        args,
        { ...process.env, CODEX_HOME: join(dataDir, "codex-home") },
        true,
      );
      if (login.exitCode !== 0) throw new Error("Codex ChatGPT login failed");
    }
  }

  status = await credentialStatus(dataDir);
  if (!status.codex) throw new Error("Codex ChatGPT login failed");
}

const action = process.argv[2];
const dataDir = resolve(process.env.OVERLORD_DATA_DIR ?? ".overlord");

if (action === "setup") await setupCredentials(dataDir);
else if (action !== "status") throw new Error("Usage: npm run auth -- setup|status");

const status = await credentialStatus(dataDir);
console.log(`Codex ChatGPT: ${status.codex ? "ready" : "missing"}`);
console.log(`GitHub App: ${status.github ? "ready" : "configure at /setup"}`);
if (!status.codex || !status.github) process.exitCode = 1;
