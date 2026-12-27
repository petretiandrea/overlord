/** Admin API of the registered agent runtimes: what they are, how to connect them, their models. */
import { spawn, type ChildProcess } from "node:child_process";
import express from "express";
import { loginCredential } from "@overlord/core/domain";
import type { Runtimes } from "./runtimes.js";
import type { HttpExtension } from "./server.js";

type LoginJob = {
  runtime: string;
  state: "running" | "done" | "failed";
  output: string;
  deviceCode?: string;
};

export function runtimeHttp(
  runtimes: Runtimes,
  /** The Work whose execution holds the runtime's login, or null when the login is free. */
  holder: (runtime: string) => string | null = () => null,
): HttpExtension {
  const protectedRouter = express.Router();
  let job: LoginJob | null = null;
  let child: ChildProcess | null = null;

  const describe = async (id: string) => {
    const status = await runtimes.instance(id)!.login.status();
    return {
      // Only data survives JSON: the registration's factory is dropped.
      ...runtimes.catalog.find(id)!,
      credential: loginCredential(id),
      status: { ...status, workId: holder(id) },
    };
  };
  const known = (request: express.Request, response: express.Response) => {
    const id = String(request.params.id);
    const instance = runtimes.instance(id);
    if (!instance) response.status(404).json({ error: "Unknown engine" });
    return instance && { id, instance };
  };

  protectedRouter.get("/runtimes", async (_request, response) => {
    response.json({
      runtimes: await Promise.all(runtimes.catalog.all().map(({ id }) => describe(id))),
    });
  });

  protectedRouter.get("/runtimes/:id/models", async (request, response) => {
    const found = known(request, response);
    if (!found) return;
    const suggestions = runtimes.catalog
      .find(found.id)!
      .settings.find((setting) => setting.key === "model")?.suggestions;
    response.json({
      models: found.instance.models
        ? await found.instance.models()
        : (suggestions ?? []).map((id) => ({ id })),
    });
  });

  protectedRouter.put("/runtimes/:id/credentials", async (request, response) => {
    const found = known(request, response);
    if (!found) return;
    const { login } = found.instance;
    if (!login.save || typeof request.body?.value !== "string") {
      response.status(400).json({ error: "This engine needs a token value" });
      return;
    }
    try {
      await login.save(request.body.value);
    } catch (error) {
      response.status(400).json({ error: error instanceof Error ? error.message : "Invalid" });
      return;
    }
    response.json(await describe(found.id));
  });

  protectedRouter.delete("/runtimes/:id/credentials", async (request, response) => {
    const found = known(request, response);
    if (!found) return;
    const { login } = found.instance;
    if (!login.clear) {
      response.status(400).json({ error: "This engine has no stored token" });
      return;
    }
    await login.clear();
    response.json(await describe(found.id));
  });

  /** Device-code logins are delegated to the runtime's CLI. */
  protectedRouter.post("/runtimes/:id/login", (request, response) => {
    const found = known(request, response);
    if (!found) return;
    const command = found.instance.login.deviceCommand?.();
    if (!command) {
      response.status(404).json({ error: "This engine has no device login" });
      return;
    }
    if (job?.state === "running") {
      response.status(409).json({ error: "Login already running" });
      return;
    }
    const current: LoginJob = { runtime: found.id, state: "running", output: "Starting login…" };
    job = current;
    child = spawn(command.bin, command.args, {
      env: command.env,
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
    response.status(202).json({ started: found.id });
  });

  protectedRouter.get("/runtime-login", (_request, response) => response.json(job));

  protectedRouter.delete("/runtime-login", (_request, response) => {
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
