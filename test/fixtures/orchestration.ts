import type {
  OrchestrationConfig,
  ProfileRuntime,
  TriggerEvent,
  Work,
  Session,
  WorkInput,
  InboundEventRecord,
  ExternalResourceRef,
} from "@overlord/core/domain";

/** Sets runtime policies on the first Profile (the one the default rule picks). */
export function profileRuntime(settings: OrchestrationConfig, patch: ProfileRuntime) {
  settings.profiles[0].runtime = { ...settings.profiles[0].runtime, ...patch };
}

export function config(): OrchestrationConfig {
  return {
    version: 1,
    integrations: [
      {
        id: "main",
        provider: "linear",
        eventTypes: ["work.requested", "input.received"],
        createWorkOn: ["work.requested"],
      },
    ],
    agents: [
      {
        id: "developer",
        version: 1,
        runtime: "runtime-x",
        instructionsRef: "developer.md",
        capabilities: ["git"],
      },
    ],
    workspaces: ["alpha", "beta"].map((id) => ({
      id,
      version: 1,
      isolation: "per_work",
    })),
    environments: ["go", "python"].map((id) => ({
      id,
      version: 1,
      backend: "compute-x",
      capabilities: ["exec"],
      configuration: {},
    })),
    profiles: [
      {
        id: "alpha",
        version: 1,
        name: "Alpha",
        autonomy: {},
        allowedAgents: [],
        coordinator: "developer",
        defaultEnvironment: "go",
      },
      {
        id: "beta",
        version: 1,
        name: "Beta",
        autonomy: {},
        allowedAgents: [],
        coordinator: "developer",
        defaultEnvironment: "python",
      },
    ],
    intakeRules: [
      {
        id: "alpha",
        version: 1,
        enabled: true,
        integrationId: "main",
        match: { project: "project-a" },
        priority: 100,
        profileId: "alpha",
      },
      {
        id: "beta",
        version: 1,
        enabled: true,
        integrationId: "main",
        match: { project: "project-b" },
        priority: 100,
        profileId: "beta",
      },
    ],
  };
}

export function event(overrides: Partial<TriggerEvent> = {}): TriggerEvent {
  return {
    schemaVersion: 1,
    id: "event-1",
    integrationId: "main",
    provider: "linear",
    providerEventId: "delivery-1",
    eventType: "work.requested",
    resource: { provider: "linear", type: "issue", id: "stable-uuid", display: "OVL-1" },
    actor: { id: "user" },
    occurredAt: "2026-11-09T10:00:00Z",
    receivedAt: "2026-11-09T10:00:01Z",
    payloadRef: "payload:1",
    context: { project: "project-a", team: "team-a" },
    input: "Fix bug",
    ...overrides,
  };
}

/** Fake port: no filesystem, database, SDK, credentials or network. */
export class MemoryIngestionRepository {
  works: Work[] = [];
  sessions: Session[] = [];
  events: InboundEventRecord[] = [];
  inputs: WorkInput[] = [];
  transaction<T>(operation: () => T): T {
    const snapshot = structuredClone([
      this.works,
      this.sessions,
      this.events,
      this.inputs,
    ] as const);
    try {
      return operation();
    } catch (error) {
      [this.works, this.sessions, this.events, this.inputs] = snapshot;
      throw error;
    }
  }
  findEvent(
    integrationId: string,
    provider: string,
    providerEventId: string,
  ): InboundEventRecord | null {
    return (
      this.events.find(
        (item) =>
          item.event.integrationId === integrationId &&
          item.event.provider === provider &&
          item.event.providerEventId === providerEventId,
      ) ?? null
    );
  }
  findWork(integrationId: string, resource: ExternalResourceRef): Work | null {
    return (
      this.works.find(
        (work) =>
          work.integrationId === integrationId &&
          work.resource.provider === resource.provider &&
          work.resource.type === resource.type &&
          work.resource.id === resource.id,
      ) ?? null
    );
  }
  saveEvent(record: InboundEventRecord): void {
    this.events.push(structuredClone(record));
  }
  insertWork(work: Work): void {
    this.works.push(structuredClone(work));
  }
  saveWorkState(work: Work): void {
    this.works = this.works.map((item) => (item.id === work.id ? structuredClone(work) : item));
  }
  insertSession(session: Session): void {
    this.sessions.push(structuredClone(session));
  }
  appendInput(input: Omit<WorkInput, "sequence">): WorkInput {
    const record = {
      ...input,
      sequence: this.inputs.filter((item) => item.workId === input.workId).length + 1,
    };
    this.inputs.push(structuredClone(record));
    return record;
  }
}
