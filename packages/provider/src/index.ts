/**
 * The contract between the controller and a Provider (ADR 0033). A provider package depends on this one and
 * on core, never on the controller: everything it gets from the controller comes through `ProviderHost`.
 */
import type { Router } from "express";
import type { z } from "zod";
import type {
  ExternalActionPublisher,
  IngestionResult,
  UnitOfWork,
  WorkRepository,
} from "@overlord/core/application";
import type {
  ApprovalCommand,
  AutonomyMode,
  ExecutionConfig,
  Integration,
  TaskPlan,
  TriggerEvent,
  Work,
} from "@overlord/core/domain";

/** Routes a provider or a controller area adds to the server. */
export interface HttpExtension {
  /** Counters for /health; throw to report the service as unhealthy. */
  health?(): Record<string, number> | Promise<Record<string, number>>;
  /** False makes /health answer 503 and still report the counters. */
  healthy?(): boolean;
  publicRouter?: Router;
  /** Agent-facing routes (tools, Linear, GitHub credentials), authenticated by the execution token. */
  executionRouter?: Router;
  protectedRouter?: Router;
  /**
   * The HTTP status of an error this module throws that the client may be told about; undefined for any other.
   * Every listener applies the statuses of every extension.
   */
  errorStatus?(error: Error): number | undefined;
  close(): Promise<void>;
}

/** Routes an external request: it starts a Work, or continues the one of its resource. */
export type Ingest = (event: TriggerEvent) => Promise<IngestionResult>;

/** An `outboundIntegrations` entry; the rest of it belongs to its provider's schema. */
export interface OutboundIntegration {
  id: string;
  provider: string;
  [key: string]: unknown;
}
export type OutboundIntegrations = OutboundIntegration[];

/** The settings a provider reads and may change: the integrations it registers and the execution policy. */
export interface RoutingSettings {
  revision: number;
  integrations: Integration[];
  execution: ExecutionConfig;
}

/** The Work service as a provider that maps its own events onto Works sees it (e.g. Linear). */
export interface ProviderWork {
  /** `alongside` runs in the event's transaction, only when it is new and routed. */
  ingest(event: TriggerEvent, raw: string, alongside?: () => void): Promise<IngestionResult>;
  /** Stops the Work of an external resource that went away, if there is one. */
  cancelResource(
    integrationId: string,
    resource: Pick<Work["resource"], "provider" | "type" | "id">,
  ): void;
  readonly configuration: {
    load(): Promise<RoutingSettings>;
    updateRouting?(
      change: (settings: RoutingSettings) => void,
      expectedRevision: number,
    ): Promise<RoutingSettings>;
  };
}

/** What a pull request follower reads and writes. */
export interface PullRequestStores {
  uow: UnitOfWork;
  works: Pick<WorkRepository, "getWork" | "listWorks" | "saveWorkState">;
}

/** A signal as intake takes it: an event on the Work that owns the pull request. */
export interface PullRequestEvent {
  /** Provider delivery id: intake records each one once. */
  delivery: string;
  text: string;
  context: Record<string, string>;
}

/** Runs intake; `alongside` commits with the event, and only the first time it is routed. */
export type SignalIntake = (
  workId: string,
  event: PullRequestEvent,
  alongside: () => void,
) => Promise<IngestionResult>;

/** The plan store slice feedback on a pull request needs. */
export interface ProviderPlans {
  getPlan(workId: string): TaskPlan;
  savePlan(next: TaskPlan, computedFromRevision: number, now: string): TaskPlan;
}

/** An approval written as a command in a tracker or chat (`/approve`, `/reject`, ADR 0016). */
export interface ApprovalRequest {
  integrationId: string;
  resource: { provider: string; type: string; id: string };
  /** The person who wrote the command, as the provider names them; absent when the provider did not say. */
  actorId?: string;
  command: ApprovalCommand;
}

/** How the console presents a provider. Data only: it is served as is by `GET /providers`. */
export interface ProviderDescriptor {
  name: string;
  /** Tag around the user's own words in an input that also carries context read from the service. */
  requestTag?: string;
  /** Present when the provider is an entry channel, configured in `execution.channels.<id>`. */
  channel?: {
    title: string;
    /** What the ids in `allowedUsers` are, e.g. "Allowed Slack user IDs". */
    usersLabel: string;
    /** Where the reply lands, e.g. "thread". */
    replyWhere: string;
    /** The integration as an Intake rule offers it. */
    ruleLabel: string;
    /** True when `allowedRepositories` applies. */
    repositories?: boolean;
  };
  /** Teams and projects an Intake rule can match, for integrations `<id>` and `<id>:<organization>`. */
  intakeChoicesPath?: string;
}

