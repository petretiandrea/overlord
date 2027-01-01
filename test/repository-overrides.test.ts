import { testGate } from "./fixtures/step-gate.js";
import { partial } from "./fixtures/partial.js";
import { openStores } from "./fixtures/sqlite.js";
import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import { createServer } from "node:http";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  EnvironmentService,
  ExecutionScheduler,
  IngestEvent,
  WorkRepositories,
} from "@overlord/core/application";
import {
  defaultExecutionConfig,
  snapshotProfile,
  validateProfile,
  type ApprovalEvent,
  type AutonomySettings,
  type Work,
  effectiveProfile,
} from "@overlord/core/domain";
import { checkoutRefused } from "../src/repository-policy.js";
import type { CheckoutOperations } from "@overlord/core/application";
import { repositoryTools } from "../src/repository-tools.js";
import { WorkTools } from "../src/work/tools.js";
import { UnifiedWorkService } from "../src/work/service.js";
import type { ConfigurationStore } from "../src/config/orchestration-config-store.js";
import { config, event } from "./fixtures/orchestration.js";
import { FakeBackend, FakeWorkspaces } from "./fixtures/environments.js";
import { FakeRuntime } from "./fixtures/executions.js";

const careful = (
  repositories: Record<string, { autonomy?: AutonomySettings; environment?: string }>,
  autonomy: AutonomySettings = {},
) =>
  validateProfile({
    id: "alpha",
    name: "Alpha",
    coordinator: "developer",
    defaultEnvironment: "go",
    autonomy,
    repositories,
  });

const policyFor = (
  profile: ReturnType<typeof careful>,
  decision?: ApprovalEvent,
  repositories: readonly string[] = [],
) =>
  testGate({
    autonomy: (_work, repository) => effectiveProfile(profile, repository).autonomy,
    repositories: () => repositories,
    approvals: {
      find: () => decision,
      record: (event) => ({ event, recorded: true }),
      list: () => [],
    },
  });

const work = { id: "w", route: { profileId: "alpha", environment: { id: "go" } } } as Work;

test("publish and pr follow each repository's own mode", () => {
  const policy = policyFor(
    careful({
      "acme/secret": { autonomy: { publish: "off" } },
      "acme/reviewed": { autonomy: { publish: "approve", pr: "off" } },
    }),
  );
  assert.match(policy.blocked("publish", work, "Acme/Secret") ?? "", /publish step is turned off/);
  assert.equal(policy.blocked("publish", work, "acme/open"), null);
  assert.equal(policy.blocked("pr", work, "acme/open"), null);
  assert.match(
    policy.blocked("publish", work, "acme/reviewed") ?? "",
    /needs the owner's approval/,
  );
  assert.match(policy.blocked("pr", work, "acme/reviewed") ?? "", /pr step is turned off/);
});

test("the owner is asked to approve publishing when any repository of the Work needs it", () => {
  const profile = careful({
    "acme/secret": { autonomy: { publish: "off" } },
    "acme/reviewed": { autonomy: { publish: "approve" } },
  });
  const mode = (entry: typeof profile, repositories: string[]) =>
    policyFor(entry, undefined, repositories).publishMode(work);
  assert.equal(mode(profile, []), "auto");
  assert.equal(mode(profile, ["acme/secret", "acme/reviewed"]), "approve");
  assert.equal(mode(profile, ["acme/secret", "acme/open"]), "auto");
  assert.equal(mode(profile, ["acme/secret"]), "off");
  // A repository may loosen the Profile: then nothing is left to ask.
  const strict = careful(
    { "acme/open": { autonomy: { publish: "auto" } } },
    { publish: "approve" },
  );
  assert.equal(mode(strict, []), "approve");
  assert.equal(mode(strict, ["acme/open"]), "auto");
});

test("an approval never lifts a repository that is off", () => {
  const granted = { type: "approval.granted" } as ApprovalEvent;
  const policy = policyFor(careful({ "acme/secret": { autonomy: { publish: "off" } } }), granted);
  assert.match(policy.blocked("publish", work, "acme/secret") ?? "", /turned off/);
});

test("overrides of Work-wide steps are rejected instead of being stored and ignored", () => {
  assert.throws(
    () => careful({ "acme/secret": { autonomy: { plan: "off" } } }),
    /Only publish and pr can be set per repository, not plan/,
  );
});

test("the reference repositories choose the environment; overrides that disagree do not route", () => {
  const profile = careful({
    "acme/secret": { environment: "python" },
    "acme/other": { environment: "go" },
  });
  const route = (hints: string[]) =>
    snapshotProfile(profile, config(), "test", {
      rule: {
        ...config().intakeRules[0],
        repositoryHints: hints,
      },
    });
  const environment = (hints: string[]) => {
    const decision = route(hints);
    return decision.outcome === "routed" ? decision.route.environment.id : decision.reason;
  };
  assert.equal(environment([]), "go");
  assert.equal(environment(["acme/open"]), "go");
  assert.equal(environment(["https://github.com/Acme/Secret.git", "acme/open"]), "python");
  assert.equal(environment(["git@github.com:acme/secret.git"]), "python");
  assert.equal(
    environment(["acme/secret", "acme/other"]),
    "Repositories require different environments: go, python",
  );
});

