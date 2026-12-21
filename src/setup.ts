import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import express from "express";
import { codexCommand } from "@overlord/codex";
import type { HttpExtension } from "./server.js";

type LoginJob = {
  provider: "codex";
  state: "running" | "done" | "failed";
  output: string;
  deviceCode?: string;
};

function runStatus(args: string[], env: NodeJS.ProcessEnv): Promise<string | null> {
  let bin: string;
  let commandArgs: string[];
  try {
    [bin, commandArgs] = codexCommand(args);
  } catch {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    const child = spawn(bin, commandArgs, { env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout?.on("data", (chunk) => {
      output += String(chunk);
    });
    child.stderr?.on("data", (chunk) => {
      output += String(chunk);
    });
    child.on("error", () => resolve(null));
    child.on("close", (code) => resolve(code === 0 ? output : null));
  });
}

/** Local setup UI delegates Codex login to its CLI. */
export function createSetupIntegration(
  dataDir: string,
  /** Lease state of the Codex login: active, in use by a Work, or login required (ADR 0009). */
  codexLogin?: () => Promise<{
    state: "active" | "in_use" | "login_required";
    workId: string | null;
  }>,
): HttpExtension {
  mkdirSync(join(dataDir, "codex-home"), { recursive: true, mode: 0o700 });
  const protectedRouter = express.Router();
  let job: LoginJob | null = null;
  let child: ChildProcess | null = null;

  const codexEnv = { ...process.env, CODEX_HOME: join(dataDir, "codex-home") };

  protectedRouter.get("/setup/status", async (_request, response) => {
    const codex = await runStatus(["login", "status"], codexEnv);
    const loggedIn = /Logged in using ChatGPT/i.test(codex ?? "");
    if (!codexLogin) {
      response.json({ codex: loggedIn });
      return;
    }
    const login = await codexLogin();
    response.json({ codex: loggedIn && login.state !== "login_required", login });
  });

  protectedRouter.get("/setup/job", (_request, response) => response.json(job));

  protectedRouter.post("/setup/login/:provider", (request, response) => {
    if (request.params.provider !== "codex") {
      response.status(404).json({ error: "Unknown provider" });
      return;
    }
    if (job?.state === "running") {
      response.status(409).json({ error: "Login already running" });
      return;
    }

    const [bin, args] = codexCommand(["login", "--device-auth"]);
    const current: LoginJob = { provider: "codex", state: "running", output: "Starting login…" };
    job = current;
    child = spawn(bin, args, {
      env: codexEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const append = (chunk: Buffer) => {
      current.output = (current.output + String(chunk)).slice(-8000);
      current.deviceCode = current.output.match(/\b[A-Z0-9]{4}-[A-Z0-9]{4}\b/i)?.[0];
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    child.on("error", (error) => {
      current.output += `\n${error.message}`;
      current.state = "failed";
      child = null;
    });
    child.on("close", (code) => {
      if (current.state !== "running") return;
      child = null;
      current.state = code === 0 ? "done" : "failed";
    });
    response.status(202).json({ started: "codex" });
  });

  protectedRouter.delete("/setup/job", (_request, response) => {
    if (child) child.kill();
    if (job?.state === "running") job.state = "failed";
    response.json({ cancelled: true });
  });

  return {
    protectedRouter,
    close: async () => {
      child?.kill();
    },
  };
}
