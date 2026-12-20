import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

// Pods run with runAsNonRoot and no runAsUser (packages/kubernetes/src/manifest.ts): kubelet
// refuses an image whose user is not a numeric non-root one (CreateContainerConfigError).
function finalUser(path: string): string | undefined {
  const users = readFileSync(path, "utf8")
    .split(/\r?\n/)
    .map((line) => /^\s*USER\s+(\S+)/i.exec(line)?.[1])
    .filter((user): user is string => user !== undefined);
  return users.at(-1);
}

for (const file of ["Dockerfile", "Dockerfile.toolchain"]) {
  test(`the release agent image ${file} ends as a numeric non-root user`, () => {
    const user = finalUser(`packages/codex/default/${file}`);
    assert.ok(user, "no USER instruction");
    assert.match(user, /^[1-9]\d*(:\d+)?$/, `final USER is ${user}`);
  });
}
