import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import test from "node:test";
import express from "express";
import { z } from "zod";
import { EnvironmentError, ExecutionFailure } from "@overlord/core/domain";
import { GitHubAppApiError, githubErrorStatus } from "@overlord/github";
import { createOverlordServer } from "../src/http/server.js";

const failures: Record<string, () => unknown> = {
  unknown: () => new Error("database is locked: /data/overlord.sqlite"),
  upstream: () => Object.assign(new Error("secret detail"), { status: 404 }),
  "not-found": () => new EnvironmentError("not_found", "Work not found"),
  infrastructure: () => new EnvironmentError("infrastructure", "Docker is not reachable"),
  denied: () => new ExecutionFailure("policy_denied", "Action not authorized"),
  invalid: () => z.object({ name: z.string() }).safeParse({}).error,
  github: () => new GitHubAppApiError(401, "/app", false),
};

const router = () => {
  const routes = express.Router();
  routes.all("/fail/:kind", express.json(), (request) => {
    throw failures[String(request.params.kind)]();
  });
  return routes;
};

test("every router and listener answers errors the same way and logs only the faults", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const server = createOverlordServer({ apiToken: "t", executionPort: 0 }, [
    { protectedRouter: router(), errorStatus: githubErrorStatus, close: async () => {} },
    {
      executionRouter: express.Router().get("/agent", () => {
        throw new Error("boom");
      }),
      close: async () => {},
    },
  ]);
  const listen = async (listener: typeof server.server) => {
    listener.listen(0, "127.0.0.1");
    await once(listener, "listening");
    return `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
  };
  const main = await listen(server.server);
  const execution = await listen(server.executionServer!);
  t.after(() => server.close());
  const call = async (url: string, body?: string) => {
    const response = await fetch(url, {
      method: body === undefined ? "GET" : "POST",
      headers: { Authorization: "Bearer t", "Content-Type": "application/json" },
      body,
    });
    return { status: response.status, body: (await response.json()) as { error: string } };
  };

  for (const [kind, status, error] of [
    ["not-found", 404, "Work not found"],
    ["denied", 422, "Action not authorized"],
    ["invalid", 422, "name: Invalid input: expected string, received undefined"],
  ] as const) {
    const answer = await call(`${main}/fail/${kind}`);
    assert.deepEqual([answer.status, answer.body.error], [status, error], kind);
  }
  assert.equal((await call(`${main}/fail/unknown`, "{")).status, 400);
  assert.equal(log.mock.callCount(), 0, "what the client did wrong is not a fault");

  for (const url of [`${main}/fail/unknown`, `${main}/fail/upstream`, `${execution}/agent`])
    assert.deepEqual(await call(url), { status: 500, body: { error: "Internal server error" } });
  assert.equal((await call(`${main}/fail/infrastructure`)).status, 503);
  assert.equal((await call(`${main}/fail/github`)).status, 502);
  assert.equal(log.mock.callCount(), 5);
  assert.match(String(log.mock.calls[0].arguments[1]), /database is locked/);
});
