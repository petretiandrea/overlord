import assert from "node:assert/strict";
import test from "node:test";
import { DurableContext, type ScheduledExecution, type WorkInput } from "@overlord/core/domain";

const input = (sequence: number, text: string) => ({ sequence, input: text }) as WorkInput;
const result = (inputWatermark: number, output: string) =>
  ({ inputWatermark, output, status: "succeeded" }) as ScheduledExecution;
const rehydrate = (inputs: WorkInput[], outputs: ScheduledExecution[], maxChars: number) =>
  new DurableContext().build(inputs, outputs, inputs.length, maxChars, false, 0);

test("a history within the limit is passed whole, with nothing reported as omitted", () => {
  const built = rehydrate([input(1, "first"), input(2, "second")], [result(1, "done")], 1000);
  assert.match(built.text, /INPUT 1\nfirst\n\nRESULT 1\ndone\n\nINPUT 2\nsecond$/);
  assert.equal(built.omitted, null);
});

test("one oversized result is shortened, keeping its start and end", () => {
  const output = `START ${"x".repeat(64000)} END`;
  const built = rehydrate(
    [input(1, "Fix bug"), input(2, "now add tests")],
    [result(1, output)],
    64000,
  );
  assert.ok(built.text.length <= 64000);
  assert.match(built.text, /RESULT 1 \(shortened\)\nSTART x/);
  assert.match(built.text, /x END\n\nINPUT 2\nnow add tests$/);
  assert.match(built.text, /characters left out/);
  assert.equal(built.omitted, "shortened RESULT 1");
});

test("older turns are left out first; the original request and latest turns stay", () => {
  const inputs = Array.from({ length: 30 }, (_, i) =>
    input(i + 1, `request-${i + 1} ${"i".repeat(100)}`),
  );
  const outputs = inputs
    .slice(0, -1)
    .map((entry) => result(entry.sequence, `answer-${entry.sequence} ${"o".repeat(400)}`));
  const built = rehydrate(inputs, outputs, 4000);
  assert.ok(built.text.length <= 4000, String(built.text.length));
  assert.match(built.text, /request-1 /);
  assert.match(built.text, /answer-29 /);
  assert.match(built.text, /request-30 /);
  assert.doesNotMatch(built.text, /answer-5 /);
  assert.match(built.text, /context limit.*left out: [1-9]/is);
  assert.match(built.omitted!, /^left out .*RESULT 1-\d+/);
});

test("the newest input is complete even when it alone exceeds the limit", () => {
  const newest = "n".repeat(5000);
  const built = rehydrate([input(1, "old ".repeat(500)), input(2, newest)], [], 1000);
  assert.ok(built.text.endsWith(`INPUT 2\n${newest}`));
  assert.equal(built.omitted, "left out INPUT 1");
});

test("a resumed session gets the newest pending input complete", () => {
  const built = new DurableContext().build(
    [input(1, "seen"), input(2, "p".repeat(3000)), input(3, "latest ".repeat(100))],
    [],
    3,
    2000,
    true,
    1,
  );
  assert.ok(built.text.endsWith("latest ".repeat(100)));
  assert.doesNotMatch(built.text, /seen/);
  assert.equal(built.omitted, "shortened INPUT 2");
});

test("shortening never splits a surrogate pair", () => {
  for (const prefix of ["", "a"]) {
    const built = rehydrate([input(1, prefix + "😀".repeat(3000)), input(2, "go")], [], 2000);
    assert.ok(built.text.isWellFormed());
  }
});

test("an original request just under the excerpt size is kept whole", () => {
  const original = "q".repeat(997);
  const built = rehydrate(
    [input(1, original), input(2, "go")],
    [result(1, "r".repeat(9000))],
    4000,
  );
  assert.ok(built.text.includes(`INPUT 1\n${original}`));
  assert.equal(built.omitted, "shortened RESULT 1");
});
