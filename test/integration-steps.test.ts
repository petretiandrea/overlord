import assert from "node:assert/strict";
import test from "node:test";
import { claudeSteps, codexSteps, githubSteps, linearSteps } from "../ui/src/integrationSteps.js";

test("the Codex login moves from start, to the code, to connected", () => {
  assert.equal(codexSteps({ connected: false, loginRunning: false, codeShown: false }).current, 0);
  assert.equal(codexSteps({ connected: false, loginRunning: true, codeShown: false }).current, 0);
  assert.equal(codexSteps({ connected: false, loginRunning: true, codeShown: true }).current, 1);
  const connected = codexSteps({ connected: true, loginRunning: false, codeShown: false });
  assert.equal(connected.current, connected.labels.length, "every step is done");
});

test("Claude is one token away from connected", () => {
  assert.equal(claudeSteps({ configured: false }).current, 0);
  assert.equal(claudeSteps({ configured: true }).current, 3);
});

test("GitHub is connected only once access to a repository is verified", () => {
  assert.equal(githubSteps({ appCreated: false, accessVerified: false }).current, 0);
  assert.equal(githubSteps({ appCreated: true, accessVerified: false }).current, 1);
  assert.equal(githubSteps({ appCreated: true, accessVerified: true }).current, 3);
});

test("Linear asks for an address, then the app, its credentials and the install", () => {
  const at = (publicUrl: boolean, credentialsSaved: boolean, installed: boolean) =>
    linearSteps({ publicUrl, credentialsSaved, installed }).current;
  assert.equal(at(false, false, false), 0);
  assert.equal(at(true, false, false), 1);
  assert.equal(at(true, true, false), 3, "saved credentials leave the install");
  assert.equal(at(true, true, true), 5);
});
