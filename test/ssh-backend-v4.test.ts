import { memoryStores } from "./fixtures/memory.js";
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SshTransport, SshWorkspaces, quoteRemote } from "@overlord/ssh";
import { DockerExecutionBackend } from "@overlord/docker";
import { checked, run } from "@overlord/core";
import { IngestEvent } from "@overlord/core/application";
import { config, event, MemoryIngestionRepository } from "./fixtures/orchestration.js";

test("SSH transport pins host/key, disables forwarding and quotes arbitrary argv", async () => {
  let args: string[] = [];
  const transport = new SshTransport(
    {
      destination: "overlord@host",
      port: 2222,
      identityFile: "C:\\keys\\test key",
      knownHostsFile: "C:\\keys\\known hosts",
    },
    async (_command, argv) => {
      args = argv;
      return { exitCode: 0, output: "ok" };
    },
  );
  await transport.execute(["printf", "$(touch /tmp/injected)'\n"], AbortSignal.timeout(1000));
  assert.ok(args.includes("StrictHostKeyChecking=yes"));
  assert.ok(args.includes("ForwardAgent=no"));
  assert.ok(args.includes('UserKnownHostsFile="C:/keys/known hosts"'));
  assert.ok(args.includes("IdentitiesOnly=yes"));
  assert.equal(args.at(-1), "'printf' '$(touch /tmp/injected)'\\''\n'");
  assert.throws(() => quoteRemote("bad\0arg"), /NUL/);
  assert.throws(() => transport.docker("tcp://untrusted:2375"), /Unix socket/);
  assert.throws(
    () =>
      new SshTransport({
        destination: "-oProxyCommand=evil",
        port: 22,
        identityFile: "key",
        knownHostsFile: "hosts",
      }),
    /Explicit SSH/,
  );
  const manager = new SshWorkspaces(transport, "/srv/overlord", "installation");
  const repository = new MemoryIngestionRepository();
  new IngestEvent(memoryStores(repository), config(), randomUUID).execute(event());
  const work = repository.works[0];
  await assert.rejects(
    manager.materialize(work, work.route.workspace, AbortSignal.timeout(1000)),
    /Invalid remote workspace response/,
  );
  assert.throws(() => new SshWorkspaces(transport, "/srv/../escape", "installation"), /canonical/);
});

