import express from "express";
import {
  loginCredential,
  type EnvironmentBlueprint,
  type ReadinessCheck,
  type RuntimeCatalog,
} from "@overlord/core/domain";
import type { BackendCatalog } from "./backend-catalog.js";

export type CheckStatus = ReadinessCheck["status"];
export type SpawnCheck = ReadinessCheck;
export interface SpawnCheckResult {
  /** True when an agent could start: no check is a problem (warnings and building do not block). */
  ready: boolean;
  checks: SpawnCheck[];
}

export interface SpawnCheckDeps {
  backends: BackendCatalog;
  environment(id: string): {
    id: string;
    backend: string;
    blueprint?: EnvironmentBlueprint;
    configuration: Record<string, unknown>;
  } | null;
  agents(): { id: string; name: string; enabled: boolean; provider: string }[];
  runtimes: RuntimeCatalog;
  execution(): { allowedCredentials: string[]; allowedActions: string[] };
  /** Whether the runtime's login can authenticate an execution. */
  loggedIn(runtime: string): Promise<boolean>;
  githubConfigured(): boolean;
  /** Where a failed background image build is reported. */
  onImageBuildError?(error: unknown): void;
}

/**
 * Everything an agent needs in order to start, checked before it starts, so problems come out
 * together and in plain words instead of one per failed attempt.
 */
