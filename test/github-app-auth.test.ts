import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync, createVerify } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createGitHubAuthIntegration, GitHubAppAuth, GitHubAppApiError } from "@overlord/github";
import { createOverlordServer } from "../src/http/server.js";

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
    if (path === "/app-manifests/one-time-code/conversions")
      return Response.json({ id: 123, pem, webhook_secret: "made-by-github" });
    if (path === "/app") return Response.json({ slug: "overlord-manifest-test" });
    return Response.json({}, { status: 404 });
  }) as typeof fetch;
  const auth = new GitHubAppAuth(dir, request);
  const app = createOverlordServer({ apiToken: "admin" }, [createGitHubAuthIntegration(auth)]);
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
      manifest: {
        redirect_url: string;
        default_permissions: Record<string, string>;
        hook_attributes: { active: boolean };
        default_events: string[];
      };
    };
    assert.equal(action, "https://github.com/settings/apps/new");
    assert.equal(manifest.hook_attributes.active, false, "a loopback origin cannot get webhooks");
    assert.deepEqual(manifest.default_events, []);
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
    assert.equal((await fetch(`${manifest.redirect_url}?code=one-time-code`)).status, 422);
    assert.equal(auth.status().configured, true);
    assert.equal(auth.webhookSecret(), "made-by-github", "the app's webhook secret is kept");
  } finally {
    await app.close();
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

test("the console sets up the app's webhook on GitHub once, keeps the secret, and reports what is missing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "overlord-github-webhook-"));
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const patches: Record<string, string>[] = [];
  let hook: { url: string; content_type: string } | null = null;
  const request = (async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    if (path === "/app")
      return Response.json({
        slug: "overlord-test",
        events: ["issues", "check_run"],
        owner: { login: "acme", type: "Organization" },
      });
    if (path === "/app/hook/config" && init?.method === "PATCH") {
      const body = JSON.parse(String(init.body)) as Record<string, string>;
      patches.push(body);
      hook = { url: body.url, content_type: body.content_type };
      return Response.json(hook);
    }
    if (path === "/app/hook/config")
      return hook ? Response.json(hook) : Response.json({}, { status: 404 });
    if (path === "/app/hook/deliveries")
      return Response.json([
        {
          event: "check_run",
          action: "completed",
          status_code: 200,
          status: "OK",
          delivered_at: "2026-12-30T10:00:00Z",
        },
      ]);
    return Response.json({}, { status: 404 });
  }) as typeof fetch;
  const auth = new GitHubAppAuth(dir, request);
  await auth.configure({ appId: "123", privateKey: pem });
  const app = createOverlordServer({ apiToken: "admin" }, [createGitHubAuthIntegration(auth)]);
  try {
    await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("No TCP address");
    const base = `http://127.0.0.1:${address.port}`;
    const headers = { authorization: "Bearer admin", "content-type": "application/json" };
    const origin = encodeURIComponent("https://overlord.example.com/");
    const before = await (
      await fetch(`${base}/github/app/webhook?origin=${origin}`, { headers })
    ).json();
    assert.equal(before.secret, null);
    assert.equal(before.hook, null);
    assert.equal(before.expectedUrl, "https://overlord.example.com/github/webhook");
    assert.deepEqual(before.missingEvents, [
      "issue_comment",
      "pull_request",
      "pull_request_review",
      "pull_request_review_comment",
    ]);
    assert.equal(
      before.settingsUrl,
      "https://github.com/organizations/acme/settings/apps/overlord-test",
    );

    const connect = () =>
      fetch(`${base}/github/app/webhook`, {
        method: "POST",
        headers,
        body: JSON.stringify({ origin: "https://overlord.example.com/" }),
      });
    assert.equal((await connect()).status, 200);
    assert.equal((await connect()).status, 200);
    assert.equal(patches.length, 2);
    assert.equal(patches[0].url, "https://overlord.example.com/github/webhook");
    assert.equal(patches[0].content_type, "json");
    assert.match(patches[0].secret, /^[0-9a-f]{64}$/);
    assert.equal(patches[1].secret, patches[0].secret, "the secret is made once, then reused");
    assert.equal(auth.webhookSecret(), patches[0].secret);

    const reloaded = new GitHubAppAuth(dir, request);
    await reloaded.load();
    assert.equal(reloaded.webhookSecret(), patches[0].secret, "the secret survives a restart");
    await reloaded.configure({ appId: "123", privateKey: pem });
    assert.equal(reloaded.webhookSecret(), patches[0].secret, "a new key keeps the secret");

    const after = await (
      await fetch(`${base}/github/app/webhook?origin=${origin}`, { headers })
    ).json();
    assert.equal(after.secret, "console");
    assert.equal(after.hook.url, "https://overlord.example.com/github/webhook");
    assert.equal(after.deliveries[0].event, "check_run");
    assert.equal(after.deliveries[0].statusCode, 200);
    assert.equal(JSON.stringify(after).includes(patches[0].secret), false, "never sent back");
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("GITHUB_WEBHOOK_SECRET wins: the console sets it on GitHub without saving it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "overlord-github-webhook-env-"));
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const patches: Record<string, string>[] = [];
  const request = (async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    if (path === "/app") return Response.json({ slug: "overlord-test" });
    if (path === "/app/hook/config" && init?.method === "PATCH") {
      patches.push(JSON.parse(String(init.body)));
      return Response.json({});
    }
    return Response.json({}, { status: 404 });
  }) as typeof fetch;
  const auth = new GitHubAppAuth(dir, request);
  await auth.configure({ appId: "123", privateKey: pem });
  const app = createOverlordServer({ apiToken: "admin" }, [
    createGitHubAuthIntegration(
      auth,
      () => [],
      () => "from-env",
    ),
  ]);
  try {
    await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("No TCP address");
    const response = await fetch(`http://127.0.0.1:${address.port}/github/app/webhook`, {
      method: "POST",
      headers: { authorization: "Bearer admin", "content-type": "application/json" },
      body: JSON.stringify({ origin: "https://overlord.example.com/" }),
    });
    assert.equal(response.status, 200);
    assert.equal(patches[0].secret, "from-env");
    assert.equal(auth.webhookSecret(), undefined);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an app created over HTTPS gets an active webhook with the events Overlord needs", async () => {
  const auth = new GitHubAppAuth(mkdtempSync(join(tmpdir(), "overlord-github-manifest-https-")));
  const app = createOverlordServer({ apiToken: "admin" }, [createGitHubAuthIntegration(auth)]);
  try {
    await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("No TCP address");
    const { manifest } = (await (
      await fetch(`http://127.0.0.1:${address.port}/github/app/manifest`, {
        method: "POST",
        headers: { authorization: "Bearer admin", "content-type": "application/json" },
        body: JSON.stringify({ origin: "https://overlord.example.com/" }),
      })
    ).json()) as {
      manifest: { hook_attributes: { url: string; active: boolean }; default_events: string[] };
    };
    assert.deepEqual(manifest.hook_attributes, {
      url: "https://overlord.example.com/github/webhook",
      active: true,
    });
    assert.deepEqual(manifest.default_events, [
      "check_run",
      "issue_comment",
      "issues",
      "pull_request",
      "pull_request_review",
      "pull_request_review_comment",
    ]);
  } finally {
    await app.close();
  }
});
