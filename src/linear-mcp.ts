import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Request, Response } from "express";
import type { Work } from "@overlord/core/domain";

export interface LinearMcpBridge {
  available(work: Work): boolean;
  forward(work: Work, init: RequestInit): Promise<globalThis.Response>;
}

/** Relay official MCP protocol. App credentials never enter agent compute. */
export async function relayLinearMcp(
  bridge: LinearMcpBridge,
  work: Work,
  session: { id?: string },
  request: Request,
  response: Response,
  signal: AbortSignal,
) {
  const sessionId = request.get("mcp-session-id");
  if (sessionId && sessionId !== session.id) {
    response.status(403).json({ error: "Linear MCP session belongs to another execution" });
    return;
  }
  const headers = new Headers({ accept: "application/json, text/event-stream" });
  const version = request.get("mcp-protocol-version");
  if (version) headers.set("mcp-protocol-version", version);
  if (sessionId) headers.set("mcp-session-id", sessionId);
  if (request.method === "POST") headers.set("content-type", "application/json");
  const upstream = await bridge.forward(work, {
    method: request.method,
    headers,
    ...(request.method === "POST" ? { body: JSON.stringify(request.body) } : {}),
    signal,
  });
  if (!upstream.ok) {
    await upstream.body?.cancel();
    response.status(upstream.status).json({
      error: [401, 403].includes(upstream.status)
        ? `Linear MCP authorization failed (${upstream.status}); check App installation and permissions in Overlord`
        : `Linear MCP request failed (${upstream.status}); inspect provider before retrying writes`,
    });
    return;
  }
  const nextSession = upstream.headers.get("mcp-session-id");
  if (nextSession) session.id = nextSession;
  if (request.method === "DELETE") delete session.id;
  response.status(upstream.status);
  for (const name of ["content-type", "mcp-session-id", "mcp-protocol-version", "retry-after"]) {
    const value = upstream.headers.get(name);
    if (value) response.setHeader(name, value);
  }
  if (!upstream.body) {
    response.end();
    return;
  }
  response.flushHeaders();
  await pipeline(
    Readable.fromWeb(upstream.body as import("node:stream/web").ReadableStream),
    response,
    { signal },
  );
}
