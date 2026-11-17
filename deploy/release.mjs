#!/usr/bin/env node
// Safe release: build first (no downtime), drain the engine, swap the image, verify health,
// roll back to the previous image on failure.
//   node deploy/release.mjs [--tag <tag>] [--url http://127.0.0.1:3000] [--drain-timeout-min 30] [--dry-run]
// Requires OVERLORD_API_TOKEN (env or .env). Never runs `down -v`.
import { execFileSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf("--" + name);
  return i >= 0 ? args[i + 1] : fallback;
};
const dryRun = args.includes("--dry-run");
const url = opt("url", "http://127.0.0.1:3000");
const drainTimeoutMs = Number(opt("drain-timeout-min", "30")) * 60_000;
const sh = (cmd, argv, env = {}) =>
  execFileSync(cmd, argv, { encoding: "utf8", env: { ...process.env, ...env } }).trim();
const log = (message) => console.log(`[release] ${message}`);
const run = (cmd, argv, env) => {
  log([cmd, ...argv].join(" "));
  return dryRun ? "" : sh(cmd, argv, env);
};

function token() {
  if (process.env.OVERLORD_API_TOKEN) return process.env.OVERLORD_API_TOKEN;
  if (existsSync(".env")) {
    const line = readFileSync(".env", "utf8")
      .split(/\r?\n/)
      .find((entry) => entry.startsWith("OVERLORD_API_TOKEN="));
    if (line)
      return line
        .slice("OVERLORD_API_TOKEN=".length)
        .trim()
        .replace(/^["']|["']$/g, "");
  }
  throw new Error("OVERLORD_API_TOKEN not found in env or .env");
}
const headers = () => ({ Authorization: `Bearer ${token()}`, "Content-Type": "application/json" });
async function api(path, method = "GET") {
  const response = await fetch(url + path, {
    method,
    headers: headers(),
    body: method === "POST" ? "{}" : undefined,
  });
  if (!response.ok) throw new Error(`${method} ${path} -> ${response.status}`);
  return response.json();
}
async function healthy(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url + "/health");
      if (response.ok && (await response.json()).ok) return true;
    } catch {}
    await sleep(3000);
  }
  return false;
}

const dirty = sh("git", ["status", "--porcelain"]);
if (dirty) log("warning: working tree has uncommitted changes; the tag points at HEAD only");
const tag = opt("tag", sh("git", ["rev-parse", "--short", "HEAD"]));

// 1. Remember the running image so it can be restored.
let previous = "";
try {
  const container = sh("docker", ["compose", "ps", "-q", "overlord"]);
  if (container) {
    const image = sh("docker", ["inspect", "--format", "{{.Image}}", container]);
    run("docker", ["tag", image, "overlord:previous"]);
    previous = "previous";
  }
} catch {
  log("no running service found; rollback target unavailable");
}

// 2. Build the new image while the old one keeps serving.
run("docker", ["compose", "build", "overlord"], { OVERLORD_IMAGE_TAG: tag });

// 3. Drain: stop claiming new work, wait for running executions to finish.
let drained = false;
if (previous && !dryRun) {
  await api("/engine/drain", "POST");
  drained = true;
  const deadline = Date.now() + drainTimeoutMs;
  for (;;) {
    const status = await api("/engine/status");
    if (status.active === 0) break;
    if (Date.now() > deadline) {
      await api("/engine/resume", "POST");
      throw new Error(
        `drain timeout: ${status.active} execution(s) still active; resumed, nothing swapped`,
      );
    }
    log(`waiting for ${status.active} active execution(s)`);
    await sleep(10_000);
  }
}

// 4. Swap and verify; roll back on failure.
try {
  run("docker", ["compose", "up", "-d", "--wait", "--wait-timeout", "900", "overlord"], {
    OVERLORD_IMAGE_TAG: tag,
  });
  if (!dryRun && !(await healthy(120_000))) throw new Error("health check failed after release");
  log(`released overlord:${tag}`);
} catch (error) {
  log(`failure: ${error.message}`);
  if (previous) {
    log("rolling back to previous image");
    run("docker", ["compose", "up", "-d", "--wait", "--wait-timeout", "900", "overlord"], {
      OVERLORD_IMAGE_TAG: previous,
    });
    log(
      (await healthy(120_000))
        ? "rollback healthy"
        : "ROLLBACK UNHEALTHY: manual intervention required",
    );
  } else if (drained) {
    await api("/engine/resume", "POST").catch(() => {});
  }
  process.exit(1);
}
