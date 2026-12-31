import { api, ApiError } from "./api";
import type { PollState } from "./poll";

export interface SystemHealth {
  healthy: boolean;
  enabled: boolean;
  draining: boolean;
}

export async function readSystemHealth(): Promise<SystemHealth> {
  const [engine, healthy] = await Promise.all([
    api<{ enabled: boolean; draining: boolean }>("/engine/status"),
    api("/health").then(
      () => true,
      (reason: unknown) => {
        if (reason instanceof ApiError && reason.status === 503) return false;
        throw reason;
      },
    ),
  ]);
  return { healthy, enabled: engine.enabled, draining: engine.draining };
}

/** The sidebar dot. It is green only when the last check succeeded and nothing is wrong. */
export function systemStatus({ data, error }: PollState<SystemHealth>): {
  tone: "ok" | "warn" | "down" | "unknown";
  label: string;
} {
  if (error) return { tone: "down", label: "Status unavailable" };
  if (!data) return { tone: "unknown", label: "Checking status…" };
  if (!data.healthy) return { tone: "down", label: "System unhealthy" };
  if (data.draining) return { tone: "warn", label: "Engine draining" };
  if (!data.enabled) return { tone: "warn", label: "Engine paused" };
  return { tone: "ok", label: "System operational" };
}
