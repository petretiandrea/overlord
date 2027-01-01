/** Provider-neutral orchestration model. No persistence, transport or SDK dependencies. */
import { isOpenWork, needsAttention } from "./works.js";
import type { UntrustedSignal } from "./feedback.js";
import { resolveIntake, snapshotProfile, type IntakeRule, type Profile } from "./profiles.js";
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
  /** `close`: the tracker says the work is done; the Work completes once nothing of it runs. */
  /**
   * `signal`: something happened on a pull request of the Work (ADR 0021). It reopens the Work like `reopen` but
   * adds no input: the Task it created or reopened does the work.
   */
  intent?: "input" | "cancel" | "reopen" | "close" | "signal";
  /** Repositories the request itself names; added to those of the Intake rule when the Work is routed. */
  repositoryHints?: readonly string[];
  /**
   * Set by a channel that answers on its own destination: the Work posts the result there, or nowhere when
   * null, and never comments on its resource. Absent leaves the Profile and the integration to decide.
   */
  reply?: WorkReply | null;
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
};

export interface Integration {
  id: string;
  provider: string;
  eventTypes: readonly string[];
  createWorkOn: readonly string[];
  /**
   * Requests from this integration are answered where they were made (a comment, a reply), unless the Team's
   * runtime says otherwise. The integration's own code sets it; the domain does not know which providers do.
   */
  answerInPlace?: boolean;
}

export interface OrchestrationConfig {
  version: 1;
  integrations: Integration[];
  agents: AgentDefinition[];
  workspaces: WorkspaceDefinition[];
  environments: EnvironmentDefinition[];
  /** Latest version of every Profile and Intake rule, merged in from their store (ADR 0017). */
  profiles: Profile[];
  intakeRules: IntakeRule[];
}

export interface RouteSnapshot {
  repositoryHints?: readonly string[];
  /** The Profile and, when an Intake rule chose it, the rule this Work started under (audit, never re-evaluated). */
  profileId: string;
  profileVersion: number;
  ruleId?: string;
  ruleVersion?: number;
  agent: AgentDefinition;
  workspace: WorkspaceDefinition;
  environment: EnvironmentDefinition;
  policies: PolicySet;
  reason: string;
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
  /** Changed only by `transitionWork`. */
  readonly status:
    "open" | "in_progress" | "waiting" | "completed" | "failed" | "canceled" | "needs_attention";
  createdAt: string;
  closedAt?: string | null;
  /** The tracker marked the work done while something of it still ran: it completes once that is over. */
  closeRequestedAt?: string | null;
  /** What the agent asked its owner at the end of a turn; the next input answers it and clears it. */
  question?: WorkQuestion | null;
  verifications?: WorkVerification[];
  pullRequests?: WorkPullRequest[];
  /** Pull request signals from people who may not start work: shown to the owner, never acted on. */
  untrustedSignals?: UntrustedSignal[];
}
export interface WorkQuestion {
  text: string;
  /** Short answers a tracker may offer as buttons; the person may still answer anything. */
  options: string[];
  executionId: string;
  askedAt: string;
}
/** PR opened through Overlord; webhook events on it become correction Tasks (bounded per Work). */
export interface WorkPullRequest {
  url: string;
  /** owner/name, lower-cased for matching. */
  repository: string;
  number: number;
  /** When Overlord opened it. Absent on PRs older than outcome tracking, which the quality report leaves out. */
  openedAt?: string;
  /** How GitHub ended it; absent while it is open. */
  outcome?: { state: "merged" | "closed"; at: string };
  /** A person pushed to its branch, or a trusted one reviewed or commented without approving, while it was open. */
  humanCorrection?: boolean;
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

/** Intake rules pick a Profile by specificity, then priority. Ties fail closed instead of picking arbitrarily. */
export class DeterministicRoutingPolicy implements RoutingPolicy {
  resolve(event: TriggerEvent, config: OrchestrationConfig): RouteDecision {
    const decision = resolveIntake(event, config.intakeRules, config.profiles);
    if (decision.outcome !== "routed") return decision;
    const routed = snapshotProfile(decision.profile, config, decision.reason, {
      rule: decision.rule,
      answerInPlace: config.integrations.find(
        (integration) => integration.id === event.integrationId,
      )?.answerInPlace,
      repositories: [...(decision.rule.repositoryHints ?? []), ...(event.repositoryHints ?? [])],
    });
    if (routed.outcome === "routed" && event.reply !== undefined)
      routed.route.policies.postExecution = structuredClone({
        comment: false,
        ...(event.reply && { reply: event.reply }),
      });
    return routed;
  }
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
      return isOpenWork(existing)
        ? null
        : needsAttention(existing)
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
