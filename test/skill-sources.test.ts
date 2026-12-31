import { builtinRuntimes } from "../src/runtimes.js";
import { onDatabase } from "./fixtures/sqlite.js";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SqliteRegistryRepository } from "@overlord/core/adapters/sqlite-registry";
import type { RegistrySkill } from "@overlord/core/domain";
import { createOverlordServer } from "../src/http/server.js";
import { registryHttp } from "../src/http/registry.js";
import {
  SourceError,
  catalogOf,
  fetchGithubFiles,
  installSkills,
  parseSource,
  sourceErrorStatus,
  sourceKey,
  type GithubFiles,
} from "../src/skill-sources.js";

const COMMIT = "a".repeat(40);
const skillMd = (name: string, description: string, body: string) =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`;

/** A marketplace shaped like Matt Pocock's: one plugin whose plugin.json lists the skill directories. */
const marketplaceRepo: Record<string, string> = {
  ".claude-plugin/marketplace.json": JSON.stringify({
    name: "mattpocock",
    plugins: [
      { name: "mattpocock-skills", source: "./", description: "Engineering skills" },
      { name: "elsewhere", source: { source: "github", repo: "acme/other" } },
    ],
  }),
  ".claude-plugin/plugin.json": JSON.stringify({
    name: "mattpocock-skills",
    skills: ["./skills/engineering/prototype", "./skills/engineering/tdd", "./skills/missing"],
  }),
  "skills/engineering/prototype/SKILL.md": skillMd(
    "prototype",
    "Build a throwaway prototype",
    "See [LOGIC.md](LOGIC.md).",
  ),
  "skills/engineering/prototype/LOGIC.md": "logic reference",
  "skills/engineering/prototype/UI.md": "ui reference",
  "skills/engineering/prototype/agents/openai.yaml": "x: 1",
  "skills/engineering/prototype/scripts/run.sh": "echo",
  "skills/engineering/tdd/SKILL.md": skillMd("tdd", "Test first", "Red, green, refactor."),
  "skills/engineering/unlisted/SKILL.md": skillMd("unlisted", "Not in plugin.json", "x"),
};

const fakeGithub = (files: Record<string, string>, requests: string[] = []): GithubFiles => ({
  async tree(source) {
    requests.push("tree " + (source.ref ?? "(default)"));
    return { commit: COMMIT, ref: source.ref ?? "main", paths: Object.keys(files) };
  },
  async file(repo, commit, path) {
    requests.push(`file ${repo}@${commit.slice(0, 7)} ${path}`);
    if (!(path in files)) throw new SourceError("unavailable", "not found");
    return files[path];
  },
});

test("a source is owner/repo, owner/repo@ref or a github.com URL, nothing else", () => {
  assert.deepEqual(parseSource("mattpocock/skills"), { repo: "mattpocock/skills" });
  assert.deepEqual(parseSource("mattpocock/skills@v1.3.1"), {
    repo: "mattpocock/skills",
    ref: "v1.3.1",
  });
  assert.deepEqual(parseSource("https://github.com/mattpocock/skills"), {
    repo: "mattpocock/skills",
  });
  assert.deepEqual(parseSource("https://github.com/mattpocock/skills.git"), {
    repo: "mattpocock/skills",
  });
  assert.deepEqual(parseSource("https://github.com/mattpocock/skills/tree/main/skills/x"), {
    repo: "mattpocock/skills",
    ref: "main",
  });
  assert.equal(sourceKey(parseSource("a/b@c")), "a/b@c");
  for (const bad of [
    "",
    "skills",
    "a/b/c",
    "http://github.com/a/b",
    "https://evil.example/a/b",
    "https://github.com.evil.example/a/b",
    "a/b@../x",
    "a/b@-x",
    "a b/c",
  ])
    assert.throws(() => parseSource(bad), SourceError, bad);
});

test("the catalog follows the marketplace: its plugins, the skills they list, their files and what is not imported", async () => {
  const requests: string[] = [];
  const catalog = await catalogOf(fakeGithub(marketplaceRepo, requests), {
    repo: "mattpocock/skills",
  });
  assert.equal(catalog.commit, COMMIT);
  assert.deepEqual(catalog.external, [{ name: "elsewhere", repo: "acme/other" }]);
  assert.equal(catalog.plugins.length, 1);
  assert.equal(catalog.plugins[0].name, "mattpocock-skills");
  assert.deepEqual(
    catalog.plugins[0].skills.map((skill) => skill.path),
    ["skills/engineering/prototype", "skills/engineering/tdd"],
    "a directory plugin.json lists but that has no SKILL.md, and one it does not list, are not offered",
  );
  const prototype = catalog.plugins[0].skills[0];
  assert.deepEqual(prototype, {
    path: "skills/engineering/prototype",
    id: "prototype",
    name: "prototype",
    description: "Build a throwaway prototype",
    files: ["LOGIC.md", "UI.md"],
    ignored: ["agents/openai.yaml", "scripts/run.sh"],
    missing: [],
  });
  assert.ok(
    requests.every((r) => r.startsWith("tree") || r.includes("@aaaaaaa")),
    "everything is read at one commit",
  );
});

test("a repository without a marketplace offers every SKILL.md it has", async () => {
  const catalog = await catalogOf(
    fakeGithub({
      "a/SKILL.md": skillMd("alpha", "First", "one"),
      "b/c/SKILL.md": skillMd("Beta Skill", "Second", "two"),
      "d/SKILL.md": "no frontmatter at all",
    }),
    { repo: "x/y", ref: "dev" },
  );
  assert.equal(catalog.ref, "dev");
  assert.deepEqual(
    catalog.plugins[0].skills.map((skill) => [skill.path, skill.id]),
    [
      ["a", "alpha"],
      ["b/c", "beta-skill"],
    ],
  );
  assert.deepEqual(catalog.skipped, [{ path: "d", reason: "SKILL.md has no description" }]);
});

test("a skill that refers to files that are not imported says so, in the catalog and on install", async () => {
  const many = Object.fromEntries(
    Array.from({ length: 31 }, (_, i) => [`s/ref${String(i).padStart(2, "0")}.md`, "r"]),
  );
  const github = fakeGithub({
    ...many,
    "s/SKILL.md": skillMd(
      "s",
      "d",
      "Run `./scripts/check.sh`, then the tools in bin/. Also read ref30.md and config.json.",
    ),
    "s/ref00.md": "Uses helper.py.",
    "s/scripts/check.sh": "echo",
    "s/scripts/other.sh": "echo",
    "s/bin/tool": "x",
    "s/helper.py": "x",
    "s/config.json": "{}",
    "s/app.js": "x",
    "s/unrelated.sh": "x",
  });
  const [skill] = (await catalogOf(github, { repo: "a/b" })).plugins[0].skills;
  assert.deepEqual(skill.missing.sort(), [
    "bin/tool",
    "config.json",
    "ref30.md",
    "scripts/check.sh",
  ]);
  assert.ok(skill.ignored.includes("ref30.md"), "files over the cap are not dropped silently");
  const registry = onDatabase(
    join(mkdtempSync(join(tmpdir(), "overlord-ss-")), "r.db"),
    (db) => new SqliteRegistryRepository(db, builtinRuntimes),
  );
  const result = await installSkills(github, registry, { source: { repo: "a/b" }, paths: ["s"] });
  assert.ok(result.created[0].missing?.includes("helper.py"), "companion files are read too");
});

test("installing creates drafts with provenance and files, and never overwrites a different skill", async () => {
  const registry = onDatabase(
    join(mkdtempSync(join(tmpdir(), "overlord-ss-")), "r.db"),
    (db) => new SqliteRegistryRepository(db, builtinRuntimes),
  );
  const github = fakeGithub(marketplaceRepo);
  const source = { repo: "mattpocock/skills" };
  const result = await installSkills(github, registry, {
    source,
    paths: ["skills/engineering/prototype", "skills/engineering/nope"],
  });
  assert.deepEqual(result.created, [
    { id: "prototype", version: 1, path: "skills/engineering/prototype" },
  ]);
  assert.deepEqual(result.failed, [
    { path: "skills/engineering/nope", reason: "Not a skill of this repository" },
  ]);
  const stored = registry.get("skill", "prototype") as RegistrySkill;
  assert.equal(stored.state, "draft");
  assert.equal(stored.body, "See [LOGIC.md](LOGIC.md).", "the frontmatter is not part of the body");
  assert.deepEqual(stored.files, [
    { path: "LOGIC.md", content: "logic reference" },
    { path: "UI.md", content: "ui reference" },
  ]);
  assert.deepEqual(stored.source, {
    repo: "mattpocock/skills",
    ref: "main",
    commit: COMMIT,
    path: "skills/engineering/prototype",
  });

  const again = await installSkills(github, registry, {
    source,
    paths: ["skills/engineering/prototype"],
  });
  assert.equal(again.created[0].version, 2, "the same repository adds the next version");

  registry.create({ kind: "skill", id: "tdd", name: "Mine", description: "d", body: "mine" });
  const clash = await installSkills(github, registry, {
    source,
    paths: ["skills/engineering/tdd"],
  });
  assert.match(clash.failed[0].reason, /used by another skill: install it with a prefix/);
  const prefixed = await installSkills(github, registry, {
    source,
    paths: ["skills/engineering/tdd"],
    prefix: "mp",
  });
  assert.equal(prefixed.created[0].id, "mp-tdd");
  await assert.rejects(
    installSkills(github, registry, { source, paths: ["x"], prefix: "Bad Prefix" }),
    /Invalid prefix/,
  );
});

test("the real fetcher reads two fixed GitHub hosts, never follows redirects and reports what went wrong", async () => {
  const calls: { url: string; redirect?: string }[] = [];
  const answers = new Map<string, Response>();
  const fake = (async (url: string, init?: RequestInit) => {
    calls.push({ url, redirect: init?.redirect });
    const answer = answers.get(url);
    if (!answer) return new Response("", { status: 404 });
    return answer.clone();
  }) as unknown as typeof fetch;
  const tree = "b".repeat(40);
  answers.set("https://api.github.com/repos/o/r", Response.json({ default_branch: "main" }));
  answers.set(
    "https://api.github.com/repos/o/r/commits/main",
    Response.json({ sha: COMMIT, commit: { tree: { sha: tree } } }),
  );
  answers.set(
    `https://api.github.com/repos/o/r/git/trees/${tree}?recursive=1`,
    Response.json({
      tree: [
        { path: "a/SKILL.md", type: "blob" },
        { path: "a", type: "tree" },
      ],
    }),
  );
  answers.set(`https://raw.githubusercontent.com/o/r/${COMMIT}/a/SKILL.md`, new Response("text"));
  const github = fetchGithubFiles(fake);
  assert.deepEqual(await github.tree({ repo: "o/r" }), {
    commit: COMMIT,
    ref: "main",
    paths: ["a/SKILL.md"],
  });
  assert.equal(await github.file("o/r", COMMIT, "a/SKILL.md"), "text");
  assert.ok(calls.every((call) => call.redirect === "error"));
  assert.ok(
    calls.every((call) =>
      /^https:\/\/(api\.github\.com|raw\.githubusercontent\.com)\//.test(call.url),
    ),
  );
  await assert.rejects(github.file("o/r", COMMIT, "missing.md"), /not found/);
  answers.set(
    `https://raw.githubusercontent.com/o/r/${COMMIT}/limited.md`,
    new Response("", { status: 403 }),
  );
  await assert.rejects(github.file("o/r", COMMIT, "limited.md"), /rate limiting/);
  answers.set(
    `https://raw.githubusercontent.com/o/r/${COMMIT}/big.md`,
    new Response("x".repeat(300_001)),
  );
  await assert.rejects(github.file("o/r", COMMIT, "big.md"), /too large/);
});

