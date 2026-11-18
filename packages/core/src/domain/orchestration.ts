/** Provider-neutral orchestration model. No persistence, transport or SDK dependencies. */
export interface ExternalResourceRef {
  provider: string;
  type: string;
  id: string;
  display?: string;
  title?: string;
}

export interface TriggerEvent {
  schemaVersion: 1;
  id: string;
  integrationId: string;
  provider: string;
  providerEventId: string;
  eventType: string;
  resource: ExternalResourceRef;
  actor: { id: string };
  occurredAt: string;
  receivedAt: string;
  payloadRef: string;
  context: Readonly<Record<string, string>>;
  input: string;
  intent?: "input" | "cancel" | "reopen";
}

export interface AgentDefinition {
  id: string;
  name?: string;
  enabled?: boolean;
  version: number;
  runtime: string;
  instructionsRef: string;
  capabilities: readonly string[];
  settings?: Readonly<Record<string, string>>;
}

export interface WorkspaceDefinition {
  id: string;
  version: number;
  isolation: "per_work";
  provider?: string;
}

/**
 * The one way to describe a docker environment: toolchain image, commands and limits together
 * (blueprint -> derived image, like a Dockerfile plus what to do inside it).
 */
export interface EnvironmentBlueprint {
  /** Image to start from (any toolchain). Must provide git, gh, node and the agent CLI. */
  base: string;
  /** Shell commands run once at image build (root, with network). Never in a session. */
  initialize: string[];
  /** Run once per checkout, inside it, right after checkout_repository. */
  setup: string[];
  /** Authoritative checks run by Overlord (run_verification). */
  verify: string[];
  /** Timeout of each setup/verify command. */
  timeoutMs: number;
  /** Non-secret environment variables for every command in the environment. */
  env: Record<string, string>;
  /** Persistent package cache at /cache shared by environments with the same blueprint. */
  cache: boolean;
  cpus?: string;
  memory?: string;
  /** Rebuild the image when older than this many hours (default 168). */
  maxAgeHours?: number;
}
export interface EnvironmentDefinition {
  id: string;
  version: number;
  backend: string;
  capabilities: readonly string[];
  /** Backend specific knobs; docker accepts only `user`. Toolchain lives in `blueprint`. */
  configuration: Readonly<Record<string, string>>;
  blueprint?: EnvironmentBlueprint;
  network?: "isolated" | "egress";
}

/**
 * Where the final result of a Work is posted when it did not start from a resource with its own
 * comment channel (Slack thread, GitHub issue, webhook/schedule with an explicit destination).
 */
export interface WorkReply {
  /** Publisher id registered in the outbox (e.g. "slack", "github-reply"). */
  publisher: string;
  target: { provider: string; type: string; id: string };
  /** Publisher specific, non secret (e.g. repository). */
  attributes?: Record<string, string>;
}
export interface PolicySet {
  version: 1;
  environmentLifecycle: {
    mode: "per_execution" | "per_work" | "persistent";
    idleTimeoutMs: number;
    maxLifetimeMs: number;
    persistent?: { key: string; principalId: string };
  };
  sessionContinuity: "resume_or_rehydrate";
  concurrency: "serial_per_work";
  postExecution?: { comment?: boolean; reply?: WorkReply };
  workspaceRetention?: { archiveAfterMs: number };
}

export const defaultPolicySet: Readonly<PolicySet> = {
  version: 1,
  environmentLifecycle: {
    mode: "per_work",
    idleTimeoutMs: 30 * 60_000,
    maxLifetimeMs: 24 * 60 * 60_000,
  },
  sessionContinuity: "resume_or_rehydrate",
  concurrency: "serial_per_work",
};

export interface Integration {
  id: string;
  provider: string;
  eventTypes: readonly string[];
  createWorkOn: readonly string[];
}

export interface Binding {
  id: string;
  version: number;
  integrationId: string;
  enabled: boolean;
  match: { project?: string; team?: string; attributes?: Readonly<Record<string, string>> };
  priority: number;
  agentId: string;
  workspaceId: string;
  environmentId: string;
  policies: PolicySet;
  repositoryHints?: readonly string[];
}

export interface OrchestrationConfig {
  version: 1;
  integrations: Integration[];
  agents: AgentDefinition[];
  workspaces: WorkspaceDefinition[];
  environments: EnvironmentDefinition[];
  bindings: Binding[];
}

export interface RouteSnapshot {
  repositoryHints?: readonly string[];
  bindingId: string;
  bindingVersion: number;
  agent: AgentDefinition;
  workspace: WorkspaceDefinition;
  environment: EnvironmentDefinition;
  policies: PolicySet;
  reason: string;
}

