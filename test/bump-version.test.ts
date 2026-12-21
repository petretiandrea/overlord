import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
// @ts-expect-error plain ESM script without types
import { bump, check } from "../deploy/bump-version.mjs";

function repo(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "bump-"));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(root, name, ".."), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  return root;
}
const read = (root: string, name: string) => readFileSync(join(root, name), "utf8");
const pkg = (version: string) => JSON.stringify({ name: "overlord", version }, null, 2) + "\n";
const chart = (version: string) =>
  `apiVersion: v2\nname: overlord\nversion: ${version}\nappVersion: "${version}"\n`;
const values = (tag: string) =>
  `controller:\n  image:\n    repository: ghcr.io/x/overlord\n    tag: "${tag}"\nagents:\n  image:\n    tag: ""\n`;

test("bump updates package.json, Chart.yaml and pinned image tags together", () => {
  const root = repo({
    "package.json": pkg("0.1.0"),
    "charts/overlord/Chart.yaml": chart("0.1.0"),
    "charts/overlord/values.yaml": values("0.1.0"),
  });
  bump(root, "1.2.3");
  assert.equal(JSON.parse(read(root, "package.json")).version, "1.2.3");
  assert.match(read(root, "charts/overlord/Chart.yaml"), /^version: 1\.2\.3$/m);
  assert.match(read(root, "charts/overlord/Chart.yaml"), /^appVersion: "1\.2\.3"$/m);
  assert.match(read(root, "charts/overlord/values.yaml"), /tag: "1\.2\.3"/);
  assert.match(read(root, "charts/overlord/values.yaml"), /tag: ""/);
  assert.deepEqual(check(root), []);
});

test("bump works before the chart exists", () => {
  const root = repo({ "package.json": pkg("0.1.0") });
  bump(root, "0.2.0");
  assert.equal(JSON.parse(read(root, "package.json")).version, "0.2.0");
  assert.deepEqual(check(root), []);
});

test("bump rejects a version that is not X.Y.Z", () => {
  const root = repo({ "package.json": pkg("0.1.0") });
  assert.throws(() => bump(root, "v1.2"), /X\.Y\.Z/);
});

test("check reports diverging versions", () => {
  const root = repo({
    "package.json": pkg("0.2.0"),
    "charts/overlord/Chart.yaml": chart("0.1.0"),
    "charts/overlord/values.yaml": values("0.3.0"),
  });
  const problems: string[] = check(root);
  assert.equal(problems.length, 3);
  assert.ok(problems.some((p) => p.includes("Chart.yaml")));
  assert.ok(problems.some((p) => p.includes("values.yaml")));
});

test("toolchain image installs the same steps as the Environment presets", async () => {
  const { toolchainPreset } = await import("../src/toolchain.ts");
  const dockerfile = readFileSync(
    join(import.meta.dirname, "../packages/codex/default/Dockerfile.toolchain"),
    "utf8",
  );
  for (const language of ["go", "python"] as const)
    for (const step of toolchainPreset(language))
      assert.ok(dockerfile.includes(step), `${language}: ${step}`);
});

test("bump keeps package-lock.json in step and check catches a stale lock", () => {
  const lock = (version: string) =>
    JSON.stringify(
      { name: "overlord", version, packages: { "": { name: "overlord", version } } },
      null,
      2,
    ) + "\n";
  const root = repo({ "package.json": pkg("0.1.0"), "package-lock.json": lock("0.1.0") });
  bump(root, "1.0.1");
  const parsed = JSON.parse(read(root, "package-lock.json"));
  assert.equal(parsed.version, "1.0.1");
  assert.equal(parsed.packages[""].version, "1.0.1");
  assert.deepEqual(check(root), []);
  writeFileSync(join(root, "package-lock.json"), lock("0.1.0"));
  assert.ok(check(root).some((p: string) => p.includes("package-lock.json")));
});
