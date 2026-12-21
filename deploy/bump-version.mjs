#!/usr/bin/env node
// One version for the whole release (ADR 0014): package.json, package-lock.json, charts/overlord/Chart.yaml
// (`version` and `appVersion`) and the pinned image tags in charts/overlord/values.yaml.
//   node deploy/bump-version.mjs X.Y.Z   update all of them
//   node deploy/bump-version.mjs --check fail if they diverge (run by `npm run lint`)
// Empty tags (`tag: ""`) mean "appVersion" and are left alone. Chart files are optional.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const semver = /^\d+\.\d+\.\d+$/;
const lockFile = "package-lock.json";
const chartFile = "charts/overlord/Chart.yaml";
const valuesFile = "charts/overlord/values.yaml";
const chartLine = /^(version|appVersion):\s*"?([^"\s#]*)"?\s*$/gm;
const tagLine = /^(\s+tag:\s*)"?(\d+\.\d+\.\d+)"?\s*$/gm;

const read = (root, name) => readFileSync(join(root, name), "utf8");
const optional = (root, name) => (existsSync(join(root, name)) ? read(root, name) : null);

export function bump(root, version) {
  if (!semver.test(version)) throw new Error(`Version must be X.Y.Z, got "${version}"`);
  const pkg = JSON.parse(read(root, "package.json"));
  pkg.version = version;
  writeFileSync(join(root, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
  const lock = optional(root, lockFile);
  if (lock !== null) {
    const parsed = JSON.parse(lock);
    parsed.version = version;
    if (parsed.packages?.[""]) parsed.packages[""].version = version;
    writeFileSync(join(root, lockFile), JSON.stringify(parsed, null, 2) + "\n");
  }
  const chart = optional(root, chartFile);
  if (chart !== null)
    writeFileSync(
      join(root, chartFile),
      chart.replace(chartLine, (_, key) => (key === "version" ? `version: ${version}` : `appVersion: "${version}"`)),
    );
  const values = optional(root, valuesFile);
  if (values !== null)
    writeFileSync(join(root, valuesFile), values.replace(tagLine, (_, head) => `${head}"${version}"`));
}

/** Human-readable problems; empty when every version equals package.json's. */
export function check(root) {
  const expected = JSON.parse(read(root, "package.json")).version;
  const problems = [];
  const expect = (where, found) => {
    if (found !== expected) problems.push(`${where}: ${found} (package.json: ${expected})`);
  };
  const lock = optional(root, lockFile);
  if (lock !== null) expect(`${lockFile} version`, JSON.parse(lock).version);
  const chart = optional(root, chartFile);
  if (chart !== null)
    for (const [, key, found] of chart.matchAll(chartLine)) expect(`${chartFile} ${key}`, found);
  const values = optional(root, valuesFile);
  if (values !== null)
    for (const [, , found] of values.matchAll(tagLine)) expect(`${valuesFile} tag`, found);
  return problems;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = process.cwd();
  const [arg] = process.argv.slice(2);
  if (arg === "--check") {
    const problems = check(root);
    if (problems.length > 0) {
      console.error(`Versions diverge:\n  ${problems.join("\n  ")}`);
      process.exit(1);
    }
  } else if (arg) {
    bump(root, arg.replace(/^v/, ""));
  } else {
    console.error("usage: bump-version.mjs X.Y.Z | --check");
    process.exit(2);
  }
}
