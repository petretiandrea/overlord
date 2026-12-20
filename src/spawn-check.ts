import express from "express";
import type { EnvironmentBlueprint, ReadinessCheck } from "@overlord/core/domain";
import type { BackendCatalog } from "./backend-catalog.js";

export type CheckStatus = ReadinessCheck["status"];
export type SpawnCheck = ReadinessCheck;
export interface SpawnCheckResult {
  /** True when an agent could start: no check is a problem (warnings and building do not block). */
  ready: boolean;
  checks: SpawnCheck[];
}

type Provider = "codex" | "claude";
export interface SpawnCheckDeps {
  backends: BackendCatalog;
  environment(id: string): {
    id: string;
    backend: string;
    blueprint?: EnvironmentBlueprint;
    configuration: Record<string, unknown>;
  } | null;
  agents(): { id: string; name: string; enabled: boolean; provider: Provider }[];
  execution(): { allowedCredentials: string[]; allowedActions: string[] };
  claudeConfigured(): Promise<boolean>;
  codexLoggedIn(): Promise<boolean>;
  githubConfigured(): boolean;
  /** Where a failed background image build is reported. */
  onImageBuildError?(error: unknown): void;
}

const loginCredential: Record<Provider, string> = { codex: "codex.login", claude: "claude.login" };
const providerName: Record<Provider, string> = { codex: "Codex", claude: "Claude Code" };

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
      label: "Ambiente",
      status: "problem",
      detail: `L'ambiente «${input.environmentId}» non esiste.`,
      fix: "Sceglilo o crealo in Ambienti.",
    });
    return { ready: false, checks };
  }

  const agents = deps
    .agents()
    .filter((agent) => agent.enabled && (!input.agentId || agent.id === input.agentId));
  if (input.agentId && !agents.length)
    add({
      id: "agent",
      label: "Agente",
      status: "problem",
      detail: `L'agente «${input.agentId}» non esiste o è disattivato.`,
      fix: "Attivalo o sceglilo in Agenti.",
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
      label: "Ambiente",
      status: "problem",
      detail: "Manca il blueprint: un ambiente di questo backend è definito solo da quello.",
      fix: "Apri l'ambiente in Ambienti, imposta immagine di base e comandi, poi salva.",
    });
  else if (blueprintRequired && extra.length)
    add({
      id: "environment",
      label: "Ambiente",
      status: "problem",
      detail: `Impostazioni non ammesse: ${extra.join(", ")}.`,
      fix: "Rimuovile e salva l'ambiente.",
    });
  else
    add({
      id: "environment",
      label: "Ambiente",
      status: "ok",
      detail: `«${environment.id}» ha una definizione valida.`,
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
    const name = providerName[provider];
    if (!policy.allowedCredentials.includes(loginCredential[provider]))
      add({
        id: `allowed-${provider}`,
        label: `Permesso ${name}`,
        status: "problem",
        detail: `La configurazione non permette l'accesso a ${name} (manca ${loginCredential[provider]} in execution.allowedCredentials).`,
        fix: "Aggiungilo alla configurazione e riavvia Overlord.",
      });
    const present =
      provider === "claude" ? await deps.claudeConfigured() : await deps.codexLoggedIn();
    add({
      id: `login-${provider}`,
      label: `Accesso ${name}`,
      status: present ? "ok" : "problem",
      detail: present ? `${name} è collegato.` : `${name} non ha credenziali.`,
      ...(present ? {} : { fix: "Collegalo in Connessioni." }),
    });
  }
  if (input.agentId === undefined && !providers.length)
    add({
      id: "agent",
      label: "Agente",
      status: "problem",
      detail: "Non c'è nessun agente attivo.",
      fix: "Creane uno in Agenti.",
    });

  // 3. The image: built, current, and carrying the tools the agent runs.
  const images = deps.backends.imagesOf(environment.backend);
  if (blueprintRequired && environment.blueprint && images) {
    const tools = ["git", "gh", "node", ...providers];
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
        label: "Immagine",
        status: "building",
        detail: "L'immagine è in costruzione: la prima volta può richiedere alcuni minuti.",
        fix: "Aspetta e ripeti la verifica.",
      });
    else if (image.state === "missing" || image.state === "stale")
      add({
        id: "image",
        label: "Immagine",
        status: "problem",
        detail:
          image.state === "missing"
            ? "L'immagine non è ancora stata costruita."
            : "L'immagine è costruita su una base che nel frattempo è cambiata.",
        fix: "Premi «Costruisci immagine»: parte in background.",
      });
    else if (image.missing.length)
      add({
        id: "image",
        label: "Immagine",
        status: "problem",
        detail: `Nell'immagine mancano: ${image.missing.join(", ")}.`,
        fix: "Usa come base overlord-default:codex-node24, oppure installali nei comandi di preparazione.",
      });
    else
      add({
        id: "image",
        label: "Immagine",
        status: "ok",
        detail: "Costruita e aggiornata, con git, gh, node e il programma dell'agente.",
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
        ? "L'agente può clonare, pubblicare e usare gh con un token temporaneo."
        : !github
          ? "La GitHub App non è configurata: l'agente non può usare i repository."
          : "La configurazione non permette l'uso di GitHub all'agente (github.write, repository.write, github.cli).",
    ...(github && allowed
      ? {}
      : { fix: "Collega la App in Connessioni o completa la configurazione." }),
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
        res.status(400).json({ error: "environmentId richiesto" });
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
