import { randomBytes } from "node:crypto";
import express from "express";
import { EnvironmentError } from "@overlord/core/domain";
import { GitHubAppAuth } from "./auth.js";

export function createGitHubAuthIntegration(
  auth: GitHubAppAuth,
  projects: () =>
    { id: string; repository: string }[] | Promise<{ id: string; repository: string }[]> = () => [],
) {
  const publicRouter = express.Router();
  const protectedRouter = express.Router();
  const states = new Map<string, number>();

  protectedRouter.post("/github/app/manifest", (request, response) => {
    const body = request.body as Record<string, unknown>;
    const address = String(body?.origin ?? "");
    if (!URL.canParse(address))
      throw new EnvironmentError("policy_denied", "GitHub callback needs an origin URL");
    const origin = new URL(address);
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname);
    if (
      (origin.protocol !== "https:" && !(origin.protocol === "http:" && local)) ||
      origin.pathname !== "/" ||
      origin.username ||
      origin.password ||
      origin.search ||
      origin.hash
    )
      throw new EnvironmentError(
        "policy_denied",
        "GitHub callback needs HTTPS or local loopback origin",
      );
    const name = String(body?.name ?? "Overlord").trim();
    if (!name || name.length > 50 || /https?:\/\//i.test(name))
      throw new EnvironmentError("policy_denied", "Invalid GitHub App name");
    const owner = String(body?.owner ?? "").trim();
    if (owner && !/^[A-Za-z0-9-]+$/.test(owner))
      throw new EnvironmentError("policy_denied", "Invalid GitHub organization");
    for (const [state, created] of states)
      if (Date.now() - created > 10 * 60_000) states.delete(state);
    const state = randomBytes(24).toString("hex");
    states.set(state, Date.now());
    const callback = new URL(`/github/app/callback/${state}`, origin);
    const manifest = {
      name,
      url: origin.protocol === "https:" ? origin.origin : "https://github.com",
      redirect_url: callback.href,
      hook_attributes: { url: "https://example.com/overlord-webhook", active: false },
      public: false,
      default_permissions: {
        contents: "write",
        pull_requests: "write",
        issues: "write",
        checks: "read",
        statuses: "read",
        actions: "read",
      },
      default_events: [],
    };
    const action = owner
      ? `https://github.com/organizations/${encodeURIComponent(owner)}/settings/apps/new`
      : "https://github.com/settings/apps/new";
    response.json({ action, manifest });
  });

  publicRouter.get("/github/app/callback/:state", async (request, response) => {
    const state = String(request.params.state);
    const created = states.get(state);
    states.delete(state);
    if (!created || Date.now() - created > 10 * 60_000)
      throw new EnvironmentError("policy_denied", "Invalid GitHub App state");
    const code = String(request.query.code ?? "");
    await auth.configureFromManifest(code);
    response
      .type("html")
      .send(
        '<!doctype html><html lang="en"><meta charset="utf-8"><title>GitHub App connected</title><body><h1>GitHub App connected</h1><p>Return to the Overlord setup tab and install the app on your repositories.</p></body></html>',
      );
  });

  protectedRouter.get("/github/app/status", (_request, response) => {
    response.json(auth.status());
  });

  protectedRouter.post("/github/app/config", async (request, response) => {
    const body = request.body as Record<string, unknown>;
    if (typeof body?.appId !== "string" || typeof body?.privateKey !== "string")
      throw new EnvironmentError("policy_denied", "GitHub App ID and private key required");
    const app = await auth.configure({ appId: body.appId, privateKey: body.privateKey });
    response.json({ configured: true, slug: app.slug });
  });

  protectedRouter.get("/github/app/install-url", async (_request, response) => {
    response.json({ url: await auth.installationUrl() });
  });

  protectedRouter.get("/github/app/projects", async (_request, response) => {
    response.json(
      await Promise.all(
        (await projects()).map(async (project) => {
          try {
            if (!auth.status().configured) throw new Error("GitHub App not configured");
            await auth.environment(project.repository);
            return { id: project.id, installed: true };
          } catch (error) {
            return {
              id: project.id,
              installed: false,
              error: error instanceof Error ? error.message : String(error),
            };
          }
        }),
      ),
    );
  });

  return { publicRouter, protectedRouter, close: async () => states.clear() };
}
