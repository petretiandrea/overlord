import assert from "node:assert/strict";
import { test } from "node:test";
import { toolDetail } from "@overlord/core/application";

test("a tool detail hides the secrets a command line carries", () => {
  const commands = [
    "export GH=ghp_abcdefgh12345678",
    "curl -H 'Authorization: Bearer hunter2hunter2' https://x.test",
    "curl -H 'Authorization: token hunter2' https://x.test",
    "curl -u admin:hunter2 https://x.test",
    "git clone https://admin:hunter2@x.test/r.git",
    "login --password hunter2",
    "deploy --client-secret='hunter2'",
    "AWS_SECRET_ACCESS_KEY=hunter2 aws s3 ls",
    "PGPASSWORD=hunter2 psql",
  ];
  for (const command of commands) {
    const detail = toolDetail(command)!;
    assert.match(detail, /\[REDACTED\]/, command);
    assert.doesNotMatch(detail, /hunter2|ghp_abc/, command);
  }
  assert.equal(toolDetail("git push -u origin main"), "git push -u origin main");
});

test("a tool detail is one short line, redacted before it is cut", () => {
  const detail = toolDetail(`echo ${"a".repeat(105)}\nknown-secret-value`, ["known-secret-value"])!;
  assert.equal(detail.length, 120);
  assert.doesNotMatch(detail, /\n|known/);
  assert.equal(toolDetail("  \n "), undefined);
  assert.equal(toolDetail({ command: "x" }), undefined);
});