/** The item a Work comes from, to reference it in what the Work publishes. */
export interface SourceLink {
  reference: string;
  url: string;
}

/** An MCP server relayed to the agent. Its credentials stay in the controller. */
export interface ProviderMcp {
  /** Trusted instructions given to the agent when the server is connected. */
  instructions: string;
  available(work: Work): boolean;
  forward(work: Work, init: RequestInit): Promise<Response>;
}

/** What a provider gives the Works that come from it. */
export interface WorkIntegration {
  owns(work: Work): boolean;
  /** Credential the policy must allow before anything is written back to the service. */
  writeCredential?: string;
  mcp?: ProviderMcp;
  sourceLink?(work: Work): Promise<SourceLink | null>;
}

/** What an administrator needs to see to wire a provider: secrets, endpoints, recent activity. */
export interface ProviderStatus {
  id: string;
  label: string;
  /** True when everything required to receive or send is present. */
  configured: boolean;
  /** Secret/credential presence only: values are never exposed. */
  checks: { name: string; ok: boolean; hint?: string }[];
  /** Paths to register in the external service (prefix with the public URL). */
  endpoints: { label: string; path: string }[];
  /** Per source/schedule, most recent activity. */
  activity: { id: string; at?: string; result?: string }[];
}

/**
 * What the controller offers to a provider. Everything is lazy: a provider is built before the
 * Work service exists and must only call these from request handlers.
 */
export interface ProviderHost {
  /** Active execution policy (re-read on every call so edits apply without restart). */
  execution(): ExecutionConfig;
  ingest: Ingest;
  /** The Work service, for providers that map their own events onto Work (e.g. Linear). */
  work(): ProviderWork;
  /** Adds a turn to an existing Work. */
  followUp(workId: string, prompt: string, key: string): Promise<unknown>;
  /** A pull request signal of a Work, through intake. */
  signal: SignalIntake;
  stores: PullRequestStores;
  /** Task plans: feedback on a PR becomes correction Tasks there. */
  plans: ProviderPlans;
  /** Correction Tasks a Work may get from feedback, from its Profile. */
  maxCorrections?(work: Work): number | undefined;
  /** How the Work's Team runs the `feedback` step. */
  feedbackMode?(work: Work): AutonomyMode | undefined;
  /** Records an approval written as a command in a tracker or chat (`/approve`, `/reject`). */
  approvals?: (request: ApprovalRequest) => Promise<{ message: string }>;
  /** Operator secrets live in the controller environment; never in config, DB or agents. */
  secret(name: string): string | undefined;
  /** Publishers by id; the outbox delivers external actions through them. */
  publishers: Map<string, ExternalActionPublisher>;
}

/**
 * One external system. A provider may offer any of: inbound events (webhooks, OAuth), outbound
 * publishers (comments, PRs), what its Works can use (tools over MCP, a source link), a config
 * schema and a console descriptor. Core and work tools never name a provider (ADR 0033).
 */
export interface Provider {
  readonly id: string;
  readonly descriptor?: ProviderDescriptor;
  /** Schemas of the settings this provider owns. */
  readonly config?: {
    /** An `outboundIntegrations` entry of this provider, `id` and `provider` included. */
    outbound?: z.ZodType<OutboundIntegration>;
  };
  /** Asked at every use, so it follows the policy in force. */
  work?(host: ProviderHost): WorkIntegration;
  /** Outbound side: register publishers (synchronously, before the scheduler starts). */
  publishers?(host: ProviderHost): void | Promise<void>;
  /** Publishers of the configured `outboundIntegrations` this provider serves, by integration id. */
  outbound?(
    host: ProviderHost,
    integrations: OutboundIntegrations,
  ): [string, ExternalActionPublisher][];
  /** True when events on the pull requests of a Work come back to it, so no agent has to watch them. */
  followsPullRequests?(host: ProviderHost): boolean;
  /** Read-only snapshot for the administration console. */
  status?(host: ProviderHost): ProviderStatus;
  /** Background work (timers). Returns the function that stops it. */
  start?(host: ProviderHost): (() => void) | void;
  /** Inbound side: HTTP routes. Returning undefined means "not configured". */
  http?(
    host: ProviderHost,
  ):
    | HttpExtension
    | HttpExtension[]
    | undefined
    | Promise<HttpExtension | HttpExtension[] | undefined>;
}

export * from "./channel.js";
