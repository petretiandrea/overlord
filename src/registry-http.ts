import { randomUUID } from "node:crypto";
import express from "express";
import { z } from "zod";
import { parseAllDocuments, stringify } from "yaml";
import {
  RegistryError,
  validateEntity,
  type RegistryKind,
  type RuntimeCatalog,
} from "@overlord/core/domain";
import {
  SourceError,
  catalogOf,
  fetchGithubFiles,
  installSkills,
  parseSource,
  sourceKey,
  type GithubFiles,
} from "./skill-sources.js";
import {
  DEFAULT_AGENT_ID,
  type SqliteRegistryRepository,
} from "@overlord/core/adapters/sqlite-registry";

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
export function registryHttp(
  registry: Pick<
    SqliteRegistryRepository,
    | "create"
    | "list"
    | "get"
    | "find"
    | "setState"
    | "listSources"
    | "addSource"
    | "removeSource"
    | "publish"
    | "retire"
    | "agentUsage"
    | "deleteAgent"
  >,
  runtimes: RuntimeCatalog,
  options: {
    github?: GithubFiles;
    /** Profiles that name agents: they are listed with each agent and keep it from being deleted. */
    profiles?: () => { coordinator: string; allowedAgents: readonly string[] }[];
  } = {},
) {
  const { github = fetchGithubFiles(), profiles = () => [] } = options;
  const router = express.Router();
  const kindOf = (value: unknown): RegistryKind => {
    const kind = KINDS[String(value)];
    if (!kind) throw new RegistryError("invalid", "Unknown registry collection");
    return kind;
  };

  router.get("/registry/agents/find", (request, response) => {
    const runtime = request.query.runtime;
    if (runtime !== undefined && (typeof runtime !== "string" || !runtimes.find(runtime)))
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

  // Skills from a GitHub repository or marketplace. Specific paths come before `/registry/:collection`.
  const sourceBody = z.strictObject({ source: z.string().min(1).max(300) });
  const installBody = z.strictObject({
    source: z.string().min(1).max(300),
    paths: z.array(z.string().max(300)).min(1).max(50),
    prefix: z.string().max(31).optional(),
  });
  router.get("/registry/sources", (_request, response) => {
    response.json({ sources: registry.listSources() });
  });
  router.put("/registry/sources", (request, response) => {
    const body = sourceBody.safeParse(request.body);
    if (!body.success) throw new RegistryError("invalid", "Body must be { source }");
    const key = sourceKey(parseSource(body.data.source));
    registry.addSource(key);
    response.status(201).json({ source: key });
  });
  router.delete("/registry/sources", (request, response) => {
    const body = sourceBody.safeParse(request.body);
    if (!body.success) throw new RegistryError("invalid", "Body must be { source }");
    registry.removeSource(body.data.source);
    response.status(204).end();
  });
  router.post("/registry/sources/catalog", async (request, response) => {
    const body = sourceBody.safeParse(request.body);
    if (!body.success) throw new RegistryError("invalid", "Body must be { source }");
    response.json(await catalogOf(github, parseSource(body.data.source)));
  });
  router.post("/registry/sources/install", async (request, response) => {
    const body = installBody.safeParse(request.body);
    if (!body.success)
      throw new RegistryError("invalid", "Body must be { source, paths, prefix? }");
    const { source, ...rest } = body.data;
    const result = await installSkills(github, registry, {
      source: parseSource(source),
      ...rest,
    });
    // A skill that fails is data for the person installing, not an error of the request.
    response.status(result.created.length ? 201 : 200).json(result);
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
    values.forEach((value) => validateEntity(probe(value), runtimes));
    for (const value of values) created.push(registry.create(value));
    response.status(201).json({ created });
  });

  /** Saving from the console: the definition becomes the active version, or the agent is disabled. */
  const save = (id: string, body: unknown) => {
    const parsed = z.looseObject({ enabled: z.boolean().default(true) }).safeParse(body);
    if (!parsed.success) throw new RegistryError("invalid", "Body must be an agent definition");
    const { enabled, ...definition } = parsed.data;
    const input = { ...toFile(definition), kind: "agent", id };
    const saved = registry.publish(input);
    if (enabled) return saved;
    registry.retire("agent", id);
    return registry.get("agent", id, saved.version)!;
  };
  router.post("/registry/agents", (request, response) => {
    response.status(201).json(save(randomUUID(), request.body));
  });
  router.put("/registry/agents/:id", (request, response) => {
    const id = String(request.params.id);
    if (!registry.get("agent", id)) response.status(404).json({ error: "Not found" });
    else if (id === DEFAULT_AGENT_ID && request.body?.enabled === false)
      throw new RegistryError("in_use", "The default agent cannot be disabled");
    else response.json(save(id, request.body));
  });
  router.delete("/registry/agents/:id", (request, response) => {
    if (!registry.deleteAgent(String(request.params.id), profiles()))
      response.status(404).json({ error: "Not found" });
    else response.json({ deleted: true });
  });

  router.get("/registry/:collection", (request, response) => {
    const kind = kindOf(request.params.collection);
    const state = request.query.state;
    if (state !== undefined && state !== "draft" && state !== "active" && state !== "retired")
      throw new RegistryError("invalid", "Invalid state");
    const entities = registry.list(kind, state);
    if (kind !== "agent") {
      response.json({ entities });
      return;
    }
    const named = profiles();
    response.json({
      entities,
      usage: Object.fromEntries(
        [...new Set(entities.map((entity) => entity.id))].map((id) => [
          id,
          registry.agentUsage(id, named),
        ]),
      ),
    });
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
    if (error instanceof SourceError)
      response.status(error.code === "invalid_source" ? 422 : 502).json({ error: error.message });
    else if (error instanceof RegistryError)
      response
        .status(["invalid_transition", "in_use"].includes(error.code) ? 409 : 422)
        .json({ error: error.message });
    else next(error);
  };
  router.use(errors);
  return router;
}
