import assert from "node:assert/strict";
import test from "node:test";
import {
  deviceCodeSteps,
  githubSteps,
  linearSteps,
  tokenSteps,
} from "../ui/src/integrationSteps.js";

test("a device-code login moves from start, to the code, to connected", () => {
  assert.equal(
    deviceCodeSteps({ connected: false, loginRunning: false, codeShown: false }).current,
    0,
  );
  assert.equal(
    deviceCodeSteps({ connected: false, loginRunning: true, codeShown: false }).current,
    0,
  );
  assert.equal(
    deviceCodeSteps({ connected: false, loginRunning: true, codeShown: true }).current,
    1,
  );
  const connected = deviceCodeSteps({ connected: true, loginRunning: false, codeShown: false });
  assert.equal(connected.current, connected.labels.length, "every step is done");
});

test("a token login is one token away from connected", () => {
  assert.equal(tokenSteps({ connected: false }).current, 0);
  assert.equal(tokenSteps({ connected: true }).current, 3);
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
