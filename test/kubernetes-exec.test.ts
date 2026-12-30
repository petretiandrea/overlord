import { environmentPayload } from "@overlord/core";
import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import {
  closeStdinFrame,
  execDir,
  killScript,
  parseExecFrame,
  startScript,
  statusExitCode,
  stdinFrame,
  streamScript,
  finishScript,
} from "@overlord/kubernetes";

const hasSetsid = spawnSync("sh", ["-c", "command -v setsid"]).status === 0;

test("v5 frames: channel byte, close-stdin and status parsing", () => {
  assert.deepEqual(parseExecFrame(Buffer.from([1, 104, 105])), {
    channel: "stdout",
    data: Buffer.from("hi"),
  });
  assert.equal(parseExecFrame(Buffer.from([2, 120])).channel, "stderr");
  assert.equal(parseExecFrame(Buffer.from([3])).channel, "status");
  assert.deepEqual([...closeStdinFrame()], [255, 0]);
  assert.deepEqual([...stdinFrame(Buffer.from("ab"))], [0, 97, 98]);
});

test("statusExitCode: Success is 0, ExitCode cause carries the code, anything else is unknown", () => {
  assert.equal(statusExitCode('{"status":"Success"}'), 0);
  assert.equal(
    statusExitCode(
      '{"status":"Failure","reason":"NonZeroExitCode","details":{"causes":[{"reason":"ExitCode","message":"7"}]}}',
    ),
    7,
  );
  assert.equal(statusExitCode('{"status":"Failure","message":"container not found"}'), undefined);
  assert.equal(statusExitCode("not json"), undefined);
});

test("the per-execution env travels in the stdin payload, never in argv", () => {
  const secret = "s3cr3t-token-value";
  const argv = startScript.concat(
    JSON.stringify(["id", "SENTINEL", "/workspace", "echo", "hello"]),
  );
  const payload = environmentPayload({ TOKEN: secret }, "SENTINEL", "typed input");
  assert.ok(!argv.includes(secret));
  assert.ok(payload.includes(secret));
  assert.ok(payload.endsWith("SENTINEL\ntyped input"));
});

test("env payload quoting survives quotes, spaces, newlines and $", () => {
  const value = 'it\'s a "test"\nsecond $HOME `line`';
  const payload = environmentPayload({ A_B: value }, "END", "");
  const lines = payload.split("\nEND\n")[0];
  const result = spawnSync("sh", ["-c", `${lines}\nprintf %s "$A_B"`], { encoding: "utf8" });
  assert.equal(result.stdout, value);
});

test("exec directory is per execId under /tmp", () => {
  assert.equal(execDir("abc"), "/tmp/overlord-exec/abc");
});

/**
 * The wrapper scripts need a Linux userland with setsid (the agent image); they run for real in
 * the kind job. Here they run against the local sh when it has setsid.
 */
test(
  "wrapper: detached run, env via stdin, streaming from offset, exit code, cancel",
  { skip: !hasSetsid },
  async () => {
    const sh = (script: string, args: string[], input?: string) =>
      spawnSync("sh", ["-c", script, "overlord", ...args], { input, encoding: "utf8" });
    const id = `t${Date.now()}`;
    const sentinel = "SENT-1";
    const started = sh(
      startScript,
      [
        id,
        sentinel,
        "/tmp",
        "sh",
        "-c",
        'echo "v=$SECRET"; cat; ls /proc/self/environ >/dev/null; exit 7',
      ],
      environmentPayload({ SECRET: "hunter2" }, sentinel, "from stdin\n"),
    );
    assert.equal(started.status, 0, started.stderr);
    const streamed = sh(streamScript, [id, "0"]);
    assert.equal(streamed.stdout, "v=hunter2\nfrom stdin\n");
    const tail = sh(streamScript, [id, "3"]);
    assert.equal(tail.stdout, "unter2\nfrom stdin\n");
    const finished = sh(finishScript, [id]);
    assert.equal(finished.stdout.trim(), "7");
    assert.equal(sh(`test -e ${execDir(id)}`, []).status, 1, "dir removed");
    // The env file is deleted before the command runs: it never shows in the directory listing.
    const id2 = "v" + Date.now();
    sh(
      startScript,
      [id2, sentinel, "/tmp", "sh", "-c", "ls " + execDir(id2)],
      environmentPayload({ X: "1" }, sentinel, ""),
    );
    const listing = sh(streamScript, [id2, "0"]).stdout;
    assert.ok(!/\benv\b/.test(listing), listing);
    sh(finishScript, [id2]);
    // Cancel kills the whole process group, children included; the stream then ends.
    const id3 = "w" + Date.now();
    sh(
      startScript,
      [id3, sentinel, "/tmp", "sh", "-c", "(sleep 30 && touch /tmp/survivor-" + id3 + ") & wait"],
      environmentPayload({}, sentinel, ""),
    );
    assert.equal(sh(killScript, [id3]).status, 0);
    assert.equal(sh(streamScript, [id3, "0"]).status, 0);
    sh(finishScript, [id3]);
  },
);
