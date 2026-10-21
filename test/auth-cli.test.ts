import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("auth setup stores Codex login once for Overlord and prepares GitHub", () => {
  const root = mkdtempSync(join(tmpdir(), "overlord-auth-cli-"));
  const bin = join(root, "bin");
  const dataDir = join(root, "data");
  mkdirSync(bin);
  writeFileSync(join(root, "host-github-login"), "");
  writeFileSync(
    join(bin, "codex"),
    `#!/bin/sh
case "$1 $2" in
  "login status") test -f "$CODEX_HOME/auth.json" || exit 1; echo 'Logged in using ChatGPT' ;;
  "login ") mkdir -p "$CODEX_HOME"; echo subscription > "$CODEX_HOME/auth.json" ;;
esac
`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(bin, "gh"),
    `#!/bin/sh
case "$1 $2" in
  "auth status") if [ -n "\${GH_CONFIG_DIR:-}" ]; then test -f "$GH_CONFIG_DIR/login"; else test -f '${join(root, "host-github-login")}'; fi ;;
  "auth token") echo host-token ;;
  "auth login") test "$5" = --with-token || exit 1; IFS= read -r token; test "$token" = host-token || exit 1; mkdir -p "$GH_CONFIG_DIR"; touch "$GH_CONFIG_DIR/login" ;;
  "auth setup-git") touch '${join(root, "git-helper")}' ;;
esac
`,
    { mode: 0o755 },
  );
  try {
    const env = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      OVERLORD_DATA_DIR: dataDir,
      OVERLORD_CODEX_AUTH_FILE: join(root, "missing-host-auth.json"),
    };
    const output = execFileSync(process.execPath, ["--import", "tsx", "src/auth-cli.ts", "setup"], {
      cwd: process.cwd(),
      env,
      encoding: "utf8",
    });
    assert.match(output, /Codex ChatGPT: ready/);
    assert.match(output, /GitHub: ready/);
    assert.equal(
      readFileSync(join(dataDir, "codex-home", "auth.json"), "utf8").trim(),
      "subscription",
    );
    assert.equal(readFileSync(join(dataDir, "github", "login"), "utf8"), "");
    assert.equal(readFileSync(join(root, "git-helper"), "utf8"), "");
    const status = execFileSync(
      process.execPath,
      ["--import", "tsx", "src/auth-cli.ts", "status"],
      {
        cwd: process.cwd(),
        env,
        encoding: "utf8",
      },
    );
    assert.match(status, /Codex ChatGPT: ready/);
    assert.match(status, /GitHub: ready/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
