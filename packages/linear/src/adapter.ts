import { EnvironmentError } from "@overlord/core/domain";
import { randomBytes } from "node:crypto";
import {
  authorizationUrl,
  exchangeOAuthCode,
  refreshOAuthToken,
  parseAgentEvent,
  LinearClient,
  type LinearAgentClient,
} from "./client.js";
import { LinearStore } from "./store.js";
export interface LinearConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}
export interface LinearIntake {
  /** With `linear`, the organization can also be written to: its publisher is registered. */
  installed(organizationId: string, linear?: Pick<LinearAdapter, "executionClient">): Promise<void>;
  ingest(payload: unknown, deliveryId: string, adapter: LinearAdapter): Promise<void>;
  cancel(organizationId: string, issueId: string): void | Promise<void>;
}
/** OAuth control plane and durable provider inbox. Execution belongs exclusively to core. */
export class LinearAdapter {
  private readonly states = new Map<string, number>();
  private readonly active = new Set<Promise<void>>();
  private readonly refreshing = new Map<string, Promise<string>>();
  private processing = false;
  private closed = false;
  private readonly timer: NodeJS.Timeout;
  constructor(
    private readonly store: LinearStore,
    private readonly config: LinearConfig,
    private readonly intake: LinearIntake,
    private readonly request: typeof fetch = fetch,
    private readonly makeClient: (token: string) => LinearAgentClient = (token) =>
      new LinearClient(token),
  ) {
    this.timer = setInterval(() => this.processInbox(), 1000);
    this.processInbox();
  }
  receiveWebhook(deliveryId: string, payload: string) {
    const inserted = this.store.receiveWebhook(deliveryId, payload);
    if (!inserted) return false;
    const event = parseAgentEvent(JSON.parse(payload));
    if (event?.action === "stop" && event.organizationId) {
      const issue = event.issueId ?? this.knownIssue(event.sessionId, event.organizationId);
      if (issue) {
        const task = Promise.resolve(this.intake.cancel(event.organizationId, issue)).catch(
          () => {},
        );
        this.active.add(task);
        void task.finally(() => this.active.delete(task));
      }
    }
    this.processInbox();
    return true;
  }
  private processInbox() {
    if (this.processing || this.closed) return;
    this.processing = true;
    const operation = (async () => {
      for (const item of this.store.pendingWebhooks()) {
        try {
          await this.intake.ingest(JSON.parse(item.payload), item.deliveryId, this);
          this.store.markWebhookDone(item.deliveryId);
        } catch {
          this.store.deferWebhook(item.deliveryId);
          console.error("Linear ingestion deferred", item.deliveryId);
        }
      }
    })();
    this.active.add(operation);
    void operation
      .catch(() => console.error("Linear inbox unavailable"))
      .finally(() => {
        this.active.delete(operation);
        this.processing = false;
      });
  }
  installedOrganizations() {
    return this.store.installedOrganizations();
  }
  async executionClient(organizationId: string) {
    return new LinearClient(await this.accessToken(organizationId));
  }
  async executionMcpRequest(organizationId: string, init: RequestInit, readOnly: boolean) {
    const token = await this.accessToken(organizationId);
    const headers = new Headers(init.headers);
    headers.set("authorization", "Bearer " + token);
    return this.request("https://mcp.linear.app/mcp" + (readOnly ? "/readonly" : ""), {
      ...init,
      headers,
      redirect: "error",
    });
  }
  async executionSession(sessionId: string, organizationId: string) {
    const bound = this.store.getLinearOrganization(sessionId);
    if (bound && bound !== organizationId) throw new Error("Linear session organization mismatch");
    return (await this.client(organizationId)).getSession(sessionId);
  }
  knownIssue(sessionId: string, organizationId: string) {
    return this.store.getLinearOrganization(sessionId) === organizationId
      ? this.store.getLinearIssue(sessionId)
      : null;
  }
  bindExecutionSession(sessionId: string, organizationId: string, issueId: string) {
    this.store.bindLinearSession(sessionId, organizationId, issueId);
  }
  async linkExecutionSession(sessionId: string, organizationId: string, workId: string) {
    if (this.store.getLinearOrganization(sessionId) !== organizationId)
      throw new Error("Linear session organization mismatch");
    const url = new URL("/app/dashboard", new URL(this.config.redirectUri).origin);
    url.searchParams.set("work", workId);
    await (
      await this.executionClient(organizationId)
    ).addSessionExternalUrl(sessionId, {
      label: "Open Overlord",
      url: url.href,
    });
  }
  async triggerCatalog() {
    return {
      organizations: await Promise.all(
        this.installedOrganizations().map(async (id) => {
          const client = await this.client(id);
          const [catalog, name] = await Promise.all([
            client.getCatalog(),
            client.getOrganizationName?.().catch(() => id) ?? Promise.resolve(id),
          ]);
          return { id, name, ...catalog };
        }),
      ),
    };
  }
  installationUrl() {
    for (const [state, time] of this.states)
      if (Date.now() - time > 600000) this.states.delete(state);
    const state = randomBytes(24).toString("hex");
    this.states.set(state, Date.now());
    return authorizationUrl({
      clientId: this.config.clientId,
      redirectUri: this.config.redirectUri,
      state,
      scopes: ["read", "write", "app:assignable", "app:mentionable"],
    });
  }
  async completeInstallation(state: string, code: string) {
    const created = this.states.get(state);
    this.states.delete(state);
    if (!created || Date.now() - created > 600000 || !code)
      throw new EnvironmentError("policy_denied", "Invalid OAuth state");
    const tokens = await exchangeOAuthCode({ ...this.config, code }, this.request);
    const organizationId = await this.makeClient(tokens.access_token).getOrganizationId();
    this.store.saveCredential(
      organizationId,
      tokens.access_token,
      tokens.refresh_token,
      Date.now() + tokens.expires_in * 1000,
    );
    await this.intake.installed(organizationId);
    return organizationId;
  }
  private async client(organizationId: string) {
    return this.makeClient(await this.accessToken(organizationId));
  }
  private async accessToken(organizationId: string): Promise<string> {
    const current = this.store.getCredential(organizationId);
    if (!current) throw new Error("Linear installation token missing");
    if (!current.expiresAt || current.expiresAt > Date.now() + 60000) return current.accessToken;
    const pending = this.refreshing.get(organizationId);
    if (pending) return pending;
    if (!current.refreshToken) throw new Error("Linear token expired");
    const operation = (async () => {
      const tokens = await refreshOAuthToken(
        {
          clientId: this.config.clientId,
          clientSecret: this.config.clientSecret,
          refreshToken: current.refreshToken!,
        },
        this.request,
      );
      this.store.saveCredential(
        organizationId,
        tokens.access_token,
        tokens.refresh_token,
        Date.now() + tokens.expires_in * 1000,
      );
      return tokens.access_token;
    })();
    this.refreshing.set(organizationId, operation);
    try {
      return await operation;
    } finally {
      this.refreshing.delete(organizationId);
    }
  }
  async close() {
    this.closed = true;
    clearInterval(this.timer);
    await Promise.allSettled([...this.active]);
  }
}
