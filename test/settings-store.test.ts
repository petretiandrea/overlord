import { onDatabase } from "./fixtures/sqlite.js";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import express from "express";

import { orchestrationConfigSchema } from "../src/config/orchestration-config.js";
import { DatabaseConfigurationStore } from "../src/config/orchestration-config-store.js";
import { settingsHttp } from "../src/http/settings.js";
import { httpErrors } from "../src/http/errors.js";
import { config } from "./fixtures/orchestration.js";

interface Body {
  revision: number;
  pendingRestart: string[];
  sections: {
    execution: {
      allowedCredentials: string[];
      github: { repositories: Record<string, { workflows?: string }> };
    };
  };
  entries: { revision: number }[];
}

const seed = () => orchestrationConfigSchema.parse(config());

async function withDirectory<T>(run: (path: string) => Promise<T>) {
  const directory = await mkdtemp(join(tmpdir(), "overlord-settings-"));
  try {
    return await run(join(directory, "settings.db"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("the file seeds the first start only: later starts read what was saved", async () => {
  await withDirectory(async (path) => {
    const first = onDatabase(path, (db) => DatabaseConfigurationStore.open(db, seed()));
    await first.updateSettings((draft) => {
      draft.execution.maxFollowUps = 7;
    }, 1);
    first.close();
    // A different file is offered again, as when the old orchestration.json is still on the volume.
    const stale = seed();
    stale.execution.maxFollowUps = 1;
    const second = onDatabase(path, (db) => DatabaseConfigurationStore.open(db, stale));
    assert.equal(second.startup().execution.maxFollowUps, 7);
    assert.equal(second.startup().revision, 2);
    second.close();
    assert.throws(
      () =>
        onDatabase(join(path, "..", "empty.db"), (db) =>
          DatabaseConfigurationStore.open(db, undefined),
        ),
      /No settings saved yet/,
    );
  });
});

test("a change is traced, refused when stale, and tells what waits for a restart", async () => {
  await withDirectory(async (path) => {
    const store = onDatabase(path, (db) => DatabaseConfigurationStore.open(db, seed()));
    await store.updateSettings((draft) => {
      draft.execution.github = {
        permissions: { contents: "write", pull_requests: "write" },
        repositories: { "acme/api": { contents: "write", workflows: "write" } },
      };
    }, 1);
    await store.updateSettings((draft) => {
      draft.workspaceRetention = { enabled: true, archiveAfterMs: 1000, releaseAfterMs: 5000 };
    }, 2);
    await assert.rejects(
      store.updateSettings((draft) => {
        draft.execution.maxFollowUps = 9;
      }, 2),
      /revision changed/,
    );
    await assert.rejects(
      store.updateSettings((draft) => {
        (draft.execution as Record<string, unknown>).maxFollowUps = -1;
      }, 3),
    );
    // Both apply at once; only what is built at start waits for the restart.
    assert.deepEqual(store.pendingRestart(), []);
    assert.equal(store.retention().archiveAfterMs, 1000);
    const trace = store.audit();
    assert.deepEqual(
      trace.map((entry) => [entry.section, entry.revision]),
      [
        ["workspaceRetention", 3],
        ["execution", 2],
      ],
    );
    assert.equal(
      (trace[1].after as { github: { repositories: Record<string, unknown> } }).github.repositories[
        "acme/api"
      ] !== undefined,
      true,
    );
    store.close();
  });
});

test("the settings API edits the security perimeter key by key, with a trace and a safe restart", async () => {
  await withDirectory(async (path) => {
    const store = onDatabase(path, (db) => DatabaseConfigurationStore.open(db, seed()));
    let busy = 2;
    let restarted = 0;
    const app = express().use(express.json());
    app.use(
      settingsHttp(store, {
        busy: () => busy,
        restart: () => restarted++,
      }).protectedRouter,
    );
    app.use(httpErrors());
    const server: Server = await new Promise((resolve) => {
      const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
    });
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("No server address");
      const base = `http://127.0.0.1:${address.port}`;
      const call = async (method: string, route: string, body?: unknown) => {
        const response = await fetch(base + route, {
          method,
          headers: { "Content-Type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: response.status, body: (await response.json()) as Body };
      };
      const initial = await call("GET", "/settings");
      assert.equal(initial.status, 200);
      assert.equal(initial.body.revision, 1);
      assert.deepEqual(initial.body.pendingRestart, []);

      const grant = await call("PUT", "/settings/execution", {
        expectedRevision: 1,
        value: {
          github: {
            permissions: { contents: "write", pull_requests: "write" },
            repositories: {
              "acme/api": { contents: "write", pull_requests: "write", workflows: "write" },
            },
          },
        },
      });
      assert.equal(grant.status, 200);
      assert.equal(grant.body.revision, 2);
      assert.equal(
        grant.body.sections.execution.github.repositories["acme/api"].workflows,
        "write",
      );
      // The other keys of execution stay as they were.
      assert.deepEqual(
        grant.body.sections.execution.allowedCredentials,
        initial.body.sections.execution.allowedCredentials,
      );

      const limits = await call("PUT", "/settings/execution", {
        expectedRevision: 2,
        value: { maxConcurrent: 5, allowNetworkEgress: true },
      });
      assert.deepEqual(limits.body.pendingRestart, [], "both apply without a restart");

      assert.equal(
        (await call("PUT", "/settings/execution", { expectedRevision: 3, value: { nonsense: 1 } }))
          .status,
        422,
      );
      assert.equal(
        (await call("PUT", "/settings/execution", { expectedRevision: 1, value: {} })).status,
        409,
      );
      assert.equal(
        (await call("PUT", "/settings/profiles", { expectedRevision: 3, value: [] })).status,
        404,
      );
      assert.equal((await call("PUT", "/settings/execution", { value: {} })).status, 422);

      const audit = await call("GET", "/settings/audit?limit=5");
      assert.deepEqual(
        audit.body.entries.map((entry: { revision: number }) => entry.revision),
        [3, 2],
      );

      assert.equal((await call("POST", "/settings/restart")).status, 409);
      assert.equal(restarted, 0);
      busy = 0;
      assert.equal((await call("POST", "/settings/restart")).status, 202);
      await new Promise((resolve) => setTimeout(resolve, 600));
      assert.equal(restarted, 1);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      store.close();
    }
  });
});