test("publish: off on a repository blocks its credentials, push and PR but not another repository's", async () => {
  const directory = await mkdtemp(join(tmpdir(), "overlord-overrides-"));
  const repository = openStores(join(directory, "execution.db"));
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  const resources = new EnvironmentService({
    stores: repository,
    backends: new Map([["compute-x", new FakeBackend()]]),
    workspaces: new FakeWorkspaces(),
    newId: randomUUID,
    hash,
  });
  const settings = config();
  settings.profiles[0] = careful({
    "acme/secret": { autonomy: { publish: "off" } },
    "acme/isolated": { environment: "python" },
  });
  const profiles = {
    getProfile: (id: string) => settings.profiles.find((profile) => profile.id === id),
  };
  const gate = testGate({
    autonomy: (entry, repository) => {
      const profile = profiles.getProfile(entry.route.profileId);
      return profile && effectiveProfile(profile, repository).autonomy;
    },
  });
  const publishBlocked = (entry: Work, repository?: string) =>
    gate.blocked("publish", entry, repository);
  const pushed: string[] = [];
  const service = new WorkRepositories(
    repository,
    resources,
    {
      async list() {
        return ["acme/secret", "acme/open", "acme/isolated"].map((fullName) => ({
          fullName,
          cloneUrl: "https://github.com/" + fullName + ".git",
          defaultBranch: "main",
        }));
      },
    },
    partial<CheckoutOperations>({
      async checkout() {
        return { initialHead: "a".repeat(40) };
      },
      async published(_id, checkout) {
        pushed.push(checkout.fullName);
        return { head: "b".repeat(40) };
      },
    }),
    hash,
    (entry, repository) => checkoutRefused(profiles, entry, repository),
  );
  const app = express();
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = "http://127.0.0.1:" + (server.address() as { port: number }).port;
  const issued: string[] = [];
  const tools = repositoryTools({
    stores: repository,
    repositories: service,
    url: () => url,
    actions: new WorkTools({
      stores: repository,
      resources,
      scheduler: () => scheduler,
      source: async () => null,
      publishBlocked,
      publication: (e, c, g) => service.confirmPublished(e, c, g),
      prBlocked: (entry, repository) => gate.blocked("pr", entry, repository),
    }),
    github: {
      available: () => true,
      async issue(selected) {
        issued.push(selected);
        return { token: "fixture-app-token", expiresAt: Date.now() + 60000 };
      },
    },
    publishBlocked,
  });
  app.use(tools.executionRouter);
  new IngestEvent(repository, settings, randomUUID).execute(event());
  const runtime = new FakeRuntime();
  runtime.run = async (request) => {
    const grant = tools.issue(request.executionId);
    const post = (target: string, body: unknown) =>
      fetch(target, {
        method: "POST",
        headers: { Authorization: "Bearer " + grant.token, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    const invoke = async (name: string, args: unknown) => {
      const response = await post(url + "/execution-tools", {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      });
      return (await response.json()).result;
    };
    const attach = async (name: string) =>
      JSON.parse((await invoke("checkout_repository", { repository: name })).content[0].text);
    const secret = await attach("acme/secret");
    const open = await attach("acme/open");
    assert.match((await attach("acme/isolated")).error, /requires the python environment/);

    const credential = (name: string) => post(grant.githubCredentialsUrl!, { repository: name });
    const denied = await credential("Acme/Secret");
    assert.equal(denied.status, 403);
    assert.match((await denied.json()).error, /acme\/secret: The publish step is turned off/);
    assert.equal((await credential("acme/open")).status, 200);
    assert.deepEqual(issued, ["https://github.com/acme/open.git"]);

    const pullRequest = (checkoutId: string) =>
      invoke("create_pull_request", { checkoutId, title: "Change", body: "Result" });
    const refused = await pullRequest(secret.id);
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /publish step is turned off/);
    assert.notEqual((await pullRequest(open.id)).isError, true);
    assert.deepEqual(pushed, ["acme/open"]);
    grant.release();
    return { output: "done", handle: null };
  };
  const scheduler = new ExecutionScheduler({
    stores: repository,
    resources,
    runtimes: new Map([["runtime-x", runtime]]),
    publishers: new Map([
      [
        "github",
        {
          deliveryGuarantee: "idempotent" as const,
          supports: () => true,
          async publish() {
            return { externalId: randomUUID(), url: "https://github.com/acme/open/pull/1" };
          },
        },
      ],
    ]),
    instructions: {
      async load() {
        return "trusted";
      },
    },
    newId: randomUUID,
    config: { ...structuredClone(defaultExecutionConfig), allowedActions: ["pull_request.ensure"] },
  });
  try {
    await scheduler.tick();
    await scheduler.drain();
    const [execution] = repository.executions.listExecutions();
    assert.equal(execution.status, "succeeded", execution.error ?? undefined);
    assert.equal(repository.outbox.listOutbox().length, 1);
  } finally {
    await tools.close();
    server.close();
    repository.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a manual start refuses an environment that a reference repository does not accept", async () => {
  const directory = await mkdtemp(join(tmpdir(), "overlord-overrides-"));
  const repository = openStores(join(directory, "execution.db"));
  const settings = config();
  settings.integrations = [
    {
      id: "manual",
      provider: "manual",
      eventTypes: ["work.requested"],
      createWorkOn: ["work.requested"],
    },
  ];
  settings.workspaces = settings.workspaces.map((entry) => ({ ...entry, provider: "compute-x" }));
  settings.profiles[0] = careful({ "acme/secret": { environment: "python" } });
  const service = new UnifiedWorkService(repository, {
    load: async () => settings,
  } as unknown as ConfigurationStore);
  const request = {
    prompt: "x",
    agentId: "developer",
    profileId: "alpha",
    repositoryHints: ["https://github.com/acme/secret.git"],
  };
  try {
    await assert.rejects(
      service.create({ ...request, environmentId: "go" }),
      /acme\/secret requires the python environment/,
    );
    const created = await service.create({ ...request, environmentId: "python" });
    assert.equal(created.route.environment.id, "python");
  } finally {
    repository.close();
    await rm(directory, { recursive: true, force: true });
  }
});
