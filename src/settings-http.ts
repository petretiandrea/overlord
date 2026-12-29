import express from "express";
import { ZodError } from "zod";
import { EnvironmentError } from "@overlord/core/domain";
import { builtinBackends } from "./backend-plugins.js";
import {
  editableSections,
  type DatabaseConfigurationStore,
  type EditableSection,
} from "./orchestration-config-store.js";

export interface SettingsControl {
  /** Executions running or waiting; the controller restarts only when this is zero. */
  busy(): number;
  restart(): void;
}

/**
 * Console API for the controller's settings (ADR 0023): execution limits, the security perimeter,
 * GitHub permissions, retention and remote backends. Environments, workspaces and integrations have
 * their own pages; Profiles, intake rules and agents have their own stores.
 */
export function settingsHttp(configuration: DatabaseConfigurationStore, control: SettingsControl) {
  const protectedRouter = express.Router();
  const view = async () => {
    const settings = await configuration.load();
    return {
      revision: settings.revision,
      sections: Object.fromEntries(editableSections.map((section) => [section, settings[section]])),
      pendingRestart: configuration.pendingRestart(),
      /** What the `backends` section can switch on and off. */
      backends: builtinBackends.map(({ id, label }) => ({ id, label })),
    };
  };
  protectedRouter.get("/settings", async (_request, response) => {
    response.json(await view());
  });
  protectedRouter.get("/settings/audit", (request, response) => {
    response.json({ entries: configuration.audit(Number(request.query.limit ?? 50) || 50) });
  });
  protectedRouter.put("/settings/:section", async (request, response) => {
    const section = String(request.params.section) as EditableSection;
    if (!editableSections.includes(section)) {
      response.status(404).json({ error: "Settings section not found" });
      return;
    }
    if (!Number.isSafeInteger(request.body?.expectedRevision)) {
      response.status(400).json({ error: "expectedRevision required" });
      return;
    }
    const value = request.body.value;
    if (section === "execution" && (!value || typeof value !== "object" || Array.isArray(value))) {
      response.status(400).json({ error: "execution takes an object with the keys to change" });
      return;
    }
    await configuration.updateSettings((settings) => {
      // `execution` changes key by key; every other section is replaced as a whole.
      (settings as Record<string, unknown>)[section] =
        section === "execution" ? { ...settings.execution, ...value } : value;
    }, request.body.expectedRevision);
    response.json(await view());
  });
  protectedRouter.post("/settings/restart", (_request, response) => {
    const busy = control.busy();
    if (busy > 0) {
      response.status(409).json({
        error: `${busy} execution${busy === 1 ? " is" : "s are"} running or waiting; restart when they are done`,
      });
      return;
    }
    response.status(202).json({ restarting: true });
    setTimeout(() => control.restart(), 300).unref();
  });
  const errors: express.ErrorRequestHandler = (error, _request, response, next) => {
    if (error instanceof ZodError)
      response.status(400).json({
        error: error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "),
      });
    else if (error instanceof EnvironmentError)
      response
        .status(error.code === "conflict" ? 409 : error.code === "not_found" ? 404 : 422)
        .json({ error: error.message });
    else next(error);
  };
  protectedRouter.use(errors);
  return { protectedRouter, close: async () => {} };
}
