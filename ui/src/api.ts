export interface AgentDefinition {
  id: string;
  name: string;
  instructions: string;
  agentSelection: { provider: string; model?: string; effort?: string } | null;
  enabled: boolean;
  skills?: string[];
  orchestrationProfileCount?: number;
  orchestrationWorkCount?: number;
  createdAt: string;
  updatedAt: string;
}

/** What `GET /backends` says about a registered backend (ADR 0007). */
export interface BackendInfo {
  key: string;
  capabilities: { blueprint: "required" | "unsupported" };
  workspaceProvider: string;
}
/** Whether the backend declares that its environments are defined by a blueprint. */
export const needsBlueprint = (backends: BackendInfo[], key: string) =>
  backends.find((backend) => backend.key === key)?.capabilities.blueprint === "required";

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
  }
}

/** The admin token, when this tab has one. Without it the OIDC session cookie authenticates. */
export function authHeaders(): Record<string, string> {
  const token = sessionStorage.getItem("overlord-token");
  return token ? { Authorization: `Bearer ${token}` } : {};
}

export async function api<T>(path: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(path, {
    ...options,
    headers: {
      ...authHeaders(),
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
  return new Date(value).toLocaleString("en-US", { dateStyle: "short", timeStyle: "short" });
}

/** Streams server-sent events with fetch: EventSource cannot send the admin token header. */
export async function stream<T>(path: string, onValue: (value: T) => void, signal: AbortSignal) {
  const response = await fetch(path, { headers: authHeaders(), signal });
  if (!response.ok || !response.body)
    throw new ApiError(`HTTP ${response.status}`, response.status);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) return;
    buffer += decoder.decode(chunk.value, { stream: true });
    let end: number;
    while ((end = buffer.indexOf("\n\n")) >= 0) {
      const event = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      if (event.startsWith("data: ")) onValue(JSON.parse(event.slice(6)) as T);
    }
  }
}
