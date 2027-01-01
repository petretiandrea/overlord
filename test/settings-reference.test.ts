import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  allSettingsFields,
  helmValuesReferenceMarkdown,
  settingsReferenceMarkdown,
} from "../src/config/settings-reference.js";
import { fieldDescriptions, sectionDescriptions } from "../src/config/settings-descriptions.js";
import { settingsSections } from "../src/config/orchestration-config.js";

const root = join(import.meta.dirname, "..");
const read = (...path: string[]) =>
  readFile(join(root, ...path), "utf8").then((text) => text.replace(/\r\n/g, "\n"));

test("every settings field is described, and no description names a field that is gone", () => {
  const paths = allSettingsFields().flatMap(({ fields }) => fields.map((field) => field.path));
  assert.deepEqual(
    paths.filter((path) => !fieldDescriptions[path]),
    [],
    "add these to src/config/settings-descriptions.ts",
  );
  assert.deepEqual(
    Object.keys(fieldDescriptions).filter((path) => !paths.includes(path)),
    [],
    "these descriptions name no field",
  );
  assert.deepEqual(
    Object.keys(settingsSections).filter((section) => !sectionDescriptions[section]),
    [],
  );
});

test("the generated references are current (run npm run docs:reference)", async () => {
  assert.equal(
    await read("docs", "manual", "reference", "settings.md"),
    settingsReferenceMarkdown(),
  );
  assert.equal(
    await read("docs", "manual", "reference", "helm-values.md"),
    helmValuesReferenceMarkdown(await read("charts", "overlord", "values.yaml")),
  );
});

test("every OVERLORD_* variable the controller reads is in the configuration page", async () => {
  const sources = [
    "src/main.ts",
    "src/wiring/http.ts",
    "src/wiring/tools.ts",
    "src/http/oidc.ts",
    "packages/codex/src/auth.ts",
    "packages/docker/src/worker.ts",
    "deploy/bootstrap-orchestration.mjs",
    "deploy/overlord-entrypoint.sh",
  ];
  const text = (await Promise.all(sources.map((source) => read(source)))).join("\n");
  const names = new Set(text.match(/\bOVERLORD_[A-Z][A-Z0-9_]*[A-Z0-9]\b/g));
  const page = await read("docs", "manual", "configuration.md");
  const missing = [...names].filter(
    (name) =>
      !page.includes(name) &&
      !(name.startsWith("OVERLORD_OIDC_") && page.includes("OVERLORD_OIDC_*")),
  );
  assert.deepEqual(missing, []);
});
