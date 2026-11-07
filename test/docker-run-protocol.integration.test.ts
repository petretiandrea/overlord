import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { checked, run, RunDetachedError } from "@overlord/core";
import { DockerRunProtocol } from "@overlord/docker";

test(
  "detached Docker run reattaches and replays output",
  {
    skip: process.env.RUN_DOCKER_INTEGRATION !== "1",
  },
  async () => {
    const name = `overlord-run-test-${randomUUID()}`;
    const container = (
      await checked("docker", [
        "run",
        "-d",
        `--name=${name}`,
        "--entrypoint=sh",
        "node:24-bookworm-slim",
        "-c",
        "while true; do sleep 3600; done",
      ])
    ).output.trim();
    const protocol = new DockerRunProtocol();
    try {
      const runId = randomUUID();
      await protocol.start(
        container,
        "/tmp",
        ["sh", "-c", "printf 'first\\n'; sleep 1; printf 'second\\n'"],
        "",
        runId,
      );
      const lines: string[] = [];
      const first = await protocol.attach(container, runId, { onLine: (line) => lines.push(line) });
      assert.equal(first.exitCode, 0);
      assert.deepEqual(lines, ["first", "second"]);
      assert.ok(first.nextByte > 0);
      const replay = await protocol.attach(container, runId);
      assert.equal(replay.output, first.output);
      assert.equal(replay.nextByte, first.nextByte);
      const resumedLines: string[] = [];
      const resumed = await protocol.attach(container, runId, {
        fromByte: Buffer.byteLength("first\n"),
        onLine: (line) => resumedLines.push(line),
      });
      assert.deepEqual(resumedLines, ["second"]);
      assert.equal(resumed.nextByte, first.nextByte);
      await assert.rejects(
        protocol.start(container, "/tmp", ["sh", "-c", "printf 'different\\n'"], "", runId),
        /belongs to another command/,
      );
      const empty = await protocol.attach(container, runId, { fromByte: first.nextByte });
      assert.equal(empty.output, "");

      const interactiveId = randomUUID();
      await protocol.start(container, "/tmp", ["cat"], "first\n", interactiveId, [], true);
      await protocol.deliverStdin(container, interactiveId, "second\n");
      await protocol.closeStdin(container, interactiveId);
      const interactive = await protocol.attach(container, interactiveId);
      assert.equal(interactive.exitCode, 0);
      assert.equal(interactive.output, "first\nsecond\n");

      const detachedId = randomUUID();
      await protocol.start(
        container,
        "/tmp",
        ["sh", "-c", "sleep 2; echo resumed"],
        "",
        detachedId,
      );
      const controller = new AbortController();
      setTimeout(() => controller.abort(new RunDetachedError()), 100);
      await assert.rejects(
        protocol.attach(container, detachedId, { signal: controller.signal }),
        RunDetachedError,
      );
      assert.equal(await protocol.exists(container, detachedId), true);
      assert.equal((await protocol.attach(container, detachedId)).output, "resumed\n");

      const stoppedId = randomUUID();
      await protocol.start(
        container,
        "/tmp",
        ["sh", "-c", "sleep 30 & child=$!; printf '%s' \"$child\" > /tmp/overlord-child.pid; wait"],
        "",
        stoppedId,
      );
      for (let attempt = 0; attempt < 30; attempt++) {
        const found = await run("docker", [
          "exec",
          container,
          "test",
          "-f",
          "/tmp/overlord-child.pid",
        ]);
        if (found.exitCode === 0) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      await protocol.stop(container, stoppedId);
      const stopped = await protocol.attach(container, stoppedId);
      assert.notEqual(stopped.exitCode, 0);
      const childState = await run("docker", [
        "exec",
        container,
        "sh",
        "-c",
        'ps -o stat= -p "$(cat /tmp/overlord-child.pid)"',
      ]);
      assert.ok(childState.exitCode !== 0 || /^[Z\s]*$/.test(childState.output), childState.output);
    } finally {
      await run("docker", ["rm", "-f", container]);
    }
  },
);
