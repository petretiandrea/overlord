import type { RuntimeUsage } from "../domain/execution-policy.js";
import type {
  EnvironmentBlueprint,
  EnvironmentDefinition,
  Session,
  Work,
  WorkspaceDefinition,
} from "../domain/orchestration.js";
import type {
  BackendCapabilities,
  RuntimeCapabilities,
  EnvironmentInstance,
  ExternalAction,
  ReadinessCheck,
  WorkspaceInstance,
  RuntimeActivity,
} from "../domain/execution.js";

/** Names the stretch that starts now and ends the one before. It never throws. */
export type StageReporter = (name: string) => void;

export interface EnvironmentSpec {
  instanceId: string;
  definition: EnvironmentDefinition;
  scope: EnvironmentInstance["scope"];
  fingerprint: string;
  expiresAt: string;
  workspace: WorkspaceInstance;
}

export interface Command {
  executable: string;
  args: readonly string[];
  cwd: string;
  environment: Readonly<Record<string, string>>;
  input?: string;
  onLine?: (line: string) => void;
}

/** Unsupported operations fail explicitly; adapters never silently change requested semantics. */
export interface ExecutionBackend {
  capabilities(): BackendCapabilities;
  /** Opaque compatibility key covering effective defaults and enforcement version. */
  configurationKey(definition: EnvironmentDefinition): string;
  /** `stage` is told when a new stretch of the work starts, to show where the time goes. */
  provision(
    spec: EnvironmentSpec,
    signal: AbortSignal,
    stage?: StageReporter,
  ): Promise<EnvironmentInstance>;
  inspect(instance: EnvironmentInstance, signal: AbortSignal): Promise<EnvironmentInstance>;
  exec(
    instance: EnvironmentInstance,
    command: Command,
    signal: AbortSignal,
  ): Promise<{ exitCode: number; output: string }>;
  destroy(instance: EnvironmentInstance, signal: AbortSignal): Promise<void>;
  /** Errors in the backend's own `configuration` keys when a definition is saved; empty = valid. */
  validateDefinition?(definition: EnvironmentDefinition): string[];
  /** Startup readiness probes. Problems are reported, never thrown: the controller keeps running. */
  preflight?(signal: AbortSignal): Promise<ReadinessCheck[]>;
  /** Per-environment probe run before a spawn (e.g. a server-side dry-run); same contract as preflight. */
  preflightEnvironment?(
    blueprint: EnvironmentBlueprint,
    signal: AbortSignal,
  ): Promise<ReadinessCheck[]>;
  /** Return only resources owned by this configured backend/installation. */
  listManaged(signal: AbortSignal): Promise<EnvironmentInstance[]>;
}

/** Read-only verdict on an environment image. */
export interface ImageStatus {
  state: "missing" | "stale" | "building" | "ready";
  /** Tools the agent needs that the image lacks. */
  missing: string[];
}

/**
 * Image preparation, registered per backend key beside the backend (ADR 0007, punto 2). Separate
 * from ExecutionBackend because preparing may not go through the backend. A backend without this
 * port has no image concept; `provision` still ensures the image or fails explicitly.
 */
export interface EnvironmentImages {
  /** Read-only: nothing is built. */
  check(
    blueprint: EnvironmentBlueprint,
    tools: readonly string[],
    signal: AbortSignal,
  ): Promise<ImageStatus>;
  /** Ensures the image exists; with `refresh`, also that it is recent. */
  prepare(
    blueprint: EnvironmentBlueprint,
    signal: AbortSignal,
    options?: { refresh?: boolean },
  ): Promise<void>;
  /**
   * Removes the images Overlord derived, with their caches, that none of the `keep` blueprints uses. What is in
   * use stays. Returns the removed images; absent when the backend keeps nothing to remove.
   */
  prune?(keep: readonly EnvironmentBlueprint[], signal: AbortSignal): Promise<string[]>;
}

/** Administrator-authored procedure the agent loads on demand (never repository content). */
export interface AgentSkill {
  id: string;
  /** The registry version it was read from. */
  version?: number;
  /** One line telling the agent when to use it; this is all that sits in the prompt. */
  description: string;
  body: string;
  /** The first request matched this skill's pattern. */
  relevant?: boolean;
  /** The registry assigned it to the agent running this Task. */
  assigned?: boolean;
  /** Text files written next to SKILL.md: the references its body links to. */
  files?: { path: string; content: string }[];
}

export interface AgentRunRequest {
  executionId: string;
  work: Work;
  session: Session;
  environment: EnvironmentInstance;
  workspace: WorkspaceInstance;
  context: string;
  instructions?: string;
  skills?: AgentSkill[];
}

export interface AgentRunResult {
  output: string;
  handle: Session["handle"];
  usage?: RuntimeUsage;
}

export interface AgentRuntime {
  capabilities(): RuntimeCapabilities;
  start(
    request: AgentRunRequest,
    signal: AbortSignal,
    activity?: (event: RuntimeActivity) => void,
  ): Promise<AgentRunResult>;
  resume(
    request: AgentRunRequest,
    signal: AbortSignal,
    activity?: (event: RuntimeActivity) => void,
  ): Promise<AgentRunResult>;
  cancel(executionId: string, signal: AbortSignal): Promise<void>;
  validateHandle(request: AgentRunRequest, signal: AbortSignal): Promise<boolean>;
}

export interface WorkspaceManager {
  materialize(
    work: Work,
    definition: WorkspaceDefinition,
    signal: AbortSignal,
  ): Promise<WorkspaceInstance>;
  restore(
    work: Work,
    workspace: WorkspaceInstance,
    signal: AbortSignal,
  ): Promise<WorkspaceInstance | void>;
  finalize(work: Work, signal: AbortSignal): Promise<void>;
  /**
   * Whether the environments of several Tasks of one Work can mount this Work's workspace at the same time (ADR
   * 0022). Absent means no: such a Work runs one Task at a time. Never decided from a backend key (ADR 0007).
   */
  sharesAcrossEnvironments?(work: Work): boolean;
  archive?(
    work: Work,
    workspace: WorkspaceInstance,
    signal: AbortSignal,
  ): Promise<WorkspaceInstance>;
  /**
   * Frees the storage of an archived workspace for good (ADR 0024). Absent means the provider keeps archived
   * workspaces until an operator removes them. An absent workspace is not an error; one that is not archived
   * is never touched.
   */
  release?(work: Work, workspace: WorkspaceInstance, signal: AbortSignal): Promise<void>;
}

export type DeliveryVerification =
  | { state: "delivered"; receipt?: { externalId: string; url?: string } }
  | { state: "absent" }
  | { state: "unknown" };

export interface ExternalActionPublisher {
  readonly deliveryGuarantee: "idempotent" | "guarded";
  supports(kind: string): boolean;
  /** Read-only lookup of the real provider state; never writes. Omitted when not verifiable. */
  verify?(action: ExternalAction, signal: AbortSignal): Promise<DeliveryVerification>;
  publish(
    action: ExternalAction,
    signal: AbortSignal,
  ): Promise<{ externalId: string; url?: string } | void>;
}
