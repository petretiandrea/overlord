import assert from "node:assert/strict";
import { test } from "node:test";
import { decideEnvironmentRequest } from "@overlord/core";

const request = {
  kind: "project-execution" as const,
  title: "Run project checks",
  description: "Execute test suite in project environment",
};

test("environment request needs repository and supported handoff", () => {
  assert.deepEqual(
    decideEnvironmentRequest(request, { repositoryAvailable: false, handoffAvailable: true }),
    { approved: false, reason: "repository-unavailable" },
  );
  assert.deepEqual(
    decideEnvironmentRequest(request, { repositoryAvailable: true, handoffAvailable: false }),
    { approved: false, reason: "handoff-unavailable" },
  );
  assert.deepEqual(
    decideEnvironmentRequest(request, { repositoryAvailable: true, handoffAvailable: true }),
    { approved: true, request },
  );
});
