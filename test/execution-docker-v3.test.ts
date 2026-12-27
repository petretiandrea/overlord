import { memoryStores } from "./fixtures/memory.js";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, rm, chmod, realpath } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { checked, run } from "@overlord/core";
import { CodexRuntime } from "@overlord/codex";
import { DockerExecutionBackend } from "@overlord/docker";
import type { AgentRunRequest } from "@overlord/core/application";
import { IngestEvent } from "@overlord/core/application";
import { config, event, MemoryIngestionRepository } from "./fixtures/orchestration.js";

test(
  "Codex protocol runs inside Docker with stdin credentials/context, native resume and cancellation",
  { skip: process.env.OVERLORD_V3_DOCKER_TEST !== "1" },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "overlord-runtime-v3-"));
    const repo = join(root, "repo");
    await mkdir(repo);
    await chmod(repo, 0o777);
    const image = `overlord-v3-fixture:${randomUUID()}`;
    const backend = new DockerExecutionBackend(`runtime-${randomUUID()}`, root);
    let imageBuilt = false;
    const fixture = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('codex fixture'); process.exit(0); }
if (args[0] === 'login') { console.log('Logged in using ChatGPT'); process.exit(0); }
let input = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', chunk => input += chunk);
process.stdin.on('end', () => {
  if (!fs.existsSync(path.join(process.env.CODEX_HOME, 'auth.json'))) process.exit(1);
  const directory = path.join(process.env.CODEX_HOME, 'sessions'); fs.mkdirSync(directory, {recursive: true});
  fs.writeFileSync(path.join(directory, 'fixture-thread.jsonl'), 'session');
  console.log(JSON.stringify({type:'thread.started',thread_id:'fixture-thread'}));
  if (input.endsWith('WAIT')) { setTimeout(() => {}, 60000); return; }
  console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:args.includes('resume') ? 'resumed' : 'started'}}));
  console.log(JSON.stringify({type:'turn.completed'}));
});
`;
    try {
      await writeFile(join(root, "codex"), fixture);
      await writeFile(
        join(root, "Dockerfile"),
        "FROM node:22\nCOPY codex /usr/local/bin/codex\nRUN chmod +x /usr/local/bin/codex\n",
      );
      await checked("docker", ["build", "--tag", image, root], {
        signal: AbortSignal.timeout(120000),
      });
      imageBuilt = true;
      const intake = new MemoryIngestionRepository();
      new IngestEvent(memoryStores(intake), config(), randomUUID).execute(event());
      const work = intake.works[0];
      const workspace = {
        id: "workspace",
        workId: work.id,
        definitionId: "alpha",
        location: await realpath(repo),
        artifactRef: null,
      };
      const environment = await backend.provision(
        {
          instanceId: randomUUID(),
          definition: {
            id: "fixture",
            version: 1,
            backend: "docker",
            capabilities: ["exec"],
            configuration: {},
            blueprint: {
              base: image,
              initialize: [],
              setup: [],
              verify: [],
              timeoutMs: 600000,
              env: {},
              cache: false,
            },
          },
          scope: { kind: "work", key: work.id, tenantId: work.integrationId },
          fingerprint: "fixture",
          expiresAt: new Date(Date.now() + 120000).toISOString(),
          workspace,
        },
        AbortSignal.timeout(30000),
      );
      let waitStarted!: () => void;
      const entered = new Promise<void>((resolve) => {
        waitStarted = resolve;
      });
      const runtime = new CodexRuntime(
        (request, command, signal) =>
          backend.exec(
            request.environment,
            {
              ...command,
              onLine: (line) => {
                command.onLine?.(line);
                if (command.input?.endsWith("WAIT") && line.includes("thread.started"))
                  waitStarted();
              },
            },
            signal,
          ),
        async () => ({ authJson: '{"tokens":{"access_token":"fixture-token-not-real"}}' }),
      );
      const request: AgentRunRequest = {
        executionId: randomUUID(),
        work,
        session: intake.sessions[0],
        environment,
        workspace,
        context: "first context",
        instructions: "Trusted instructions",
      };
      const first = await runtime.start(request, AbortSignal.timeout(30000));
      assert.equal(first.output, "started");
      const resume = {
        ...request,
        executionId: randomUUID(),
        session: { ...request.session, handle: first.handle },
        context: "follow-up",
      };
      assert.equal(await runtime.validateHandle(resume, AbortSignal.timeout(30000)), true);
      assert.equal((await runtime.resume(resume, AbortSignal.timeout(30000))).output, "resumed");
      // Cancellation delegates through the backend signal; Docker removes remote exec too.
      const long = runtime.start(
        { ...request, executionId: "long", context: "WAIT" },
        AbortSignal.timeout(30000),
      );
      const rejected = assert.rejects(long);
      await Promise.race([
        entered,
        long.then(() => {
          throw new Error("Long turn ended before cancellation");
        }),
      ]);
      await runtime.cancel("long", AbortSignal.timeout(30000));
      await rejected;
      assert.equal(
        (await backend.inspect(environment, AbortSignal.timeout(30000))).state,
        "terminated",
      );
    } finally {
      for (const instance of await backend.listManaged(AbortSignal.timeout(30000)))
        await backend.destroy(instance, AbortSignal.timeout(30000));
      if (imageBuilt)
        await run("docker", ["image", "rm", "--force", image], {
          signal: AbortSignal.timeout(30000),
        });
      await rm(root, { recursive: true, force: true });
    }
  },
);
