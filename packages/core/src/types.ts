export interface Project {
  id: string;
  repository: string;
  baseBranch: string;
  recipePath: string;
  maxConcurrentRuns: number;
}

export interface Recipe {
  version: 1 | 2;
  environment:
    | { type: "devcontainer" | "devcontainer-default"; config: string }
    | {
        type: "docker";
        image?: string;
        dockerfile?: string;
        context?: string;
        setup?: string[];
        setupScript?: string;
        teardownScript?: string;
      }
    | { type: "docker-default" }
    | { type: "host-readonly" };
  agent:
    | { type: "codex"; executable: string; model?: string; effort?: string }
    | {
        type: "acp";
        command: string;
        args: string[];
        version?: string;
        model?: string;
        effort?: string;
        effortOption?: string;
        authMethod?: string;
        permissions?: "deny" | "allow-once";
      };
  checks: string[];
  limits: { timeoutMinutes: number; retainWorkspaceHours: number };
}

export interface RunResult {
  summary: string;
  threadId?: string;
  checks: { command: string; exitCode: number; output: string }[];
}

export type TaskStatus = "queued" | "running" | "completed" | "failed" | "cancelled";

export interface Workspace {
  id: string;
  projectId: string | null;
  affinityKey: string | null;
  path: string | null;
  startRef: string | null;
  initialBranch: string;
  status: "planned" | "ready" | "cleaning" | "archived";
  createdAt: string;
  updatedAt: string;
}

export interface Task {
  id: string;
  projectId: string;
  workspaceId: string;
  prompt: string;
  agentSelection: AgentSelection | null;
  requiredEnvironment?: "project-execution";
  status: TaskStatus;
  sourceType: string;
  sourceId: string | null;
  workspace: string | null;
  threadId: string | null;
  result: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AgentSelection {
  provider: "codex";
  model?: string;
  effort?: string;
}

/** Source-neutral request handed to the coordinator after ingress routing. */
export interface WorkRequest {
  projectId: string;
  prompt: string;
  source: { type: string; id: string | null; deliveryId?: string };
  agentSelection?: AgentSelection | null;
  workspace?: { affinityKey?: string; branchName?: string };
  requiredEnvironment?: "project-execution";
}
