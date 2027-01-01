export interface BackendCapabilities {
  /** Backend can run images that provide a headless browser (the runtime verifies the image). */
  browser?: boolean;
  exec: boolean;
  /** Whether environments of this backend are defined by a blueprint (image, setup, verify). */
  blueprint: "required" | "unsupported";
  persistentVolume: boolean;
  cancellation: boolean;
  /** Several executions can run side by side in one environment (commands do not share state with each other). */
  concurrentExec?: boolean;
}

/** One verified precondition for starting an agent, reported in plain words (ADR 0007, punto 5). */
export interface ReadinessCheck {
  id: string;
  label: string;
  status: "ok" | "problem" | "warning" | "building";
  /** What was found, in plain words. */
  detail: string;
  /** What the person can do about it, when there is something to do. */
  fix?: string;
}

export interface RuntimeCapabilities {
  /** The runtime reports tokens but no cost, so a cost limit cannot count its runs. */
  costUnknown?: boolean;
  nativeSessionResume: boolean;
  cancellation: boolean;
  resumeScope?: "environment" | "workspace";
  requiresNetwork?: boolean;
}

export interface EnvironmentInstance {
  id: string;
  backend: string;
  providerResourceId: string;
  definitionId: string;
  definitionVersion: number;
  fingerprint: string;
  scope: {
    kind: "execution" | "work" | "persistent";
    key: string;
    tenantId: string;
    principalId?: string;
  };
  state:
    | "requested"
    | "provisioning"
    | "ready"
    | "busy"
    | "idle"
    | "terminating"
    | "terminated"
    | "unhealthy"
    | "failed";
  createdAt: string;
  expiresAt: string;
}

export interface RepositorySource {
  fullName: string;
  cloneUrl: string;
  defaultBranch: string;
}
export interface RepositoryCheckout {
  id: string;
  repository: string;
  fullName: string;
  ref: string;
  directory: string;
  branch: string;
  status: "preparing" | "ready";
  initialHead?: string;
  publishedHead?: string;
}
export interface WorkspaceInstance {
  id: string;
  workId: string;
  definitionId: string;
  location: string;
  artifactRef: string | null;
  repositories?: RepositoryCheckout[];
  state?: "ready" | "archived";
}

export interface Execution {
  id: string;
  workId: string;
  sessionId: string;
  /** The Task this execution works on (ADR 0015); absent for a Work with no plan. */
  taskId?: string;
  attempt: number;
  /**
   * What a succeeded Task execution means for its Task, after integration (ADR 0018). Stored with the outcome, so a
   * Task whose status was never moved can still be settled.
   */
  taskOutcome?: "done" | "failed" | "conflict";
  inputWatermark: number;
  environmentInstanceId: string | null;
  status: "queued" | "provisioning" | "running" | "succeeded" | "failed" | "canceled" | "timed_out";
  lease: { owner: string; expiresAt: string } | null;
  activity?: {
    updatedAt: string;
    tool?: { label: string; detail?: string; status: "running" | "completed" };
    messages: { id: string; text: string; at: string }[];
  };
}

export type RuntimeActivity =
  | { kind: "message"; id: string; text: string; forward: boolean }
  | {
      kind: "tool";
      id: string;
      label: string;
      /** What the tool works on, already redacted and short. */
      detail?: string;
      status: "running" | "completed";
      /** The tool's own name, when the label is too general to tell steps apart. */
      tool?: string;
      /** On completion: the tool reported an error. */
      failed?: boolean;
    }
  /** What a runtime does inside the environment before the agent itself starts. */
  | { kind: "setup"; status: "running" | "completed" };

export type FailureClass =
  "infrastructure" | "runtime" | "policy_denied" | "task" | "unsupported_capability";

export interface ExternalAction {
  id: string;
  integrationId: string;
  workId: string;
  executionId: string;
  kind: string;
  target: { provider: string; type: string; id: string };
  idempotencyKey: string;
  attributes: Readonly<Record<string, string>>;
}
