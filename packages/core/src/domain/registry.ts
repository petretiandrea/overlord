/**
 * Agent registry: Agent, Skill and Tool/MCP as versioned, referenceable entities (ADR 0019, design v3
 * section 9). Pure: persistence, file import/export and HTTP sit on top.
 */

export type RegistryKind = "agent" | "skill" | "tool";
export type RegistryState = "draft" | "active" | "retired";

export interface RegistryRef {
  id: string;
  /** A specific version, or "latest" for the newest active one at the moment a Task starts. */
  version: number | "latest";
}

interface Versioned {
  id: string;
  version: number;
  state: RegistryState;
  name: string;
}

export interface RegistryAgent extends Versioned {
  kind: "agent";
  /** A free label such as "reviewer" or "implementer". */
  role: string;
  runtime: "codex" | "claude";
  model?: string;
  effort?: string;
  instructions: string;
  capabilities: string[];
  skills: RegistryRef[];
  tools: RegistryRef[];
  /** The Connection type holding the login, never the credentials themselves. */
  connection?: string;
}

export interface RegistrySkill extends Versioned {
  kind: "skill";
  description: string;
  body: string;
  /**
   * A case-insensitive regular expression tested against the Work's first request. A skill that has one is a
   * playbook: offered on demand to every agent, and flagged as relevant when the request matches.
   */
  match?: string;
}

export interface RegistryTool extends Versioned {
  kind: "tool";
  toolKind: "overlord" | "mcp";
  description?: string;
  /** MCP only; env values are references to secrets held by the controller, never values. */
  server?: { command?: string; url?: string; args: string[]; envRefs: string[] };
}

export type RegistryEntity = RegistryAgent | RegistrySkill | RegistryTool;

export class RegistryError extends Error {
  constructor(
    readonly code:
      | "invalid"
      | "invalid_transition"
      | "unknown_reference"
      | "reference_not_active"
      | "secret_value",
    message: string,
  ) {
    super(message);
    this.name = "RegistryError";
  }
}

const ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;

function obj(input: unknown, what: string): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new RegistryError("invalid", `${what} must be an object`);
  return input as Record<string, unknown>;
}
function str(value: unknown, name: string, max = 200, required = true): string {
  if (value === undefined && !required) return "";
  if (typeof value !== "string" || (required && !value.trim()) || value.length > max)
    throw new RegistryError("invalid", `Invalid ${name}`);
  return value.trim();
}
function strings(value: unknown, name: string, max = 100): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > max)
    throw new RegistryError("invalid", `Invalid ${name}`);
  return value.map((item) => str(item, name));
}
function ref(value: unknown, name: string): RegistryRef {
  const o = obj(value, name);
  const id = str(o.id, `${name}.id`, 64);
  if (!ID.test(id)) throw new RegistryError("invalid", `Invalid ${name}.id`);
  const version = o.version ?? "latest";
  if (version !== "latest" && !(Number.isInteger(version) && (version as number) >= 1))
    throw new RegistryError("invalid", `Invalid ${name}.version`);
  return { id, version: version as number | "latest" };
}
function refs(value: unknown, name: string): RegistryRef[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 50)
    throw new RegistryError("invalid", `Invalid ${name}`);
  return value.map((item) => ref(item, name));
}
function head(o: Record<string, unknown>, what: string) {
  const id = str(o.id, "id", 64);
  if (!ID.test(id)) throw new RegistryError("invalid", `Invalid ${what} id`);
  return { id, name: str(o.name, "name"), version: 1, state: "draft" as RegistryState };
}

/**
 * Validates a definition from untrusted input (a file or an API call). The result is always a new `draft`
 * at version 1; the store assigns the real version. Unknown fields are rejected so typos do not pass silently.
 */
