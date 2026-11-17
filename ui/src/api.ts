export interface AgentDefinition {
  id: string;
  name: string;
  instructions: string;
  agentSelection: { provider: string; model?: string; effort?: string } | null;
  enabled: boolean;
  orchestrationBindingCount?: number;
  orchestrationWorkCount?: number;
  createdAt: string;
  updatedAt: string;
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
