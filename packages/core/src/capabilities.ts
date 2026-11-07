/** Capabilities belong to a session turn, independent of its ingress or runtime. */
export interface SessionCapabilityContext {
  source?: { type: string; id: string };
  workspace?: string;
  taskId?: string;
  runId?: string;
}

export interface SessionCapabilityLease {
  name: string;
  url: string;
  bearerTokenEnvVar: string;
  token: string;
  close(): void;
}

export interface SessionCapabilityProvider {
  open(context: SessionCapabilityContext): Promise<SessionCapabilityLease | undefined>;
}
