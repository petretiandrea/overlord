import express from "express";
import { z } from "zod";
import { parseAllDocuments, stringify } from "yaml";
import { RegistryError, validateEntity, type RegistryKind } from "@overlord/core/domain";
import type { SqliteRegistryRepository } from "@overlord/core/adapters/sqlite-registry";

const KINDS: Record<string, RegistryKind> = { agents: "agent", skills: "skill", tools: "tool" };
const importRequest = z.strictObject({ yaml: z.string().min(1).max(2_000_000) });
const stateRequest = z.strictObject({ state: z.enum(["active", "retired"]) });

/** The definition as a file: no version or state, because an import always creates the next draft. */
function toFile(entity: Record<string, unknown>) {
  const rest = { ...entity };
  delete rest.version;
  delete rest.state;
  return rest;
}

/**
 * Admin API for the agent registry (ADR 0019). Definitions travel as YAML documents so they can live in
 * git and be reviewed in a PR; the database stays the source for execution.
 */
export function registryHttp(registry: SqliteRegistryRepository) {
  const router = express.Router();
  const kindOf = (value: unknown): RegistryKind => {
    const kind = KINDS[String(value)];
    if (!kind) throw new RegistryError("invalid", "Unknown registry collection");
    return kind;
  };

  router.get("/registry/agents/find", (request, response) => {
    const runtime = request.query.runtime;
    if (runtime !== undefined && runtime !== "codex" && runtime !== "claude")
      throw new RegistryError("invalid", "Invalid runtime");
    response.json({
      agents: registry.find({
        ...(typeof request.query.role === "string" && { role: request.query.role }),
        ...(typeof request.query.capability === "string" && {
          capability: request.query.capability,
        }),
        ...(runtime !== undefined && { runtime }),
      }),
    });
  });

  router.post("/registry/import", (request, response) => {
    const parsed = importRequest.safeParse(request.body);
    if (!parsed.success) throw new RegistryError("invalid", "Body must be { yaml }");
    const documents = parseAllDocuments(parsed.data.yaml);
    const errors = documents.flatMap((document) => document.errors.map((error) => error.message));
    if (errors.length) throw new RegistryError("invalid", "Invalid YAML: " + errors[0]);
    const values = documents.map((document) => document.toJS()).filter((value) => value != null);
    if (!values.length || values.length > 100)
      throw new RegistryError("invalid", "Provide 1 to 100 documents");
    // All or nothing: validate every document before storing any, so a bad file imports nothing.
    const created = [];
    const probe = (value: unknown) => {
      const record = (value ?? {}) as Record<string, unknown>;
      if (record.version !== undefined || record.state !== undefined)
        throw new RegistryError(
          "invalid",
          "Files carry no version or state: import creates a draft",
        );
      return value;
    };
    values.forEach((value) => validateEntity(probe(value)));
    for (const value of values) created.push(registry.create(value));
    response.status(201).json({ created });
  });

  router.get("/registry/:collection", (request, response) => {
    const kind = kindOf(request.params.collection);
    const state = request.query.state;
    if (state !== undefined && state !== "draft" && state !== "active" && state !== "retired")
      throw new RegistryError("invalid", "Invalid state");
    response.json({ entities: registry.list(kind, state) });
  });

  router.get("/registry/:collection/:id", (request, response) => {
    const kind = kindOf(request.params.collection);
    const version = request.query.version === undefined ? undefined : Number(request.query.version);
    if (version !== undefined && !Number.isInteger(version)) {
      response.status(404).json({ error: "Not found" });
      return;
    }
    const entity = registry.get(kind, String(request.params.id), version);
    if (!entity) response.status(404).json({ error: "Not found" });
    else response.json(entity);
  });

  router.get("/registry/:collection/:id/export", (request, response) => {
    const kind = kindOf(request.params.collection);
    const version = request.query.version === undefined ? undefined : Number(request.query.version);
    const entity =
      version !== undefined && !Number.isInteger(version)
        ? undefined
        : registry.get(kind, String(request.params.id), version);
    if (!entity) {
      response.status(404).json({ error: "Not found" });
      return;
    }
    response
      .type("text/yaml")
      .send(stringify(toFile(entity as unknown as Record<string, unknown>)));
  });

  router.post("/registry/:collection/:id/:version/state", (request, response) => {
    const kind = kindOf(request.params.collection);
    const version = Number(request.params.version);
    const body = stateRequest.safeParse(request.body);
    if (!Number.isInteger(version) || !body.success)
      throw new RegistryError("invalid", "Invalid version or state");
    response.json(registry.setState(kind, String(request.params.id), version, body.data.state));
  });

  const errors: express.ErrorRequestHandler = (error, _request, response, next) => {
    if (error instanceof RegistryError)
      response
        .status(error.code === "invalid_transition" ? 409 : 422)
        .json({ error: error.message });
    else next(error);
  };
  router.use(errors);
  return router;
}
