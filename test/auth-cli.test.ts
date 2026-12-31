import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";

test("auth setup stores Codex login and reads GitHub App without gh login", () => {
  const root = mkdtempSync(join(tmpdir(), "overlord-auth-cli-"));
  const bin = join(root, "bin");
  const dataDir = join(root, "data");
  mkdirSync(bin);
  mkdirSync(dataDir);
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  writeFileSync(
    join(dataDir, "github-app.json"),
    JSON.stringify({
      appId: "123",
      privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    }),
  );
  if (process.platform === "win32")
    writeFileSync(
      join(bin, "codex.ps1"),
      'param($ActionName, $SubAction)\nif ($SubAction -eq "status") { if (-not (Test-Path (Join-Path $env:CODEX_HOME "auth.json"))) { exit 1 }; Write-Output "Logged in using ChatGPT" } else { New-Item -ItemType Directory -Force $env:CODEX_HOME | Out-Null; Set-Content (Join-Path $env:CODEX_HOME "auth.json") "subscription" }\n',
    );
  else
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
touch '${join(root, "gh-called")}'
exit 1
`,
    { mode: 0o755 },
  );
  try {
    const env = {
      ...process.env,
      PATH: `${bin}${delimiter}${process.env.PATH}`,
      OVERLORD_DATA_DIR: dataDir,
      OVERLORD_CODEX_AUTH_FILE: join(root, "missing-host-auth.json"),
    };
    const output = execFileSync(
      process.execPath,
      ["--import", "tsx", "src/config/auth-cli.ts", "setup"],
      {
        cwd: process.cwd(),
        env,
        encoding: "utf8",
      },
    );
    assert.match(output, /Codex ChatGPT: ready/);
    assert.match(output, /GitHub App: ready/);
    assert.equal(
      readFileSync(join(dataDir, "codex-home", "auth.json"), "utf8").trim(),
      "subscription",
    );
    assert.equal(existsSync(join(root, "gh-called")), false);
    const status = execFileSync(
      process.execPath,
      ["--import", "tsx", "src/config/auth-cli.ts", "status"],
      { cwd: process.cwd(), env, encoding: "utf8" },
    );
    assert.match(status, /Codex ChatGPT: ready/);
    assert.match(status, /GitHub App: ready/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
