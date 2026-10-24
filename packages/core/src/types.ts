export interface Project {
  id: string;
  repository: string;
  baseBranch: string;
  recipePath: string;
  maxConcurrentRuns: number;
  publishPullRequest: boolean;
}

export interface Recipe {
  version: 1;
  environment: { type: string; config: string };
  agent: { type: "codex"; executable: string };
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
  projectId: string;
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
