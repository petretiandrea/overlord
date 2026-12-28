import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExecutionBackend, WorkspaceManager } from "@overlord/core/application";
import { BackendCatalog } from "../src/backend-catalog.js";
import { SshBackends, type SshBackendHost } from "../src/ssh-backends.js";

const remote = {
  id: "builder",
  destination: "ci@builder.internal",
  port: 22,
  identityFileEnv: "KEY",
  knownHostsFileEnv: "KNOWN_HOSTS",
  workspaceRoot: "/srv/overlord",
  dockerSocket: "unix:///var/run/docker.sock",
};

async function registry() {
  const dataDir = await mkdtemp(join(tmpdir(), "overlord-ssh-"));
  const use = { executions: 0, environments: 0, workspaces: 0 };
  const times = <T>(count: number, value: T) => Array.from({ length: count }, () => value);
  const backends = new Map<string, ExecutionBackend>();
  const workspaces = new Map<string, WorkspaceManager>();
  const catalog = new BackendCatalog();
  const stores = {
    works: {
      getWork: () => ({
        route: { environment: { backend: "builder" }, workspace: { provider: "builder" } },
      }),
    },
    executions: { listExecutionsByStatus: () => times(use.executions, { workId: "w" }) },
    environments: {
      listEnvironments: () =>
        times(use.environments, { instance: { backend: "builder", state: "ready" } }),
      listWorkspaceInstances: () => times(use.workspaces, { workId: "w" }),
    },
  } as unknown as SshBackendHost["stores"];
  const ssh = new SshBackends({
    dataDir,
    owner: "owner",
    allowNetworkEgress: () => false,
    env: (name) => (name.startsWith("UNSET") ? undefined : "/keys/" + name),
    backends,
    workspaces,
    catalog,
    stores,
  });
  return { dataDir, use, ssh, backends, workspaces, catalog };
}

test("a remote machine is added and removed while the controller runs", async () => {
  const r = await registry();
  try {
    assert.deepEqual(r.ssh.apply([remote]), ["builder"]);
    assert.ok(r.backends.has("builder") && r.workspaces.has("builder"));
    assert.equal(r.catalog.workspaceProviderOf("builder"), "builder");
    assert.deepEqual(r.ssh.apply([remote]), [], "unchanged: left as it is");
    r.ssh.apply([]);
    assert.equal(r.backends.size + r.workspaces.size + r.catalog.list().length, 0);
  } finally {
    await rm(r.dataDir, { recursive: true, force: true });
  }
});

test("a machine in use stays, and a change that cannot be applied changes nothing", async () => {
  const r = await registry();
  try {
    r.ssh.apply([remote]);
    for (const kind of ["executions", "environments", "workspaces"] as const) {
      r.use[kind] = 1;
      assert.throws(() => r.ssh.apply([]), /in use/, kind);
      r.use[kind] = 0;
    }
    assert.throws(() => r.ssh.apply([{ ...remote, port: 2222 }]), /endpoint changed/);
    assert.throws(
      () => r.ssh.apply([remote, { ...remote, id: "other", identityFileEnv: "UNSET_KEY" }]),
      /Missing SSH key/,
    );
    assert.deepEqual([...r.backends.keys()], ["builder"]);
    // A removed alias keeps its endpoint: it must never point to another machine.
    r.ssh.apply([]);
    assert.throws(() => r.ssh.apply([{ ...remote, port: 2222 }]), /endpoint changed/);
    r.workspaces.set("directory", {} as WorkspaceManager);
    assert.throws(() => r.ssh.apply([{ ...remote, id: "directory" }]), /already in use/);
  } finally {
    await rm(r.dataDir, { recursive: true, force: true });
  }
});
