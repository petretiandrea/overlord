import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { run } from "@overlord/core";

test(
  "Compose runs v2 over verified TLS worker, preserves configuration and dirty workspace through restart/archive",
  { skip: process.env.OVERLORD_V4_COMPOSE_TEST !== "1", timeout: 900000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "overlord-compose-v4-"));
    const project = `overlord-check-${randomUUID()}`;
    const token = "compose-fixture-admin";
    const auth = join(directory, "auth.json");
    const seed = join(directory, "orchestration.json");
    const override = join(directory, "override.yaml");
    const envFile = join(directory, "compose.env");
    const settings = JSON.parse(await readFile(resolve("deploy/orchestration.json"), "utf8"));
    settings.execution.enabled = false;
    settings.environments[0].network = "isolated";
    settings.workspaces = [
      {
        id: "fixture-repo",
        version: 1,
        isolation: "per_work",
        provider: "directory",
      },
    ];
    settings.integrations.push({
      id: "linear-main",
      provider: "linear",
      eventTypes: ["work.requested", "input.received"],
      createWorkOn: ["work.requested"],
    });
    settings.environments[0].configuration.image = "node:24-bookworm-slim";
    await writeFile(auth, "{}");
    await writeFile(seed, JSON.stringify(settings));
    await writeFile(envFile, "");
    await writeFile(
      override,
      "services:\n  overlord:\n    ports: !reset []\n    env_file: !reset []\n",
    );
    const environment = {
      ...process.env,
      OVERLORD_API_TOKEN: token,
      CODEX_AUTH_FILE: auth,
      CLOUDFLARE_TUNNEL_TOKEN: "unused-fixture",
      OVERLORD_ORCHESTRATION_CONFIG: seed,
    };
    const prefix = [
      "compose",
      "--project-name",
      project,
      "--env-file",
      envFile,
      "-f",
      resolve("compose.yaml"),
      "-f",
      override,
    ];
    const compose = async (args: string[], timeout = 180000) => {
      const result = await run("docker", [...prefix, ...args], {
        signal: AbortSignal.timeout(timeout),
        env: environment,
      });
      assert.equal(result.exitCode, 0, result.output);
      return result.output;
    };
    const script = (code: string) =>
      compose(["exec", "-T", "overlord", "node", "--input-type=module", "-e", code]);
    const api = async (path: string, method = "GET", body?: unknown) =>
      JSON.parse(
        (
          await script(
            `const r=await fetch('http://127.0.0.1:3000'+${JSON.stringify(path)},{method:${JSON.stringify(method)},headers:{Authorization:'Bearer ${token}','Content-Type':'application/json'},body:${body === undefined ? "undefined" : JSON.stringify(JSON.stringify(body))}});console.log(JSON.stringify({status:r.status,body:await r.json()}));`,
          )
        ).trim(),
      );
    try {
      console.log("Compose fixture: building controller image");
      await compose(["build", "overlord"], 600000);
      console.log("Compose fixture: starting isolated TLS worker and controller");
      await compose(["up", "-d", "--wait", "--wait-timeout", "360", "overlord"], 420000);
      assert.equal((await api("/orchestration/status")).body.phase, 4);
      assert.equal((await api("/orchestration/configuration")).body.editable, true);
      assert.equal(
        (
          await api("/profiles/linear-overlord", "PUT", {
            name: "Linear",
            coordinator: "default",
            defaultEnvironment: "codex-default",
            allowedAgents: [],
            autonomy: {},
          })
        ).status,
        200,
      );
      assert.equal(
        (
          await api("/intake-rules/linear-overlord", "PUT", {
            enabled: true,
            integrationId: "linear-main",
            match: {},
            priority: 0,
            profileId: "linear-overlord",
          })
        ).status,
        200,
      );
      const workId = (
        await script(`
      import {readFile,mkdir,writeFile} from 'node:fs/promises'; import {join} from 'node:path'; import {createHash,randomUUID} from 'node:crypto'; import {execFileSync} from 'node:child_process';
      import {SqliteDatabase} from '@overlord/core/adapters/sqlite-database'; import {sqliteStores} from '@overlord/core/adapters/sqlite-stores'; import {IngestEvent} from '@overlord/core/application';
      const root='/overlord/data'; const config=(await(await fetch('http://127.0.0.1:3000/orchestration/configuration',{headers:{Authorization:'Bearer ${token}'}})).json()).configuration; const database=new SqliteDatabase(join(root,'execution.db')); const db=sqliteStores(database);
      const now=new Date().toISOString(); const result=new IngestEvent(db,config,randomUUID).execute({schemaVersion:1,id:randomUUID(),integrationId:'linear-main',provider:'linear',providerEventId:randomUUID(),eventType:'work.requested',resource:{provider:'linear',type:'issue',id:'fixture'},actor:{id:'fixture'},occurredAt:now,receivedAt:now,payloadRef:'fixture',context:{},input:'Compose lifecycle verification'});
      console.log(result.record.workId); database.close();
    `)
      ).trim();
      const allocated = await api(`/orchestration/works/${workId}/allocations`, "POST", {
        executionId: "compose-first",
      });
      assert.equal(allocated.status, 200, JSON.stringify(allocated));
      const resourceId = allocated.body.environment.providerResourceId;
      // Runs under container UID 1000: checkout must be writable despite root controller.
      await compose([
        "exec",
        "-T",
        "overlord",
        "docker",
        "exec",
        resourceId,
        "node",
        "-e",
        "require('node:fs').writeFileSync('/workspace/dirty.txt','preserved')",
      ]);
      assert.equal(
        (await api("/orchestration/allocations/compose-first/release", "POST")).status,
        200,
      );
      assert.equal(
        (
          await api("/intake-rules/linear-overlord", "PUT", {
            enabled: true,
            integrationId: "linear-main",
            match: {},
            priority: 17,
            profileId: "linear-overlord",
          })
        ).status,
        200,
      );
      console.log("Compose fixture: checking restart persistence and workspace retention");
      await compose(["restart", "overlord"]);
      await compose(["up", "-d", "--wait", "--wait-timeout", "180", "overlord"], 240000);
      assert.equal((await api("/intake-rules")).body.rules[0].version, 2);
      assert.equal((await api(`/orchestration/works/${workId}`)).body.work.route.profileVersion, 1);
      assert.equal(
        (
          await api(
            `/orchestration/environments/${allocated.body.environment.id}/terminate`,
            "POST",
          )
        ).status,
        200,
      );
      const setStatus = (status: string) =>
        script(
          `import {SqliteDatabase} from '@overlord/core/adapters/sqlite-database';import {sqliteStores} from '@overlord/core/adapters/sqlite-stores';const database=new SqliteDatabase('/overlord/data/execution.db');const db=sqliteStores(database);const work=db.works.getWork(${JSON.stringify(workId)});work.status=${JSON.stringify(status)};work.closedAt=work.status==='completed'?new Date().toISOString():null;db.works.saveWorkState(work);database.close();`,
        );
      await setStatus("completed");
      assert.equal(
        (await api(`/orchestration/works/${workId}/archive`, "POST")).body.state,
        "archived",
      );
      await setStatus("waiting");
      const restored = await api(`/orchestration/works/${workId}/allocations`, "POST", {
        executionId: "compose-second",
      });
      assert.equal(restored.status, 200, JSON.stringify(restored));
      assert.equal(restored.body.workspace.artifactRef, null);
      const output = await compose([
        "exec",
        "-T",
        "overlord",
        "docker",
        "exec",
        restored.body.environment.providerResourceId,
        "node",
        "-e",
        "console.log(require('node:fs').readFileSync('/workspace/dirty.txt','utf8'))",
      ]);
      assert.equal(output.trim(), "preserved");
    } catch (error) {
      console.log(await compose(["logs", "--tail", "50", "overlord"]));
      throw error;
    } finally {
      const cleanup = await run(
        "docker",
        [...prefix, "down", "--volumes", "--remove-orphans", "--rmi", "local"],
        { signal: AbortSignal.timeout(120000), env: environment },
      );
      await rm(directory, { recursive: true, force: true });
      assert.equal(cleanup.exitCode, 0, cleanup.output);
    }
  },
);
