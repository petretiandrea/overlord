import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { AgentRunner, EnvironmentSession, Recipe } from "@overlord/core";

type Reply = { result?: unknown; error?: { code?: number; message?: string } };
type Pending = {
  method: string;
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
};

class AcpConnection {
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private buffer = "";
  private stderr = "";
  private closed = false;

  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly onUpdate: (update: unknown) => void,
    private readonly permissionMode: "deny" | "allow-once",
    private readonly onPermission: (decision: "denied" | "allowed-once") => void,
    private readonly signal: AbortSignal,
  ) {
    child.stdout.on("data", (chunk: Buffer) => this.receive(chunk));
    child.stdout.on("error", (error) => this.fail(error));
    child.stderr.on("data", (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString()).slice(-4096);
    });
    child.stderr.on("error", (error) => this.fail(error));
    child.stdin.on("error", (error) => this.fail(error));
    child.on("error", (error) => this.fail(error));
    child.on("close", (code) =>
      this.fail(new Error(`ACP process exited (${code ?? "unknown"}): ${this.stderr.trim()}`)),
    );
  }

  private receive(chunk: Buffer): void {
    this.buffer += chunk.toString();
    if (this.buffer.length > 1024 * 1024) {
      this.fail(new Error("ACP frame exceeds 1 MiB"));
      this.child.kill();
      return;
    }
    let end: number;
    while ((end = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, end).trim();
      this.buffer = this.buffer.slice(end + 1);
      if (!line) continue;
      let frame: Record<string, unknown>;
      try {
        const value: unknown = JSON.parse(line);
        if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
        frame = value as Record<string, unknown>;
      } catch {
        this.fail(new Error("Invalid ACP JSON-RPC frame"));
        this.child.kill();
        return;
      }
      try {
        this.handle(frame);
      } catch (error) {
        this.fail(error instanceof Error ? error : new Error(String(error)));
        this.child.kill();
        return;
      }
    }
  }

  private handle(frame: Record<string, unknown>): void {
    if (typeof frame.id === "number" && !frame.method) {
      const pending = this.pending.get(frame.id);
      if (!pending) return;
      this.pending.delete(frame.id);
      clearTimeout(pending.timer);
      const reply = frame as Reply;
      if (reply.error) {
        const error = new Error(
          `ACP ${pending.method} ${reply.error.code ?? "error"}: ${reply.error.message ?? "unknown"}`,
        ) as Error & { providerData?: unknown };
        error.providerData = (reply.error as { data?: unknown }).data;
        pending.reject(error);
      } else pending.resolve(reply.result);
      return;
    }
    if (typeof frame.method !== "string") return;
    if (frame.id !== undefined) {
      let outcome: { outcome: "cancelled" } | { outcome: "selected"; optionId: string } = {
        outcome: "cancelled",
      };
      if (frame.method === "session/request_permission") {
        const params = frame.params as
          { options?: { optionId?: string; kind?: string }[] } | undefined;
        const once = params?.options?.find(
          (option) => option.kind === "allow_once" && typeof option.optionId === "string",
        );
        if (this.permissionMode === "allow-once" && !this.signal.aborted && once?.optionId)
          outcome = { outcome: "selected", optionId: once.optionId };
        this.onPermission(outcome.outcome === "selected" ? "allowed-once" : "denied");
      }
      this.send({
        jsonrpc: "2.0",
        id: frame.id,
        ...(frame.method === "session/request_permission"
          ? { result: { outcome } }
          : { error: { code: -32601, message: "Unsupported client request" } }),
      });
      return;
    }
    if (frame.method === "session/update") {
      try {
        this.onUpdate(frame.params);
      } catch (error) {
        this.fail(error instanceof Error ? error : new Error(String(error)));
        this.child.kill();
      }
    }
  }

  private send(frame: unknown): void {
    if (this.closed || this.child.stdin.destroyed) throw new Error("ACP connection closed");
    this.child.stdin.write(`${JSON.stringify(frame)}\n`);
  }

  request(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`ACP request timed out: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { method, resolve, reject, timer });
      try {
        this.send({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  notify(method: string, params: unknown): void {
    this.send({ jsonrpc: "2.0", method, params });
  }

  private fail(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    this.pending.clear();
  }

  close(): void {
    this.fail(new Error("ACP connection closed"));
    this.child.kill();
  }
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid ACP response");
  return value as Record<string, unknown>;
}

function selectOption(options: unknown, id: string, value: string): void {
  const option = Array.isArray(options)
    ? options.find(
        (item: unknown) =>
          item &&
          typeof item === "object" &&
          "id" in item &&
          item.id === id &&
          "type" in item &&
          item.type === "select",
      )
    : undefined;
  if (!option) throw new Error(`ACP provider does not advertise ${id} selection`);
  if (
    !Array.isArray(option.options) ||
    !option.options.some(
      (choice: unknown) =>
        choice &&
        typeof choice === "object" &&
        (("value" in choice && choice.value === value) || ("id" in choice && choice.id === value)),
    )
  )
    throw new Error(`ACP provider does not offer ${id} value ${value}`);
}

export class AcpAgent implements AgentRunner {
  async run(
    session: EnvironmentSession,
    agent: Recipe["agent"],
    prompt: string,
    onEvent: (event: unknown) => void,
    signal: AbortSignal,
    threadId?: string,
    startPrompt = prompt,
  ): Promise<{ summary: string; threadId?: string }> {
    if (agent.type !== "acp") throw new Error(`Unsupported agent: ${agent.type}`);
    if (session.sandbox !== "container" || !session.open || !session.cwd)
      throw new Error("ACP agent requires interactive isolated runtime");
    if (agent.permissions === "allow-once" && process.env.OVERLORD_ALLOW_ACP_PERMISSIONS !== "1")
      throw new Error("ACP permissions require OVERLORD_ALLOW_ACP_PERMISSIONS=1");
    signal.throwIfAborted();
    if (agent.version) {
      const result = await session.run([agent.command, "--version"], { signal });
      const actual = result.output.match(/\b\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?\b/)?.[0];
      if (result.exitCode !== 0 || actual !== agent.version)
        throw new Error(
          `ACP provider version mismatch: expected ${agent.version}, got ${actual ?? "unavailable"}`,
        );
    }
    const child = session.open([agent.command, ...agent.args], signal);
    let summary = "";
    let collecting = false;
    const connection = new AcpConnection(
      child,
      (params) => {
        const envelope = object(params);
        const update = object(envelope.update);
        if (collecting && update.sessionUpdate === "agent_message_chunk") {
          const content = object(update.content);
          if (content.type === "text" && typeof content.text === "string") summary += content.text;
        }
        onEvent({ type: "acp.session_update", update });
      },
      agent.permissions ?? "deny",
      (decision) => onEvent({ type: "agent.permission", decision }),
      signal,
    );
    let sessionId: string | undefined;
    let cancelTimer: NodeJS.Timeout | undefined;
    const cancel = () => {
      if (sessionId) {
        try {
          connection.notify("session/cancel", { sessionId });
        } catch {
          /* closing */
        }
        cancelTimer = setTimeout(() => connection.close(), 2000);
        cancelTimer.unref();
      } else {
        connection.close();
      }
    };
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    try {
      const initialized = object(
        await connection.request(
          "initialize",
          {
            protocolVersion: 1,
            clientCapabilities: {
              fs: { readTextFile: false, writeTextFile: false },
              terminal: false,
            },
            clientInfo: { name: "overlord", version: "0.1.0" },
          },
          30_000,
        ),
      );
      if (initialized.protocolVersion !== 1) throw new Error("Unsupported ACP protocol version");
      const capability = object(initialized.agentCapabilities ?? {});
      const mcpCapability = object(capability.mcpCapabilities ?? {});
      const authMethods = Array.isArray(initialized.authMethods)
        ? initialized.authMethods
            .filter((value: unknown) => value && typeof value === "object" && "id" in value)
            .map((value: { id: unknown }) => value.id)
            .filter((id: unknown): id is string => typeof id === "string")
        : [];
      onEvent({
        type: "acp.capabilities",
        authMethods,
        mcpHttp: mcpCapability.http === true,
        loadSession: capability.loadSession === true,
      });
      if (session.mcpServers?.length && mcpCapability.http !== true)
        throw new Error("ACP provider does not support HTTP MCP servers");
      const mcpServers = (session.mcpServers ?? []).map((server) => {
        if (!server.bearerToken) throw new Error(`MCP token unavailable: ${server.name}`);
        return {
          type: "http",
          name: server.name,
          url: server.url,
          headers: [{ name: "Authorization", value: `Bearer ${server.bearerToken}` }],
        };
      });
      if (agent.authMethod) {
        if (!authMethods.includes(agent.authMethod))
          throw new Error(`ACP provider does not advertise auth method ${agent.authMethod}`);
        await connection.request("authenticate", { methodId: agent.authMethod }, 30_000);
      }
      const options = { cwd: session.cwd, mcpServers };
      let resumed = false;
      let sessionConfigOptions: unknown;
      if (threadId) {
        const capabilities = initialized.agentCapabilities as Record<string, unknown> | undefined;
        if (capabilities?.loadSession !== true)
          throw new Error("ACP provider cannot load saved session");
        try {
          const loaded = object(
            await connection.request("session/load", { ...options, sessionId: threadId }, 30_000),
          );
          sessionConfigOptions = loaded.configOptions;
          sessionId = threadId;
          resumed = true;
        } catch (error) {
          if (
            !/ACP session\/load -32002:|session.{0,80}(?:not found|does not exist)/i.test(
              String(error),
            )
          )
            throw error;
          onEvent({ type: "session.restarted", reason: "Saved ACP session unavailable" });
        }
      }
      if (!resumed) {
        const created = object(await connection.request("session/new", options, 30_000));
        if (typeof created.sessionId !== "string" || !created.sessionId)
          throw new Error("ACP server returned no session ID");
        sessionId = created.sessionId;
        sessionConfigOptions = created.configOptions;
        onEvent({ type: "thread.started", thread_id: sessionId });
      }
      if (agent.model) {
        selectOption(sessionConfigOptions, "model", agent.model);
        const updated = object(
          await connection.request(
            "session/set_config_option",
            { sessionId, configId: "model", value: agent.model },
            30_000,
          ),
        );
        sessionConfigOptions = updated.configOptions ?? sessionConfigOptions;
      }
      if (agent.effort) {
        const candidates = agent.effortOption
          ? [agent.effortOption]
          : ["reasoning_effort", "effort", "thinking"];
        const effortId = candidates.find(
          (id) =>
            Array.isArray(sessionConfigOptions) &&
            sessionConfigOptions.some(
              (option: unknown) =>
                option &&
                typeof option === "object" &&
                "id" in option &&
                option.id === id &&
                "type" in option &&
                option.type === "select",
            ),
        );
        if (!effortId) throw new Error("ACP provider does not advertise effort selection");
        selectOption(sessionConfigOptions, effortId, agent.effort);
        await connection.request(
          "session/set_config_option",
          {
            sessionId,
            configId: effortId,
            value: agent.effort,
          },
          30_000,
        );
      }
      onEvent({
        type: "agent.selection",
        provider: "acp",
        model: agent.model ?? null,
        effort: agent.effort ?? null,
        validated: true,
      });
      collecting = true;
      const answer = object(
        await connection.request(
          "session/prompt",
          {
            sessionId,
            prompt: [{ type: "text", text: resumed ? prompt : startPrompt }],
          },
          90 * 60_000,
        ),
      );
      if (signal.aborted || answer.stopReason === "cancelled")
        throw new Error("ACP turn cancelled");
      return { summary: summary.trim(), threadId: sessionId };
    } finally {
      signal.removeEventListener("abort", cancel);
      if (cancelTimer) clearTimeout(cancelTimer);
      connection.close();
    }
  }
}
