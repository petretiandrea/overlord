export interface Project {
  id: string;
  repository: string;
  baseBranch: string;
  recipePath: string;
  maxConcurrentRuns: number;
}

export interface Task {
  id: string;
  projectId: string;
  workspaceId: string;
  prompt: string;
  status: "queued" | "running" | "completed" | "failed" | "cancelled";
  workState?:
    "queued" | "running" | "reconnecting" | "needs_attention" | "done" | "failed" | "cancelled";
  workReason?: string | null;
  sourceType: string;
  createdAt: string;
  updatedAt: string;
  result: string | null;
  error: string | null;
}

export interface Workspace {
  id: string;
  projectId: string;
  affinityKey: string | null;
  path: string | null;
  status: "planned" | "ready" | "cleaning" | "archived";
  createdAt: string;
  updatedAt: string;
}

export interface TaskEvent {
  id: number;
  taskId: string;
  runId: string | null;
  type: string;
  body: string;
  createdAt: string;
}

export interface Runtime {
  provider: string;
  status: string;
  resourceId: string | null;
  error: string | null;
}

export interface AgentSession {
  id: string;
  parentId: string | null;
  conversationKey: string | null;
  provider: string;
  runtimeProvider: string | null;
  nativeId: string | null;
  status: "idle" | "running" | "interrupted" | "closed";
}

export interface Skill {
  name: string;
  content: string;
  managed: boolean;
}

export interface McpServer {
  name: string;
  type: string;
  url?: string;
  command?: string;
  args?: string[];
}

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
  }
}

export async function api<T>(path: string, options: RequestInit = {}): Promise<T> {
  const token = sessionStorage.getItem("overlord-token") ?? "";
  const response = await fetch(path, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...options.headers,
    },
  });
  const data: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const detail = data && typeof data === "object" && "error" in data ? String(data.error) : "";
    throw new ApiError(detail || `HTTP ${response.status}`, response.status);
  }
  return data as T;
}

export function date(value: string): string {
  return new Date(value).toLocaleString("it-IT", { dateStyle: "short", timeStyle: "short" });
}
