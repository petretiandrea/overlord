import assert from "node:assert/strict";
import test from "node:test";
import type { Integration } from "@overlord/core/domain";
import { registerIntegration } from "../src/providers/register-integration.js";
import { fixture } from "./fixtures/engine.js";

const declared: Integration = {
  id: "tracker:acme",
  provider: "tracker",
  eventTypes: ["work.requested", "input.received"],
  createWorkOn: ["work.requested"],
  answerInPlace: true,
};

test("a declared integration is saved once and later completed, keeping the owner's choice", async () => {
  const f = await fixture();
  const saved = async () => {
    const { revision, integrations } = await f.configuration.load();
    return { revision, entry: integrations.find((entry) => entry.id === declared.id) };
  };
  try {
    await registerIntegration(f.configuration, declared);
    const first = await saved();
    assert.deepEqual(first.entry, declared);
    await registerIntegration(f.configuration, declared);
    assert.equal((await saved()).revision, first.revision);

    await f.configuration.updateRouting((settings) => {
      settings.integrations.find((entry) => entry.id === declared.id)!.answerInPlace = false;
    }, first.revision);
    await registerIntegration(f.configuration, {
      ...declared,
      eventTypes: [...declared.eventTypes, "work.cancel.requested"],
    });
    const { entry } = await saved();
    assert.equal(entry!.answerInPlace, false);
    assert.deepEqual(entry!.eventTypes, [...declared.eventTypes, "work.cancel.requested"]);
  } finally {
    await f.close();
  }
});
