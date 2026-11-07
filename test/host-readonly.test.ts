import assert from "node:assert/strict";
import test from "node:test";
import { ExecutionEnvironments, type ExecutionEnvironment } from "@overlord/core";
import { HostReadOnlyEnvironment } from "@overlord/codex";

test("host read-only runtime requires explicit operator opt-in", async () => {
  const previous = process.env.OVERLORD_ALLOW_HOST_READONLY;
  delete process.env.OVERLORD_ALLOW_HOST_READONLY;
  let prepared = false;
  try {
    const host = new HostReadOnlyEnvironment({
      async prepare() {
        prepared = true;
        return { source: "unused" };
      },
    });
    await assert.rejects(
      host.start("workspace", { type: "host-readonly" }, new AbortController().signal),
      /OVERLORD_ALLOW_HOST_READONLY=1/,
    );
    assert.equal(prepared, false);
  } finally {
    if (previous === undefined) delete process.env.OVERLORD_ALLOW_HOST_READONLY;
    else process.env.OVERLORD_ALLOW_HOST_READONLY = previous;
  }
});

test("restarted host workspace lifecycle never calls Docker runtime", async () => {
  let dockerCalls = 0;
  let hostStops = 0;
  const container: ExecutionEnvironment = {
    inspect: async () => {
      dockerCalls++;
      throw new Error("Docker unavailable");
    },
    start: async () => {
      dockerCalls++;
      throw new Error("Docker unavailable");
    },
    stop: async () => {
      dockerCalls++;
      throw new Error("Docker unavailable");
    },
  };
  const host: ExecutionEnvironment = {
    inspect: async () => null,
    start: async () => {
      throw new Error("Unused");
    },
    stop: async () => {
      hostStops++;
    },
  };
  const environments = new ExecutionEnvironments(container, host, () => "host-readonly");
  assert.equal(await environments.inspect("workspace"), null);
  await environments.stop("workspace");
  assert.equal(hostStops, 1);
  assert.equal(dockerCalls, 0);
});
