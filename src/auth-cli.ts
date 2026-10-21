import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { CodexChatGptCredentials } from "./integrations/codex/auth.js";

type CommandResult = { exitCode: number; output: string };

function command(
  bin: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  interactive = false,
  input?: string,
): Promise<CommandResult> {
  return new Promise((resolveCommand, reject) => {
    const child = spawn(bin, args, {
      env,
      stdio: interactive ? "inherit" : [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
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
    if (input !== undefined) child.stdin?.end(input);
  });
}

function githubEnv(dataDir: string): NodeJS.ProcessEnv {
  return { ...process.env, GH_CONFIG_DIR: join(dataDir, "github") };
}

export async function credentialStatus(
  dataDir: string,
): Promise<{ codex: boolean; github: boolean }> {
  const codex = await command("codex", ["login", "status"], {
    ...process.env,
    CODEX_HOME: join(dataDir, "codex-home"),
  });
  const github = await command("gh", ["auth", "status"], githubEnv(dataDir));
  return {
    codex: codex.exitCode === 0 && /Logged in using ChatGPT/i.test(codex.output),
    github: github.exitCode === 0,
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
      const login = await command(
        "codex",
        ["login"],
        { ...process.env, CODEX_HOME: join(dataDir, "codex-home") },
        true,
      );
      if (login.exitCode !== 0) throw new Error("Codex ChatGPT login failed");
    }
  }

  if (!status.github) {
    const hostEnv = { ...process.env };
    delete hostEnv.GH_CONFIG_DIR;
    const host = await command("gh", ["auth", "status"], hostEnv);
    if (host.exitCode === 0) {
      const token = await command("gh", ["auth", "token"], hostEnv);
      if (token.exitCode !== 0 || !token.output.trim())
        throw new Error("GitHub token import failed");
      const imported = await command(
        "gh",
        ["auth", "login", "--hostname", "github.com", "--with-token"],
        githubEnv(dataDir),
        false,
        `${token.output.trim()}\n`,
      );
      if (imported.exitCode !== 0) throw new Error("GitHub token import failed");
    } else {
      const login = await command("gh", ["auth", "login"], githubEnv(dataDir), true);
      if (login.exitCode !== 0) throw new Error("GitHub login failed");
    }
  }

  const helper = await command("gh", ["auth", "setup-git"], githubEnv(dataDir));
  if (helper.exitCode !== 0) throw new Error(`GitHub Git setup failed: ${helper.output.trim()}`);

  status = await credentialStatus(dataDir);
  if (!status.codex || !status.github) throw new Error("Overlord credentials incomplete");
}

const action = process.argv[2];
const dataDir = resolve(process.env.OVERLORD_DATA_DIR ?? ".overlord");

if (action === "setup") await setupCredentials(dataDir);
else if (action !== "status") throw new Error("Usage: npm run auth -- setup|status");

const status = await credentialStatus(dataDir);
console.log(`Codex ChatGPT: ${status.codex ? "ready" : "missing"}`);
console.log(`GitHub: ${status.github ? "ready" : "missing"}`);
if (!status.codex || !status.github) process.exitCode = 1;