export interface WorkPlan {
  revision: number;
  executionId: string;
  updatedAt: string;
  explanation: string;
  steps: { title: string; status: "pending" | "in_progress" | "completed" }[];
}
export interface WorkApproval {
  status: "pending" | "approved" | "rejected";
  planRevision: number;
  requestedAt: string;
  decidedAt?: string;
  note?: string;
}
export interface WorkVerification {
  id: string;
  executionId: string;
  recordedAt: string;
  command: string;
  status: "passed" | "failed" | "not_run";
  summary: string;
  /** Set when Overlord itself ran the command (authoritative), absent for agent-reported checks. */
  source?: "overlord";
  checkoutId?: string;
  head?: string;
}
export interface Work {
  id: string;
  integrationId: string;
  resource: ExternalResourceRef;
  route: RouteSnapshot;
  status:
    "open" | "in_progress" | "waiting" | "completed" | "failed" | "canceled" | "needs_attention";
  createdAt: string;
  closedAt?: string | null;
  plan?: WorkPlan;
  verifications?: WorkVerification[];
  approval?: WorkApproval;
  pullRequests?: WorkPullRequest[];
}
/** PR opened through Overlord; webhook events on it reopen the Work (bounded by followUps). */
export interface WorkPullRequest {
  url: string;
  /** owner/name, lower-cased for matching. */
  repository: string;
  number: number;
  followUps: number;
}

export interface WorkInput {
  id: string;
  workId: string;
  eventId: string;
  sequence: number;
  input: string;
  receivedAt: string;
}

export interface Session {
  id: string;
  workId: string;
  runtime: string;
  handle: { namespace: string; value: string } | null;
  status: "idle" | "running" | "interrupted" | "closed";
}

export interface InboundEventRecord {
  event: TriggerEvent;
  status: "routed" | "unroutable" | "ignored";
  workId: string | null;
  reason: string;
}

export type RouteDecision =
  { outcome: "routed"; route: RouteSnapshot } | { outcome: "unroutable"; reason: string };

export interface RoutingPolicy {
  resolve(event: TriggerEvent, config: OrchestrationConfig): RouteDecision;
}

/** Specificity precedes configured priority. Ties fail closed instead of picking arbitrarily. */
export class DeterministicRoutingPolicy implements RoutingPolicy {
  resolve(event: TriggerEvent, config: OrchestrationConfig): RouteDecision {
    const specificity = (binding: Binding) =>
      binding.match.project ? 2 : binding.match.team ? 1 : 0;
    const candidates = config.bindings
      .filter(
        (binding) =>
          binding.enabled &&
          binding.integrationId === event.integrationId &&
          (binding.match.project === undefined ||
            binding.match.project === event.context.project) &&
          (binding.match.team === undefined || binding.match.team === event.context.team) &&
          Object.entries(binding.match.attributes ?? {}).every(
            ([key, value]) => event.context[key] === value,
          ),
      )
      .sort((a, b) => specificity(b) - specificity(a) || b.priority - a.priority);
    const binding = candidates[0];
    if (!binding)
      return { outcome: "unroutable", reason: "No configured binding matches resource" };
    if (
      candidates[1] &&
      specificity(binding) === specificity(candidates[1]) &&
      binding.priority === candidates[1].priority
    )
      return {
        outcome: "unroutable",
        reason: "Ambiguous bindings at equal specificity and priority",
      };
    return snapshotBinding(
      binding,
      config,
      `Binding ${binding.id}@${binding.version}; specificity=${specificity(binding)}; priority=${binding.priority}`,
    );
  }
}

export function snapshotBinding(
  binding: Binding,
  config: OrchestrationConfig,
  reason: string,
): RouteDecision {
  const agent = config.agents.find((item) => item.id === binding.agentId);
  const workspace = config.workspaces.find((item) => item.id === binding.workspaceId);
  const environment = config.environments.find((item) => item.id === binding.environmentId);
  if (!agent || !workspace || !environment)
    return { outcome: "unroutable", reason: "Binding references missing definition" };
  if (agent.enabled === false) return { outcome: "unroutable", reason: "Agent disabled" };
  return {
    outcome: "routed",
    route: structuredClone({
      bindingId: binding.id,
      bindingVersion: binding.version,
      agent,
      workspace,
      environment,
      policies: binding.policies,
      repositoryHints: binding.repositoryHints ?? [],
      reason,
    }),
  };
}

export interface TriggerEligibilityPolicy {
  decide(event: TriggerEvent, integration: Integration | undefined): string | null;
}

export class SubscribedTriggerPolicy implements TriggerEligibilityPolicy {
  decide(event: TriggerEvent, integration: Integration | undefined): string | null {
    if (!integration || integration.provider !== event.provider)
      return "Unknown integration/provider";
    return integration.eventTypes.includes(event.eventType) ? null : "Event type not subscribed";
  }
}

export interface WorkCreationPolicy {
  decide(event: TriggerEvent, integration: Integration, existing: Work | null): string | null;
}

export class PerExternalResourcePolicy implements WorkCreationPolicy {
  decide(event: TriggerEvent, integration: Integration, existing: Work | null): string | null {
    if (existing)
      return ["open", "in_progress", "waiting"].includes(existing.status)
        ? null
        : ["failed", "needs_attention"].includes(existing.status)
          ? "Work requires attention; explicit retry required"
          : "Work closed; explicit reopen required";
    return integration.createWorkOn.includes(event.eventType) ? null : "Event cannot create work";
  }
}

export interface RoutingFailurePolicy {
  decide(event: TriggerEvent, reason: string): InboundEventRecord;
}

export class ParkUnroutablePolicy implements RoutingFailurePolicy {
  decide(event: TriggerEvent, reason: string): InboundEventRecord {
    return { event, status: "unroutable", workId: null, reason };
  }
}
