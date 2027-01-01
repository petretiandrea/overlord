import assert from "node:assert/strict";
import test from "node:test";
import { run } from "@overlord/core";

const node = (script: string, onLine?: (line: string) => void) =>
  run(process.execPath, ["-e", script], { onLine });

test("run skips a line over 1 MiB and keeps delivering the following ones", async () => {
  const lines: string[] = [];
  const result = await node(
    `process.stdout.write("before\\n" + "x".repeat(3 * 1024 * 1024) + "\\nafter\\n")`,
    (line) => lines.push(line),
  );
  assert.equal(result.exitCode, 0);
  assert.deepEqual(lines, ["before", "after"]);
});

test("run does not deliver the tail of an unterminated oversized line", async () => {
  const lines: string[] = [];
  const result = await node(
    `process.stdout.write("before\\n" + "x".repeat(3 * 1024 * 1024))`,
    (line) => lines.push(line),
  );
  assert.equal(result.exitCode, 0);
  assert.deepEqual(lines, ["before"]);
});

for (const stream of ["stdout", "stderr"])
  test(`run decodes a UTF-8 character split across ${stream} chunks`, async () => {
    const lines: string[] = [];
    const result = await node(
      `const bytes = Buffer.from("è€🙂\\n");
       let at = 0;
       const next = () => {
         if (at === bytes.length) return;
         process.${stream}.write(bytes.subarray(at, ++at));
         setTimeout(next, 20);
       };
       next();`,
      (line) => lines.push(line),
    );
    assert.equal(result.output, "è€🙂\n");
    if (stream === "stdout") assert.deepEqual(lines, ["è€🙂"]);
  });