test(
  "real SSH/Docker contract and remote dirty workspace archive/restore",
  { skip: process.env.OVERLORD_V4_SSH_TEST !== "1", timeout: 300000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "overlord-ssh-fixture-"));
    const key = randomUUID();
    const image = `overlord-ssh-fixture:${key}`;
    const server = `overlord-ssh-${key}`;
    const volume = `overlord-ssh-${key}`;
    let backend: DockerExecutionBackend | undefined;
    let instance: Awaited<ReturnType<DockerExecutionBackend["provision"]>> | undefined;
    const signal = AbortSignal.timeout(240000);
    const docker = (args: string[], input?: string) => checked("docker", args, { signal, input });
    try {
      await writeFile(
        join(directory, "Dockerfile"),
        "FROM node:22\nRUN apt-get update && apt-get install -y --no-install-recommends openssh-server util-linux git && rm -rf /var/lib/apt/lists/*\nCOPY --from=docker:29-cli /usr/local/bin/docker /usr/local/bin/docker\n",
      );
      await docker(["build", "--tag", image, directory]);
      await docker(["volume", "create", volume]);
      const mount = (
        await docker(["volume", "inspect", "--format", "{{.Mountpoint}}", volume])
      ).output.trim();
      assert.match(mount, /^\/var\/lib\/docker\/volumes\/[a-z0-9-]+\/_data$/);
      await docker([
        "run",
        "-d",
        "--name",
        server,
        "--network",
        "none",
        "--mount",
        `type=volume,src=${volume},dst=${mount}`,
        "--mount",
        "type=bind,src=/var/run/docker.sock,dst=/var/run/docker.sock",
        image,
        "sleep",
        "300",
      ]);
      // Disposable keys, pinned host key and key-only loopback SSH; no host credentials.
      const bootstrap = `
      const fs=require('node:fs'); const {execFileSync:exec}=require('node:child_process');
      fs.mkdirSync('/run/sshd',{recursive:true}); fs.mkdirSync('/fixture',{mode:448});
      exec('ssh-keygen',['-q','-t','ed25519','-N','','-f','/fixture/client']);
      fs.writeFileSync('/fixture/authorized_keys',fs.readFileSync('/fixture/client.pub'),{mode:384});
      const publicKey=fs.readFileSync('/etc/ssh/ssh_host_ed25519_key.pub','utf8').trim().split(' ').slice(0,2).join(' ');
      fs.writeFileSync('/fixture/known_hosts','127.0.0.1 '+publicKey+'\\n');
      fs.writeFileSync('/fixture/sshd_config','Port 22\\nListenAddress 127.0.0.1\\nHostKey /etc/ssh/ssh_host_ed25519_key\\nAuthorizedKeysFile /fixture/authorized_keys\\nPasswordAuthentication no\\nKbdInteractiveAuthentication no\\nPermitRootLogin prohibit-password\\nUsePAM no\\nStrictModes yes\\n');
      exec('/usr/sbin/sshd',['-f','/fixture/sshd_config']);
      const source=${JSON.stringify(`${mount}/source`)}; fs.mkdirSync(source);
      exec('git',['-C',source,'init','-b','main']); fs.writeFileSync(source+'/README.md','original');
      exec('git',['-C',source,'add','.']); exec('git',['-C',source,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-m','Initial']);
    `;
      await docker(["exec", server, "node", "-e", bootstrap]);
      const transport = new SshTransport(
        {
          destination: "root@127.0.0.1",
          port: 22,
          identityFile: "/fixture/client",
          knownHostsFile: "/fixture/known_hosts",
        },
        (command, args, options) =>
          run("docker", ["exec", "-i", server, command, ...args], options),
      );
      const settings = config();
      settings.workspaces[0].provider = "ssh-test";
      const repository = new MemoryIngestionRepository();
      new IngestEvent(memoryStores(repository), settings, randomUUID).execute(event());
      const work = repository.works[0];
      const workspaces = new SshWorkspaces(transport, mount, "installation");
      const workspace = await workspaces.materialize(work, work.route.workspace, signal);
      assert.equal(workspace.state, "ready");
      assert.deepEqual(await workspaces.materialize(work, work.route.workspace, signal), workspace);
      await docker([
        "exec",
        server,
        "node",
        "-e",
        "const fs=require('node:fs');const p=require('node:path');const repo=process.argv[1];let dir=p.dirname(repo);for(let n=0;n<3;n++){fs.chmodSync(dir,493);dir=p.dirname(dir);}require('node:child_process').execFileSync('chown',['-R','1000:1000',repo]);fs.chmodSync(repo,493)",
        workspace.location,
      ]);
      backend = new DockerExecutionBackend(key, workspaces.root, transport.docker(), {
        backendKey: "ssh-test",
        mountResolver: (value, operationSignal) => workspaces.mountPath(value, operationSignal),
      });
      const request = {
        instanceId: randomUUID(),
        definition: {
          id: "node",
          version: 1,
          backend: "ssh-test",
          capabilities: ["exec"],
          configuration: {},
          blueprint: {
            base: "node:22",
            initialize: [],
            setup: [],
            verify: [],
            timeoutMs: 600000,
            env: {},
            cache: false,
          },
        },
        scope: {
          kind: "persistent" as const,
          key: "scope",
          principalId: "principal",
          tenantId: "tenant",
        },
        fingerprint: "fixture-v1",
        expiresAt: new Date(Date.now() + 180000).toISOString(),
        workspace,
      };
      instance = await backend.provision(request, signal);
      assert.equal(instance.backend, "ssh-test");
      assert.equal(
        (await backend.provision(request, signal)).providerResourceId,
        instance.providerResourceId,
      );
      assert.equal((await backend.inspect(instance, signal)).state, "ready");
      const result = await backend.exec(
        instance,
        {
          executable: "node",
          args: [
            "-e",
            "require('node:fs').writeFileSync('README.md','dirty');require('node:fs').writeFileSync('untracked.txt','preserved');console.log('ok')",
          ],
          cwd: "/workspace",
          environment: {},
        },
        signal,
      );
      assert.equal(result.exitCode, 0);
      assert.equal(result.output, "ok\n");
      assert.ok((await backend.listManaged(signal)).some((value) => value.id === instance!.id));
      await assert.rejects(
        backend.provision({ ...request, fingerprint: "wrong" }, signal),
        /mismatch|ownership|incompatible/i,
      );
      await backend.destroy(instance, signal);
      await backend.destroy(instance, signal);
      assert.equal((await backend.inspect(instance, signal)).state, "terminated");
      const archived = await workspaces.archive(work, workspace, signal);
      assert.equal(archived.state, "archived");
      await workspaces.finalize(work, signal);
      // Recover archive move after controller failed before updating metadata.
      const restored = await workspaces.restore(work, workspace, signal);
      assert.equal(restored.artifactRef, null);
      const contents = await transport.execute(
        [
          "node",
          "-e",
          "const fs=require('node:fs');console.log(fs.readFileSync(process.argv[1]+'/README.md','utf8')+':'+fs.readFileSync(process.argv[1]+'/untracked.txt','utf8'))",
          restored.location,
        ],
        signal,
      );
      assert.equal(contents.output.trim(), "dirty:preserved");
      instance = await backend.provision({ ...request, instanceId: randomUUID() }, signal);
      const stopped = new AbortController();
      await assert.rejects(
        backend.exec(
          instance,
          {
            executable: "sh",
            args: ["-c", "echo ready; sleep 60"],
            cwd: "/workspace",
            environment: {},
            onLine: () => stopped.abort(),
          },
          stopped.signal,
        ),
      );
      assert.equal((await backend.inspect(instance, signal)).state, "terminated");
      instance = await backend.provision(
        {
          ...request,
          instanceId: randomUUID(),
          expiresAt: new Date(Date.now() + 6000).toISOString(),
        },
        signal,
      );
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline && (await backend.inspect(instance, signal)).state === "ready")
        await new Promise((resolve) => setTimeout(resolve, 200));
      assert.notEqual((await backend.inspect(instance, signal)).state, "ready");
      assert.equal(
        (
          await transport.execute(
            [
              "docker",
              "--host",
              "unix:///var/run/docker.sock",
              "inspect",
              "--format",
              "{{.State.Running}}",
              instance.providerResourceId,
            ],
            signal,
          )
        ).output.trim(),
        "false",
      );
      await backend.destroy(instance, signal);
      instance = undefined;
      await assert.rejects(
        workspaces.restore(work, { ...workspace, location: "/etc" }, signal),
        /Remote workspace operation failed/,
      );
      const canceled = new AbortController();
      canceled.abort();
      await assert.rejects(transport.execute(["true"], canceled.signal));
      await docker([
        "exec",
        server,
        "node",
        "-e",
        "require('node:fs').writeFileSync('/fixture/known_hosts','127.0.0.1 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGZha2Vob3N0a2V5ZmFrZWhvc3RrZXlmYWtlaG9zdGtleTE=\\n')",
      ]);
      assert.notEqual((await transport.execute(["true"], signal)).exitCode, 0);
    } finally {
      if (instance && backend)
        await backend.destroy(instance, AbortSignal.timeout(15000)).catch(() => {});
      const owned = await run(
        "docker",
        ["ps", "-aq", "--filter", `label=io.overlord.v2.owner=${key}`],
        { signal: AbortSignal.timeout(15000) },
      );
      const ids = owned.output
        .trim()
        .split(/\s+/)
        .filter((id) => /^[a-f0-9]{12,64}$/.test(id));
      if (ids.length)
        await run("docker", ["rm", "-f", ...ids], { signal: AbortSignal.timeout(15000) });
      await run("docker", ["rm", "-f", server], { signal: AbortSignal.timeout(15000) });
      await run("docker", ["volume", "rm", volume], { signal: AbortSignal.timeout(15000) });
      await run("docker", ["image", "rm", image], { signal: AbortSignal.timeout(15000) });
      await rm(directory, { recursive: true, force: true });
    }
  },
);
