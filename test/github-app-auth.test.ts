import { onDatabase } from "./fixtures/sqlite.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync, createVerify } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AgentStore } from "@overlord/core";
import { createGitHubAuthIntegration, GitHubAppAuth, GitHubAppApiError } from "@overlord/github";
import { createOverlordServer } from "../src/server.js";

test("GitHub App uses repository installation token for git and gh", async () => {
  const dir = mkdtempSync(join(tmpdir(), "overlord-github-app-"));
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const requests: string[] = [];
  const scopes: (string | undefined)[] = [];
  const request = (async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    requests.push(path);
    const jwt = String(new Headers(init?.headers).get("authorization")).replace("Bearer ", "");
    if (path === "/installation/repositories") {
      assert.equal(jwt, "installation-token");
      return Response.json({
        repositories: [
          {
            full_name: "acme/project",
            clone_url: "https://github.com/acme/project.git",
            default_branch: "main",
          },
        ],
      });
    }
    if (path === "/users/overlord-test%5Bbot%5D") {
      assert.equal(jwt, "installation-token");
      return Response.json({ id: 12345, login: "overlord-test[bot]", type: "Bot" });
    }
    const [header, payload, signature] = jwt.split(".");
    const verifier = createVerify("RSA-SHA256");
    verifier.update(`${header}.${payload}`);
    assert.equal(verifier.verify(publicKey, signature, "base64url"), true);
    if (path === "/app") return Response.json({ slug: "overlord-test" });
    if (path === "/repos/acme/project/installation") return Response.json({ id: 7 });
    if (path === "/app/installations") return Response.json([{ id: 7 }]);
    if (path === "/app/installations/7/access_tokens") {
      scopes.push(init?.body?.toString());
      return Response.json({
        token: "installation-token",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });
    }
    return Response.json({}, { status: 404 });
  }) as typeof fetch;

  try {
    const auth = new GitHubAppAuth(dir, request);
    assert.equal(await auth.environment("https://github.com/acme/project.git"), undefined);
    assert.deepEqual(await auth.configure({ appId: "123", privateKey: pem }), {
      slug: "overlord-test",
    });
    assert.equal(
      await auth.installationUrl(),
      "https://github.com/apps/overlord-test/installations/new",
    );
    assert.deepEqual(await auth.gitIdentity(), {
      name: "overlord-test[bot]",
      email: "12345+overlord-test[bot]@users.noreply.github.com",
    });
    assert.equal(requests.filter((path) => path.includes("/users/")).length, 1);
    await auth.gitIdentity();
    assert.equal(requests.filter((path) => path.includes("/users/")).length, 1);
    const env = await auth.environment("git@github.com:acme/project.git");
    assert.equal(env?.GH_TOKEN, "installation-token");
    assert.equal((await auth.lease("https://github.com/acme/project.git"))?.token, env?.GH_TOKEN);
    assert.deepEqual((await auth.lease("https://github.com/acme/project.git"))?.gitIdentity, {
      name: "overlord-test[bot]",
      email: "12345+overlord-test[bot]@users.noreply.github.com",
    });
    assert.equal(await auth.environment("https://github.com/acme/public.git"), undefined);
    assert.equal(await auth.environment("https://example.com/acme/project.git"), undefined);
    assert.equal(env?.GIT_TERMINAL_PROMPT, "0");
    const offset = Number(process.env.GIT_CONFIG_COUNT ?? 0);
    assert.equal(env?.[`GIT_CONFIG_VALUE_${offset}`], "git@github.com:");
    assert.equal(env?.[`GIT_CONFIG_KEY_${offset + 2}`], "credential.helper");
    assert.equal(env?.[`GIT_CONFIG_VALUE_${offset + 2}`], "");
    const rewritten = spawnSync(
      "git",
      ["ls-remote", "--get-url", "git@github.com:acme/project.git"],
      {
        env,
        encoding: "utf8",
      },
    );
    assert.equal(rewritten.status, 0);
    assert.equal(rewritten.stdout.trim(), "https://github.com/acme/project.git");
    if (process.platform !== "win32") {
      assert.equal(statSync(join(dir, "github-app.json")).mode & 0o777, 0o600);
      assert.equal(statSync(join(dir, "github-askpass.sh")).mode & 0o777, 0o700);
    }
    await auth.environment("https://github.com/acme/project.git");
    assert.deepEqual(await auth.listRepositories(), [
      {
        fullName: "acme/project",
        cloneUrl: "https://github.com/acme/project.git",
        defaultBranch: "main",
      },
    ]);
    assert.equal(requests.filter((path) => path.endsWith("access_tokens")).length, 2);
    assert.deepEqual(scopes, [undefined, '{"repositories":["project"]}']);
    const restored = new GitHubAppAuth(dir, request);
    await restored.load();
    assert.equal(restored.status().configured, true);
    assert.deepEqual(await restored.gitIdentity(), {
      name: "overlord-test[bot]",
      email: "12345+overlord-test[bot]@users.noreply.github.com",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bot lookup skips suspended installations, authenticates and exposes API rate-limit classification", async () => {
  const dir = mkdtempSync(join(tmpdir(), "overlord-bot-identity-"));
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const settings = {
    appId: "123",
    privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
  let limited = false,
    anonymousLookups = 0,
    grants = 0;
  const request = (async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path === "/app") return Response.json({ slug: "overlord-test" });
    if (path === "/app/installations")
      return limited
        ? Response.json({}, { status: 403, headers: { "x-ratelimit-remaining": "0" } })
        : Response.json([
            { id: 1, suspended_at: "2026-01-01" },
            { id: 7, suspended_at: null },
          ]);
    if (path === "/app/installations/7/access_tokens") {
      grants++;
      return Response.json({
        token: "installation-token",
        expires_at: new Date(Date.now() + 3600000).toISOString(),
      });
    }
    if (path === "/users/overlord-test%5Bbot%5D") {
      if (new Headers(init?.headers).get("authorization") !== "Bearer installation-token") {
        anonymousLookups++;
        return Response.json({}, { status: 403 });
      }
      return Response.json({ id: 12345, login: "overlord-test[bot]", type: "Bot" });
    }
    throw Error("Unexpected endpoint " + path);
  }) as typeof fetch;
  try {
    const auth = new GitHubAppAuth(dir, request);
    await auth.configure(settings);
    assert.equal((await auth.gitIdentity())?.name, "overlord-test[bot]");
    assert.equal(anonymousLookups, 0);
    assert.equal(grants, 1);
    limited = true;
    await auth.configure(settings);
    await assert.rejects(
      auth.gitIdentity(),
      (error) => error instanceof GitHubAppApiError && error.status === 403 && error.rateLimited,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("GitHub manifest callback configures App without exposing PEM to browser", async () => {
  const dir = mkdtempSync(join(tmpdir(), "overlord-github-manifest-"));
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const request = (async (url: string | URL | Request) => {
    const path = new URL(String(url)).pathname;
    if (path === "/app-manifests/one-time-code/conversions") return Response.json({ id: 123, pem });
    if (path === "/app") return Response.json({ slug: "overlord-manifest-test" });
    return Response.json({}, { status: 404 });
  }) as typeof fetch;
  const store = onDatabase(join(dir, "state.db"), (db) => new AgentStore(db));
  const auth = new GitHubAppAuth(dir, request);
  const app = createOverlordServer(store, { apiToken: "admin" }, [
    createGitHubAuthIntegration(auth),
  ]);
  try {
    await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("No TCP address");
    const base = `http://127.0.0.1:${address.port}`;
    assert.equal((await fetch(`${base}/github/app/manifest`, { method: "POST" })).status, 401);
    const result = await fetch(`${base}/github/app/manifest`, {
      method: "POST",
      headers: { authorization: "Bearer admin", "content-type": "application/json" },
      body: JSON.stringify({ origin: base, name: "Overlord Test", owner: "" }),
    });
    assert.equal(result.status, 200);
    const { action, manifest } = (await result.json()) as {
      action: string;
      manifest: { redirect_url: string; default_permissions: Record<string, string> };
    };
    assert.equal(action, "https://github.com/settings/apps/new");
    assert.deepEqual(manifest.default_permissions, {
      contents: "write",
      pull_requests: "write",
      issues: "write",
      checks: "read",
      statuses: "read",
      actions: "read",
    });
    assert.equal(manifest.redirect_url.startsWith(`${base}/github/app/callback/`), true);
    const callback = await fetch(`${manifest.redirect_url}?code=one-time-code`);
    assert.equal(callback.status, 200);
    assert.equal((await callback.text()).includes(pem), false);
    assert.equal((await fetch(`${manifest.redirect_url}?code=one-time-code`)).status, 400);
    assert.equal(auth.status().configured, true);
  } finally {
    await app.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("agent leases are narrowed to requested permissions, never cached, and revocable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "overlord-lease-"));
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const bodies: string[] = [];
  const revoked: string[] = [];
  let issued = 0;
  const request = (async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    const bearer = String(new Headers(init?.headers).get("authorization")).replace("Bearer ", "");
    if (path === "/app") return Response.json({ slug: "overlord-test" });
    if (path === "/repos/acme/project/installation") return Response.json({ id: 7 });
    if (path === "/users/overlord-test%5Bbot%5D")
      return Response.json({ id: 1, login: "overlord-test[bot]", type: "Bot" });
    if (path === "/installation/token" && init?.method === "DELETE") {
      revoked.push(bearer);
      return new Response(null, { status: 204 });
    }
    if (path === "/app/installations/7/access_tokens") {
      bodies.push(String(init?.body));
      return Response.json({
        token: "token-" + ++issued,
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });
    }
    return Response.json({}, { status: 404 });
  }) as typeof fetch;
  try {
    const auth = new GitHubAppAuth(dir, request);
    await auth.configure({ appId: "123", privateKey: pem });
    bodies.length = 0;
    const repo = "https://github.com/acme/project.git";
    const read = { contents: "read" } as const;
    const a = await auth.lease(repo, { permissions: read });
    const b = await auth.lease(repo, { permissions: read });
    assert.equal(a!.token, b!.token, "operation tokens may be shared");
    assert.deepEqual(JSON.parse(bodies[0]), { repositories: ["project"], permissions: read });
    const write = { contents: "write", issues: "write" } as const;
    const first = await auth.lease(repo, { permissions: write, fresh: true });
    const second = await auth.lease(repo, { permissions: write, fresh: true });
    assert.notEqual(first!.token, second!.token, "agent tokens are never shared");
    assert.deepEqual(JSON.parse(bodies.at(-1)!).permissions, write);
    await first!.revoke!();
    assert.deepEqual(revoked, [first!.token]);
    assert.equal(a!.revoke, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
