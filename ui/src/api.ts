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

const unauthorized = new Set<() => void>();
/** Called when the server no longer accepts this tab's token or session. */
export function onUnauthorized(listener: () => void): () => void {
  unauthorized.add(listener);
  return () => void unauthorized.delete(listener);
}
function failure(status: number, detail = ""): ApiError {
  if (status === 401) for (const listener of unauthorized) listener();
  return new ApiError(detail || `HTTP ${status}`, status);
}

/** The admin token, when this tab has one. Without it the OIDC session cookie authenticates. */
export function authHeaders(): Record<string, string> {
  const token = sessionStorage.getItem("overlord-token");
  return token ? { Authorization: `Bearer ${token}` } : {};
}

export async function api<T>(path: string, options: RequestInit = {}): Promise<T> {
  return (await request<T>(path, options)).data;
}

/** One page of a list endpoint and, unless it is the last, the cursor of the next. */
export async function page<T>(path: string, cursor?: string | null) {
  const url = cursor ? `${path}${path.includes("?") ? "&" : "?"}cursor=${cursor}` : path;
  const { data, response } = await request<T>(url);
  return { data, next: response.headers.get("X-Next-Cursor") };
}

/** The newest records of a list, following its pages until there are `count` of them or no more. */
export async function list<T>(path: string, count = Infinity) {
  const items: T[] = [];
  let cursor: string | null = null;
  do {
    const limit = Math.min(500, count - items.length);
    const result: { data: T[]; next: string | null } = await page<T[]>(
      `${path}${path.includes("?") ? "&" : "?"}limit=${limit}`,
      cursor,
    );
    items.push(...result.data);
    cursor = result.next;
  } while (cursor && items.length < count);
  return { items, more: cursor !== null };
}

async function request<T>(path: string, options: RequestInit = {}) {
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
    throw failure(response.status, detail);
  }
  return { data: data as T, response };
}

export function date(value: string): string {
  return new Date(value).toLocaleString("en-US", { dateStyle: "short", timeStyle: "short" });
}

/** Streams server-sent events with fetch: EventSource cannot send the admin token header. */
export async function stream<T>(path: string, onValue: (value: T) => void, signal: AbortSignal) {
  const response = await fetch(path, { headers: authHeaders(), signal });
  if (!response.ok || !response.body) throw failure(response.status);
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
