import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { get } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { acquireControllerLock } from "../src/controller-lock.js";
import { createOverlordServer } from "../src/http/server.js";
import { drainForShutdown, shutdownDrainMs } from "../src/shutdown.js";

function engine(active: number) {
  return {
    active,
    draining: false,
    setDraining(value: boolean) {
      this.draining = value;
    },
    activeJobs() {
      return this.active;
    },
  };
}

test("shutdown: waits for the running jobs before stopping", async () => {
  const running = engine(1);
  let done = false;
  const drained = drainForShutdown(running, 10_000, 5).then((left) => {
    done = true;
    return left;
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(running.draining, true);
  assert.equal(done, false);
  running.active = 0;
  assert.equal(await drained, 0);
});

test("shutdown: gives up at the timeout and does not wait without one", async () => {
  assert.equal(await drainForShutdown(engine(2), 20, 5), 2);
  const immediate = engine(1);
  assert.equal(await drainForShutdown(immediate, 0), 1);
  assert.equal(immediate.draining, true);
  assert.equal(shutdownDrainMs(undefined), 0);
  assert.equal(shutdownDrainMs("1800"), 1_800_000);
  assert.throws(() => shutdownDrainMs("30m"), /OVERLORD_SHUTDOWN_DRAIN_SECONDS/);
});

test("shutdown: a second controller waits until the first releases the data", async () => {
  const directory = await mkdtemp(join(tmpdir(), "overlord-lock-"));
  try {
    const first = await acquireControllerLock(directory);
    let acquired = false;
    const second = acquireControllerLock(directory, 5).then((lock) => {
      acquired = true;
      return lock;
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(acquired, false);
    first.release();
    (await second).release();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("shutdown: closing the server cuts an event stream that never ends", async () => {
  const router = express.Router();
  router.get("/stream", (_request, response) => {
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(": ping\n\n");
  });
  const app = createOverlordServer({ apiToken: "t" }, [
    { publicRouter: router, close: async () => {} },
  ]);
  await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const { port } = app.server.address() as AddressInfo;
  const ended = new Promise<void>((resolve) =>
    get({ port, host: "127.0.0.1", path: "/stream" }, (response) => {
      response.on("error", () => {});
      response.on("close", resolve);
      response.resume();
      void app.close();
    }),
  );
  await ended;
});
