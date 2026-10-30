import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ConversationCoordinator, Store } from "@overlord/core";

test("conversation sessions serialize turns and persist agent thread", async () => {
  const directory = mkdtempSync(join(tmpdir(), "overlord-conversation-"));
  const database = join(directory, "state.db");
  const store = new Store(database);
  let closed = false;
  let releaseFirst: () => void = () => {};
  const firstStarted = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let finishFirst: () => void = () => {};
  const firstCanFinish = new Promise<void>((resolve) => {
    finishFirst = resolve;
  });
  const seen: (string | undefined)[] = [];
  const platform = new ConversationCoordinator(store, {
    async runTurn(request) {
      seen.push(request.threadId);
      if (seen.length === 1) {
        releaseFirst();
        await firstCanFinish;
      }
      return { reply: "done", threadId: "thread-1" };
    },
  });
  try {
    const first = platform.runTurn("source:thread", { prompt: "first" }, "source:turn-1");
    await firstStarted;
    const second = platform.runTurn("source:thread", { prompt: "second" }, "source:turn-2");
    assert.deepEqual(seen, [undefined]);
    finishFirst();
    await Promise.all([first, second]);
    assert.deepEqual(seen, [undefined, "thread-1"]);
    assert.deepEqual(
      await platform.runTurn("source:thread", { prompt: "first" }, "source:turn-1"),
      {
        reply: "done",
        threadId: "thread-1",
      },
    );
    assert.deepEqual(seen, [undefined, "thread-1"]);
    store.close();
    closed = true;
    const reopened = new Store(database);
    try {
      assert.equal(reopened.getConversationThread("source:thread"), "thread-1");
      assert.equal(reopened.getConversationTurn("source:thread", "source:turn-1")?.reply, "done");
    } finally {
      reopened.close();
    }
  } finally {
    finishFirst();
    if (!closed) store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