test("the admin API saves sources, shows the catalog and installs drafts", async () => {
  const registry = onDatabase(
    join(mkdtempSync(join(tmpdir(), "overlord-ss-")), "r.db"),
    (db) => new SqliteRegistryRepository(db, builtinRuntimes),
  );
  const server = createOverlordServer({ apiToken: "t" }, [
    {
      protectedRouter: registryHttp(registry, builtinRuntimes, {
        github: fakeGithub(marketplaceRepo),
      }),
      errorStatus: sourceErrorStatus,
      close: async () => {},
    },
  ]);
  await new Promise<void>((resolve) => server.server.listen(0, "127.0.0.1", resolve));
  const address = server.server.address();
  assert.ok(address && typeof address !== "string");
  const url = "http://127.0.0.1:" + address.port;
  const send = (method: string, path: string, body?: unknown) =>
    fetch(url + path, {
      method,
      headers: { Authorization: "Bearer t", "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
  try {
    const saved = await send("PUT", "/registry/sources", {
      source: "https://github.com/mattpocock/skills",
    });
    assert.equal(saved.status, 201);
    assert.deepEqual(await saved.json(), { source: "mattpocock/skills" });
    assert.equal((await send("PUT", "/registry/sources", { source: "nope" })).status, 422);
    assert.deepEqual(await (await send("GET", "/registry/sources")).json(), {
      sources: ["mattpocock/skills"],
    });

    const catalog = await (
      await send("POST", "/registry/sources/catalog", { source: "mattpocock/skills" })
    ).json();
    assert.equal(catalog.plugins[0].skills.length, 2);

    const installed = await send("POST", "/registry/sources/install", {
      source: "mattpocock/skills",
      paths: ["skills/engineering/tdd"],
    });
    assert.equal(installed.status, 201);
    const listed = await (await send("GET", "/registry/skills")).json();
    assert.equal(listed.entities[0].source.repo, "mattpocock/skills");

    const failed = await send("POST", "/registry/sources/install", {
      source: "mattpocock/skills",
      paths: ["nowhere"],
    });
    assert.equal(failed.status, 200);
    assert.deepEqual((await failed.json()).failed, [
      { path: "nowhere", reason: "Not a skill of this repository" },
    ]);

    assert.equal(
      (await send("DELETE", "/registry/sources", { source: "mattpocock/skills" })).status,
      204,
    );
    assert.deepEqual(await (await send("GET", "/registry/sources")).json(), { sources: [] });
  } finally {
    server.server.close();
  }
});
