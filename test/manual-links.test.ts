import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { headingSlug } from "../ui/src/docs/markdown.js";

const root = join(import.meta.dirname, "..");
const manual = join(root, "docs", "manual");
const pages = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? pages(join(dir, entry.name))
      : entry.name.endsWith(".md")
        ? [join(dir, entry.name)]
        : [],
  );
const text = (file: string) => readFileSync(file, "utf8").replace(/\r\n/g, "\n");
const anchors = (file: string) =>
  new Set(
    text(file)
      .replace(/```[\s\S]*?```/g, "")
      .split("\n")
      .filter((line) => /^#{1,6} /.test(line))
      .map((line) => headingSlug(line.replace(/^#+ /, ""))),
  );

test("every relative link of the manual points at a file and heading that exist", () => {
  const broken: string[] = [];
  for (const page of pages(manual)) {
    const body = text(page)
      .replace(/```[\s\S]*?```/g, "")
      .replace(/`[^`\n]*`/g, "");
    for (const [, target] of body.matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^[a-z]+:/.test(target)) continue;
      const [path, hash] = target.split("#");
      const file = path ? resolve(dirname(page), path) : page;
      const where = `${relative(root, page)} → ${target}`;
      if (!existsSync(file)) broken.push(where);
      else if (hash && file.endsWith(".md") && !anchors(file).has(hash))
        broken.push(`${where} (no heading)`);
    }
  }
  assert.deepEqual(broken, []);
});

test("every page of the manual is in the console's table of contents", async () => {
  const { manualSections } = await import("../ui/src/docs/contents.js");
  const listed = manualSections.flatMap((section) => section.pages.map((page) => page.file));
  const files = pages(manual).map((file) => relative(manual, file).replaceAll("\\", "/"));
  assert.deepEqual(files.filter((file) => !listed.includes(file)).sort(), []);
  assert.deepEqual(
    listed.filter((file) => !files.includes(file)),
    [],
  );
});

// Vite bundles whatever the glob finds, so a build without the manual succeeds with empty pages.
test("the image build has the manual before it builds the console", () => {
  const [build] = text(join(root, "Dockerfile")).split("RUN npm run build");
  assert.match(build, /^COPY docs\/manual \.\/docs\/manual$/m);
});
