import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { notesBudget, selectNotes, type MemoryNote } from "@overlord/core/domain";
import { KnowledgeStore, knowledgeFor } from "../src/knowledge.js";
import { knowledgeHttp } from "../src/http/knowledge.js";
import { createOverlordServer } from "../src/http/server.js";
import { fixture } from "./fixtures/engine.js";

const NOW = Date.parse("2026-12-22T10:00:00.000Z");
const note = (id: string, text: string, overrides: Partial<MemoryNote> = {}): MemoryNote => ({
  id,
  repository: null,
  text,
  source: "admin",
  createdAt: new Date(NOW - Number(id.replace(/\D/g, "")) * 1000).toISOString(),
  ...overrides,
});
const pick = (notes: MemoryNote[], maxChars = 10_000, repositories: string[] = ["acme/backend"]) =>
  selectNotes(notes, { repositories, now: NOW, maxChars });

test("expired and obsolete notes are never injected", () => {
  const notes = [
    note("n1", "fresh"),
    note("n2", "expired", { expiresAt: new Date(NOW - 1).toISOString() }),
    note("n3", "still valid", { expiresAt: new Date(NOW + 60_000).toISOString() }),
    note("n4", "obsolete", { obsolete: true }),
  ];
  assert.deepEqual(
    pick(notes).selected.map((n) => n.id),
    ["n1", "n3"],
  );
});

test("repository notes apply only to Works that touch the repository; only the owner's global notes always do", () => {
  const notes = [
    note("n1", "global"),
    note("n2", "backend", { repository: "acme/backend" }),
    note("n3", "frontend", { repository: "acme/frontend" }),
    note("n4", "global from an agent", { source: "agent" }),
  ];
  assert.deepEqual(
    pick(notes).selected.map((n) => n.id),
    ["n1", "n2"],
  );
  assert.deepEqual(
    pick(notes, 10_000, []).selected.map((n) => n.id),
    ["n1"],
  );
});

test("newest first, cut at the size cap, a note that does not fit is skipped and counted", () => {
  const notes = [
    note("n1", "a".repeat(40)),
    note("n2", "b".repeat(100)),
    note("n3", "c".repeat(30)),
  ];
  const result = pick(notes, 80);
  assert.deepEqual(
    result.selected.map((n) => n.id),
    ["n1", "n3"],
  );
  assert.equal(result.dropped, 1);
  assert.deepEqual(pick(notes, 0).selected, []);
  assert.equal(notesBudget(10_000), 1500);
});

test("the prompt notes follow expiry, obsolescence and the cap, and say when some were left out", async () => {
  const f = await fixture();
  const work = await f.service.create({
    prompt: "Do it",
    agentId: "developer",
    workspaceId: "empty",
    environmentId: "docker",
    idempotencyKey: "memory-1",
  });
  const stored = f.repository.works.getWork(work.id)!;
  const notes = [
    { ...note("n1", "Use pnpm", { repository: "acme/backend" }), repository: "acme/backend" },
    note("n2", "x".repeat(200)),
  ];
  const withHint = {
    ...stored,
    route: { ...stored.route, repositoryHints: ["https://github.com/acme/backend"] },
  };
  const found = knowledgeFor(withHint, "Do it", notes, [], { now: NOW, maxChars: 100 });
  assert.deepEqual(
    found.notes.map((n) => n.id),
    ["n1"],
  );
  assert.equal(found.droppedNotes, 1);
});

test("the API marks a note obsolete or sets its expiry and validates the input", async () => {
  const store = new KnowledgeStore(await mkdtemp(join(tmpdir(), "overlord-memory-")));
  const server = createOverlordServer({ apiToken: "t" }, [knowledgeHttp(store)]);
  await new Promise<void>((resolve) => server.server.listen(0, "127.0.0.1", resolve));
  const address = server.server.address();
  assert.ok(address && typeof address !== "string");
  const call = (method: string, path: string, body?: unknown) =>
    fetch("http://127.0.0.1:" + address.port + path, {
      method,
      headers: { Authorization: "Bearer t", "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
  try {
    const created = (await (await call("POST", "/knowledge", { text: "Use pnpm" })).json()) as {
      id: string;
    };
    const path = "/knowledge/" + created.id;
    const obsolete = (await (await call("PATCH", path, { obsolete: true })).json()) as {
      obsolete: boolean;
    };
    assert.equal(obsolete.obsolete, true);
    const expiring = (await (
      await call("PATCH", path, { expiresAt: "2030-01-01T00:00:00.000Z" })
    ).json()) as { expiresAt: string };
    assert.equal(expiring.expiresAt, "2030-01-01T00:00:00.000Z");
    const cleared = (await (await call("PATCH", path, { expiresAt: null })).json()) as {
      expiresAt?: string;
    };
    assert.equal(cleared.expiresAt, undefined);
    assert.equal((await call("PATCH", path, { obsolete: "yes" })).status, 422);
    assert.equal((await call("PATCH", path, { expiresAt: "not a date" })).status, 422);
    assert.equal((await call("PATCH", "/knowledge/nope", { obsolete: true })).status, 404);
  } finally {
    await new Promise((resolve) => server.server.close(resolve));
  }
});