export function validateEntity(input: unknown): RegistryEntity {
  const o = obj(input, "definition");
  const allowed = (keys: string[]) => {
    for (const key of Object.keys(o))
      if (!keys.includes(key)) throw new RegistryError("invalid", `Unknown field ${key}`);
  };
  if (o.kind === "agent") {
    allowed([
      "kind",
      "id",
      "name",
      "role",
      "runtime",
      "model",
      "effort",
      "instructions",
      "capabilities",
      "skills",
      "tools",
      "connection",
      "version",
      "state",
    ]);
    if (o.runtime !== "codex" && o.runtime !== "claude")
      throw new RegistryError("invalid", "Invalid runtime");
    return {
      ...head(o, "agent"),
      kind: "agent",
      role: str(o.role, "role", 64),
      runtime: o.runtime,
      ...(o.model !== undefined && { model: str(o.model, "model") }),
      ...(o.effort !== undefined && { effort: str(o.effort, "effort", 32) }),
      instructions: str(o.instructions, "instructions", 100_000),
      capabilities: strings(o.capabilities, "capabilities"),
      skills: refs(o.skills, "skills"),
      tools: refs(o.tools, "tools"),
      ...(o.connection !== undefined && { connection: str(o.connection, "connection", 64) }),
    };
  }
  if (o.kind === "skill") {
    allowed(["kind", "id", "name", "description", "body", "match", "version", "state"]);
    const match = o.match === undefined ? undefined : str(o.match, "match", 300);
    if (match !== undefined)
      try {
        new RegExp(match, "i");
      } catch {
        throw new RegistryError("invalid", "Invalid match: not a regular expression");
      }
    return {
      ...head(o, "skill"),
      kind: "skill",
      description: str(o.description, "description", 1000),
      body: str(o.body, "body", 100_000),
      ...(match !== undefined && { match }),
    };
  }
  if (o.kind === "tool") {
    allowed(["kind", "id", "name", "toolKind", "description", "server", "version", "state"]);
    if (o.toolKind !== "overlord" && o.toolKind !== "mcp")
      throw new RegistryError("invalid", "Invalid toolKind");
    let server: RegistryTool["server"];
    if (o.toolKind === "mcp") {
      const s = obj(o.server, "server");
      for (const key of Object.keys(s))
        if (!["command", "url", "args", "envRefs"].includes(key))
          throw new RegistryError("invalid", `Unknown field server.${key}`);
      const command = s.command === undefined ? undefined : str(s.command, "server.command", 500);
      const url = s.url === undefined ? undefined : str(s.url, "server.url", 500);
      if (!command === !url)
        throw new RegistryError("invalid", "An MCP server needs exactly one of command or url");
      const envRefs = strings(s.envRefs, "server.envRefs", 50);
      // A reference names a secret held by the controller; a value would put it in a definition.
      if (envRefs.some((name) => /[=\s]/.test(name)))
        throw new RegistryError("secret_value", "envRefs hold names of secrets, never values");
      server = {
        ...(command && { command }),
        ...(url && { url }),
        args: strings(s.args, "server.args", 50),
        envRefs,
      };
    } else if (o.server !== undefined)
      throw new RegistryError("invalid", "Only MCP tools have a server");
    return {
      ...head(o, "tool"),
      kind: "tool",
      toolKind: o.toolKind,
      ...(o.description !== undefined && { description: str(o.description, "description", 1000) }),
      ...(server && { server }),
    };
  }
  throw new RegistryError("invalid", "kind must be agent, skill or tool");
}

const TRANSITIONS: Record<RegistryState, readonly RegistryState[]> = {
  draft: ["active", "retired"],
  active: ["retired"],
  retired: [],
};

/** draft → active → retired; retired is final (Works that used a version keep reading it). */
export function transitionState(from: RegistryState, to: RegistryState): RegistryState {
  if (!TRANSITIONS[from].includes(to))
    throw new RegistryError("invalid_transition", `Cannot move ${from} to ${to}`);
  return to;
}

/** The newest active version of an id, or undefined. */
export function latestActive<T extends Versioned>(
  versions: readonly T[],
  id: string,
): T | undefined {
  return versions
    .filter((entity) => entity.id === id && entity.state === "active")
    .sort((a, b) => b.version - a.version)[0];
}

export interface ResolvedAgent {
  agent: RegistryAgent;
  skills: RegistrySkill[];
  tools: RegistryTool[];
}

/**
 * Resolves an Agent's references against the registry at the moment a Task starts: "latest" becomes the
 * newest active version, a pinned version must exist and not be a draft. A retired pinned version still
 * resolves, so reproducing an old Work works; a retired "latest" does not exist.
 */
export function resolveAgent(
  agent: RegistryAgent,
  skills: readonly RegistrySkill[],
  tools: readonly RegistryTool[],
): ResolvedAgent {
  const pick = <T extends Versioned>(
    pool: readonly T[],
    reference: RegistryRef,
    what: string,
  ): T => {
    const found =
      reference.version === "latest"
        ? latestActive(pool, reference.id)
        : pool.find((entity) => entity.id === reference.id && entity.version === reference.version);
    if (!found) throw new RegistryError("unknown_reference", `Unknown ${what} ${reference.id}`);
    if (found.state === "draft")
      throw new RegistryError("reference_not_active", `${what} ${reference.id} is still a draft`);
    return found;
  };
  return {
    agent,
    skills: agent.skills.map((reference) => pick(skills, reference, "skill")),
    tools: agent.tools.map((reference) => pick(tools, reference, "tool")),
  };
}

export interface AgentQuery {
  role?: string;
  capability?: string;
  runtime?: "codex" | "claude";
}

/** Active agents (latest active version of each id) matching every given criterion, sorted by id. */
export function findAgents(agents: readonly RegistryAgent[], query: AgentQuery): RegistryAgent[] {
  const ids = [...new Set(agents.map((agent) => agent.id))];
  return ids
    .map((id) => latestActive(agents, id))
    .filter((agent): agent is RegistryAgent => agent !== undefined)
    .filter(
      (agent) =>
        (query.role === undefined || agent.role === query.role) &&
        (query.capability === undefined || agent.capabilities.includes(query.capability)) &&
        (query.runtime === undefined || agent.runtime === query.runtime),
    )
    .sort((a, b) => a.id.localeCompare(b.id));
}
