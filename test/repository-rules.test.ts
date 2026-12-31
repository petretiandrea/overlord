import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { GitHubAppAuth } from "@overlord/github";
import { repositoryRules } from "../src/repository-rules.js";

const checkout = (fullName: string) => ({
  fullName,
  repository: "https://github.com/" + fullName + ".git",
});
const reader =
  (files: Record<string, string>) =>
  async (repository: string, path: string): Promise<string | null> =>
    files[repository.replace("https://github.com/", "").replace(".git", "/") + path] ?? null;

test("rules name their repository, skip imports and copies, and are empty without files", async () => {
  const rules = repositoryRules(
    reader({
      "a/import/AGENTS.md": "Use tabs.",
      "a/import/CLAUDE.md": "@AGENTS.md\n",
      "a/copy/AGENTS.md": "Same.",
      "a/copy/CLAUDE.md": "Same.",
      "a/own/CLAUDE.md": "Claude only.",
    }),
  );
  const text = await rules(["a/import", "a/copy", "a/own", "a/none"].map(checkout));
  assert.match(text, /default branch/);
  assert.match(text, /### a\/import: AGENTS\.md\nUse tabs\./);
  assert.match(text, /### a\/own: CLAUDE\.md\nClaude only\./);
  assert.doesNotMatch(text, /a\/import: CLAUDE|a\/copy: CLAUDE|a\/none/);
  assert.equal(await rules([checkout("a/none")]), "");
  assert.equal(await rules([]), "");
});

test("rules are bounded per file and in total, in bytes and without broken characters", async () => {
  const long = "é".repeat(20_000);
  const rules = repositoryRules(
    reader({
      "a/one/AGENTS.md": long,
      "a/two/AGENTS.md": "x" + long,
      "a/three/AGENTS.md": "left out",
    }),
  );
  const text = await rules(["a/one", "a/two", "a/three"].map(checkout));
  assert.ok(Buffer.byteLength(text) < 34 * 1024);
  assert.doesNotMatch(text, /\uFFFD|left out/);
  assert.match(
    text,
    /### a\/three: AGENTS\.md\n(l\n)?\[Cut:/,
    "a file without budget is still named",
  );
});

test("a file that cannot be read is reported to the agent and the log, without failing the run", async () => {
  const logged: string[] = [];
  const rules = repositoryRules(
    async () => {
      throw new Error("boom");
    },
    (line) => logged.push(line),
  );
  assert.match(await rules([checkout("a/b")]), /could not read this file/);
  assert.match(logged[0], /a\/b\/AGENTS\.md not read: boom/);
});

test("rule files are read from the default branch through the GitHub API", async () => {
  const directory = await mkdtemp(join(tmpdir(), "overlord-rules-"));
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const urls: string[] = [];
  const auth = new GitHubAppAuth(directory, (async (url: string | URL | Request) => {
    const { pathname, search } = new URL(String(url));
    if (pathname === "/app") return Response.json({ slug: "overlord-test" });
    urls.push(pathname + search);
    if (pathname.endsWith("/AGENTS.md"))
      return Response.json({
        type: "file",
        encoding: "base64",
        content: Buffer.from("Run the tests.").toString("base64"),
      });
    if (pathname.endsWith("/BIG.md")) return Response.json({ type: "file", encoding: "none" });
    return Response.json({}, { status: pathname.endsWith("/CLAUDE.md") ? 404 : 500 });
  }) as typeof fetch);
  try {
    await auth.configure({
      appId: "1",
      privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    });
    const read = (path: string) =>
      auth.defaultBranchFile("https://github.com/acme/app.git", path, "read-token");
    assert.equal(await read("AGENTS.md"), "Run the tests.");
    assert.equal(await read("CLAUDE.md"), null);
    await assert.rejects(read("BIG.md"), /too large/);
    await assert.rejects(read("other.md"), /500/);
    assert.equal(
      urls[0],
      "/repos/acme/app/contents/AGENTS.md",
      "no ref: GitHub answers from the default branch",
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