export async function spawnCheck(
  deps: SpawnCheckDeps,
  input: { environmentId: string; agentId?: string; build?: boolean },
  signal: AbortSignal,
): Promise<SpawnCheckResult> {
  const checks: SpawnCheck[] = [];
  const add = (check: SpawnCheck) => checks.push(check);

  const environment = deps.environment(input.environmentId);
  if (!environment) {
    add({
      id: "environment",
      label: "Environment",
      status: "problem",
      detail: `Environment "${input.environmentId}" does not exist.`,
      fix: "Choose or create it in Environments.",
    });
    return { ready: false, checks };
  }

  const agents = deps
    .agents()
    .filter((agent) => agent.enabled && (!input.agentId || agent.id === input.agentId));
  if (input.agentId && !agents.length)
    add({
      id: "agent",
      label: "Agent",
      status: "problem",
      detail: `Agent "${input.agentId}" does not exist or is disabled.`,
      fix: "Enable or choose it in Agents.",
    });
  const providers = [...new Set(agents.map((agent) => agent.provider))];

  // 1. The environment definition itself.
  const extra = Object.keys(environment.configuration).filter(
    (key) => key !== "user" && key !== "image",
  );
  const blueprintRequired = deps.backends.requiresBlueprint(environment.backend);
  if (blueprintRequired && !environment.blueprint)
    add({
      id: "environment",
      label: "Environment",
      status: "problem",
      detail: "Blueprint missing: an environment on this backend is defined only by its blueprint.",
      fix: "Open the environment in Environments, set the base image and commands, then save.",
    });
  else if (blueprintRequired && extra.length)
    add({
      id: "environment",
      label: "Environment",
      status: "problem",
      detail: `Settings not allowed: ${extra.join(", ")}.`,
      fix: "Remove them and save the environment.",
    });
  else
    add({
      id: "environment",
      label: "Environment",
      status: "ok",
      detail: `"${environment.id}" has a valid definition.`,
    });

  // What the backend's own startup preflight found (shared filesystem, cluster access...).
  for (const check of deps.backends.readinessOf(environment.backend)) add(check);

  // Per-environment probe of the backend (e.g. Kubernetes admission dry-run).
  if (environment.blueprint)
    for (const check of await deps.backends.checkEnvironment(
      environment.backend,
      environment.blueprint,
      signal,
    ))
      add(check);

  // 2. The agent credentials: allowed by policy, and actually present.
  const policy = deps.execution();
  for (const provider of providers) {
    const runtime = deps.runtimes.find(provider);
    if (!runtime) {
      add({
        id: `engine-${provider}`,
        label: "Engine",
        status: "problem",
        detail: `The engine "${provider}" is not available in this installation.`,
        fix: "Choose another engine in Agents.",
      });
      continue;
    }
    const { name } = runtime;
    const credential = loginCredential(provider);
    if (!policy.allowedCredentials.includes(credential))
      add({
        id: `allowed-${provider}`,
        label: `${name} permission`,
        status: "problem",
        detail: `The configuration does not allow access to ${name} (${credential} is missing from execution.allowedCredentials).`,
        fix: "Add it to the configuration and restart Overlord.",
      });
    const present = await deps.loggedIn(provider);
    add({
      id: `login-${provider}`,
      label: `${name} login`,
      status: present ? "ok" : "problem",
      detail: present ? `${name} is connected.` : `${name} has no credentials.`,
      ...(present ? {} : { fix: "Connect it in Connections." }),
    });
  }
  if (input.agentId === undefined && !providers.length)
    add({
      id: "agent",
      label: "Agent",
      status: "problem",
      detail: "There is no active agent.",
      fix: "Create one in Agents.",
    });

  // 3. The image: built, current, and carrying the tools the agent runs.
  const images = deps.backends.imagesOf(environment.backend);
  if (blueprintRequired && environment.blueprint && images) {
    const executables = providers.flatMap((id) => deps.runtimes.find(id)?.executable ?? []);
    const tools = ["git", "gh", "node", ...executables];
    let image = await images.check(environment.blueprint, tools, signal);
    if (input.build && (image.state === "missing" || image.state === "stale")) {
      // Background: the build can take minutes and outlives this request.
      images
        .prepare(environment.blueprint, AbortSignal.timeout(3_600_000))
        .catch(
          deps.onImageBuildError ??
            ((error) => console.error("Environment image build failed:", error)),
        );
      image = { state: "building", missing: [] };
    }
    if (image.state === "building")
      add({
        id: "image",
        label: "Image",
        status: "building",
        detail: "The image is being built: the first time it can take a few minutes.",
        fix: "Wait and run the check again.",
      });
    else if (image.state === "missing" || image.state === "stale")
      add({
        id: "image",
        label: "Image",
        status: "problem",
        detail:
          image.state === "missing"
            ? "The image has not been built yet."
            : "The image was built on a base that has since changed.",
        fix: 'Press "Build image": it runs in the background.',
      });
    else if (image.missing.length)
      add({
        id: "image",
        label: "Image",
        status: "problem",
        detail: `Missing from the image: ${image.missing.join(", ")}.`,
        fix: "Use overlord-default:codex-node24 as the base, or install them in the setup commands.",
      });
    else
      add({
        id: "image",
        label: "Image",
        status: "ok",
        detail: "Built and up to date, with git, gh, node and the agent program.",
      });
  }

  // 4. GitHub: optional, so a gap is a warning rather than a blocker.
  const github = deps.githubConfigured();
  const allowed =
    policy.allowedCredentials.includes("github.write") &&
    policy.allowedCredentials.includes("repository.write") &&
    policy.allowedActions.includes("github.cli");
  add({
    id: "github",
    label: "GitHub",
    status: github && allowed ? "ok" : "warning",
    detail:
      github && allowed
        ? "The agent can clone, publish and use gh with a temporary token."
        : !github
          ? "The GitHub App is not configured: the agent cannot use repositories."
          : "The configuration does not allow the agent to use GitHub (github.write, repository.write, github.cli).",
    ...(github && allowed
      ? {}
      : { fix: "Connect the App in Connections or complete the configuration." }),
  });

  return { ready: checks.every((check) => check.status !== "problem"), checks };
}

export function spawnCheckHttp(deps: SpawnCheckDeps) {
  const protectedRouter = express.Router();
  protectedRouter.get("/spawn-check", async (req, res, next) => {
    try {
      const environmentId =
        typeof req.query.environmentId === "string" ? req.query.environmentId : "";
      if (!environmentId) {
        res.status(400).json({ error: "environmentId required" });
        return;
      }
      res.json(
        await spawnCheck(
          deps,
          {
            environmentId,
            agentId: typeof req.query.agentId === "string" ? req.query.agentId : undefined,
            build: req.query.build === "1",
          },
          AbortSignal.timeout(120000),
        ),
      );
    } catch (error) {
      next(error);
    }
  });
  return { protectedRouter, close: async () => {} };
}
