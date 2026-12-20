import express from "express";
import { EnvironmentError } from "@overlord/core/domain";
import type { SqliteExecutionRepository } from "@overlord/core/adapters/sqlite-executions";
import type { BackendCatalog } from "./backend-catalog.js";
import type { FileBindingConfigurationStore } from "./orchestration-config-store.js";

export interface EngineControl {
  setDraining(value: boolean): void;
  isDraining(): boolean;
  activeJobs(): number;
}
export function routingHttp(
  configuration: FileBindingConfigurationStore,
  repository: SqliteExecutionRepository,
  control?: EngineControl,
  backends?: BackendCatalog,
) {
  const router = express.Router();
  router.get("/backends", (_request, response) => {
    response.json(
      (backends?.list() ?? []).map(({ key, capabilities, workspaceProvider }) => ({
        key,
        capabilities,
        workspaceProvider,
      })),
    );
  });
  for (const method of ["put", "delete"] as const)
    router[method]("/definitions/:collection/:id", async (request, response) => {
      const collection = String(request.params.collection);
      if (collection !== "workspaces" && collection !== "environments") {
        response.status(404).json({ error: "Catalogo non trovato" });
        return;
      }
      if (!Number.isSafeInteger(request.body?.expectedRevision)) {
        response.status(400).json({ error: "expectedRevision required" });
        return;
      }
      const id = String(request.params.id);
      const next = await configuration.updateRouting((config) => {
        const previous = config[collection].find((entry) => entry.id === id);
        if (method === "delete") {
          if (!previous) throw new EnvironmentError("not_found", "Definizione non trovata");
          if (collection === "workspaces")
            config.workspaces = config.workspaces.filter((entry) => entry.id !== id);
          else config.environments = config.environments.filter((entry) => entry.id !== id);
        } else {
          const definition = request.body.definition;
          if (!definition || definition.id !== id)
            throw new EnvironmentError("policy_denied", "ID definizione non corrisponde");
          if (collection === "environments" && backends?.requiresBlueprint(definition.backend)) {
            const extra = Object.keys(definition.configuration ?? {}).filter(
              (key) => key !== "user",
            );
            if (!definition.blueprint)
              throw new EnvironmentError(
                "policy_denied",
                "Questo ambiente si definisce con il suo blueprint (immagine di base, installazione, setup, verifica).",
              );
            if (extra.length)
              throw new EnvironmentError(
                "policy_denied",
                `Impostazioni non più supportate: ${extra.join(", ")}. L'immagine va nel blueprint; in configuration resta solo user.`,
              );
          }
          if (collection === "workspaces")
            config.workspaces = [
              ...config.workspaces.filter((entry) => entry.id !== id),
              { ...definition, version: (previous?.version ?? 0) + 1 },
            ];
          else
            config.environments = [
              ...config.environments.filter((entry) => entry.id !== id),
              { ...definition, version: (previous?.version ?? 0) + 1 },
            ];
        }
      }, request.body.expectedRevision);
      response.json({ configuration: next, editable: true });
    });
  for (const [path, value] of [
    ["drain", true],
    ["resume", false],
  ] as const)
    router.post("/engine/" + path, (_request, response) => {
      if (!control) {
        response.status(409).json({ error: "Motore non attivo" });
        return;
      }
      control.setDraining(value);
      response.json({ draining: control.isDraining(), active: control.activeJobs() });
    });
  router.get("/engine/status", async (_request, response) => {
    const config = await configuration.load();
    response.json({
      engine: "v2",
      draining: control?.isDraining() ?? false,
      active: control?.activeJobs() ?? 0,
      enabled: config.execution.enabled,
      pending: repository
        .listExecutions()
        .filter((entry) => ["queued", "provisioning", "running"].includes(entry.status)).length,
      unroutable: repository.listEvents().filter((entry) => entry.status === "unroutable").length,
    });
  });
  const errors: express.ErrorRequestHandler = (error, _request, response, next) => {
    if (error instanceof EnvironmentError)
      response
        .status(error.code === "conflict" ? 409 : error.code === "not_found" ? 404 : 422)
        .json({ error: error.message });
    else next(error);
  };
  router.use(errors);
  return router;
}
