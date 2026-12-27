import { onDatabase } from "./fixtures/sqlite.js";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentStore } from "@overlord/core";
import { oidcFromEnv, type OidcOptions } from "../src/oidc.js";
import { createOverlordServer } from "../src/server.js";

const listen = async (server: Server) => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No TCP address");
  return `http://127.0.0.1:${address.port}`;
};
const base64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

/** A provider on loopback: discovery, token (checks secret and PKCE) and UserInfo. */
async function fakeProvider() {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const state = {
    userInfo: {} as Record<string, unknown>,
    nonce: "",
    challenge: "",
    issuer: "",
  };
  const server = createServer(async (req, res) => {
    const reply = (body: unknown, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.url === "/.well-known/openid-configuration")
      return reply({
        issuer: state.issuer,
        authorization_endpoint: `${state.issuer}/authorize`,
        token_endpoint: `${state.issuer}/token`,
        userinfo_endpoint: `${state.issuer}/userinfo`,
        jwks_uri: `${state.issuer}/jwks`,
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"],
      });
    if (req.url === "/jwks") return reply({ keys: [publicKey.export({ format: "jwk" })] });
    if (req.url === "/userinfo") return reply({ sub: "user-1", ...state.userInfo });
    let body = "";
    for await (const chunk of req) body += String(chunk);
    const form = new URLSearchParams(body);
    const challenge = createHash("sha256")
      .update(form.get("code_verifier") ?? "")
      .digest("base64url");
    const basic = `Basic ${Buffer.from("overlord:secret").toString("base64")}`;
    if (req.headers.authorization !== basic || challenge !== state.challenge)
      return reply({ error: "invalid_grant" }, 400);
    const now = Math.floor(Date.now() / 1000);
    const unsigned = `${base64({ alg: "RS256" })}.${base64({
      iss: state.issuer,
      aud: "overlord",
      sub: "user-1",
      nonce: state.nonce,
      iat: now,
      exp: now + 300,
    })}`;
    const signature = sign("sha256", Buffer.from(unsigned), privateKey).toString("base64url");
    reply({ access_token: "access", token_type: "bearer", id_token: `${unsigned}.${signature}` });
  });
  state.issuer = await listen(server);
  return { state, server };
}

async function fixture(overrides: Partial<OidcOptions> = {}) {
  const provider = await fakeProvider();
  const dir = mkdtempSync(join(tmpdir(), "overlord-oidc-"));
  const store = onDatabase(join(dir, "state.db"), (db) => new AgentStore(db));
  // The redirect URL is what a browser would use; the test maps it onto the random port.
  const redirectUrl = "http://localhost:3000/auth/callback";
  const app = createOverlordServer(store, {
    apiToken: "admin",
    oidc: {
      issuer: provider.state.issuer,
      clientId: "overlord",
      clientSecret: "secret",
      redirectUrl,
      scopes: "openid email groups",
      groupsClaim: "groups",
      allowedEmails: ["owner@example.com"],
      allowedGroups: ["admins"],
      ...overrides,
    },
  });
  const base = await listen(app.server);
  const get = (path: string, cookie = "", init: RequestInit = {}) =>
    fetch(base + path, {
      redirect: "manual",
      ...init,
      headers: { ...(cookie ? { cookie } : {}), ...init.headers },
    });
  const pair = (response: Response, name: string) =>
    response.headers
      .getSetCookie()
      .map((value) => value.split(";")[0]!)
      .find((value) => value.startsWith(`${name}=`) && value.length > name.length + 1) ?? "";
  /** Runs the whole round trip and returns the callback response. */
  const signIn = async (returnTo = "/app/agents", tamper: Record<string, string> = {}) => {
    const login = await get(`/auth/login?returnTo=${encodeURIComponent(returnTo)}`);
    const authorize = new URL(login.headers.get("location")!);
    provider.state.nonce = authorize.searchParams.get("nonce")!;
    provider.state.challenge = authorize.searchParams.get("code_challenge")!;
    assert.equal(authorize.searchParams.get("redirect_uri"), redirectUrl);
    const query = new URLSearchParams({
      code: "code",
      state: authorize.searchParams.get("state")!,
      ...tamper,
    });
    const callback = await get(`/auth/callback?${query}`, pair(login, "overlord_login"));
    return { callback, session: pair(callback, "overlord_session") };
  };
  const close = async () => {
    await app.close();
    provider.server.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { provider: provider.state, get, signIn, close };
}

test("OIDC sign-in opens a session that authenticates the API until sign-out", async () => {
  const f = await fixture();
  try {
    f.provider.userInfo = { groups: ["admins"] };
    assert.deepEqual(await (await f.get("/auth/config")).json(), { oidc: true });
    assert.equal((await f.get("/agents")).status, 401);

    const { callback, session } = await f.signIn();
    assert.equal(callback.headers.get("location"), "/app/agents");
    assert.match(callback.headers.getSetCookie().join("\n"), /HttpOnly; SameSite=Lax/);
    assert.equal((await f.get("/agents", session)).status, 200);

    // Cookie-authenticated writes must come from the console's own origin.
    const post = (origin?: string) =>
      f.get("/agents", session, {
        method: "POST",
        headers: { "content-type": "application/json", ...(origin ? { origin } : {}) },
        body: JSON.stringify({ name: "a" }),
      });
    assert.equal((await post()).status, 403);
    assert.equal((await post("https://evil.example")).status, 403);
    assert.equal((await post("http://localhost:3000")).status, 201);

    const logout = await f.get("/auth/logout", session, {
      method: "POST",
      headers: { origin: "http://localhost:3000" },
    });
    assert.equal(logout.status, 200);
    assert.equal((await f.get("/agents", session)).status, 401);
    const bearer = { headers: { authorization: "Bearer admin" } };
    assert.equal((await f.get("/agents", "", bearer)).status, 200);
  } finally {
    await f.close();
  }
});

test("OIDC sign-in admits only allowed accounts", async () => {
  const f = await fixture();
  try {
    for (const userInfo of [
      {},
      { groups: ["others"] },
      { email: "owner@example.com" },
      { email: "owner@example.com", email_verified: false },
    ]) {
      f.provider.userInfo = userInfo;
      const { callback, session } = await f.signIn();
      assert.equal(callback.headers.get("location"), "/?login_error=denied");
      assert.equal(session, "");
    }
    f.provider.userInfo = { email: "Owner@example.com", email_verified: true };
    assert.ok((await f.signIn()).session);
  } finally {
    await f.close();
  }
});

test("OIDC callback rejects a foreign state and never redirects off the console", async () => {
  const f = await fixture();
  try {
    f.provider.userInfo = { groups: ["admins"] };
    const forged = await f.signIn("/app/agents", { state: "forged" });
    assert.equal(forged.callback.headers.get("location"), "/?login_error=failed");
    assert.equal(forged.session, "");

    const orphan = await f.get("/auth/callback?code=code&state=x");
    assert.equal(orphan.headers.get("location"), "/?login_error=failed");

    for (const target of ["https://evil.example", "//evil.example", "/\\evil.example"])
      assert.equal((await f.signIn(target)).callback.headers.get("location"), "/");
  } finally {
    await f.close();
  }
});

test("without OIDC there are no sign-in routes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "overlord-oidc-"));
  const store = onDatabase(join(dir, "state.db"), (db) => new AgentStore(db));
  const app = createOverlordServer(store, { apiToken: "admin" });
  try {
    const base = await listen(app.server);
    assert.deepEqual(await (await fetch(`${base}/auth/config`)).json(), { oidc: false });
    assert.equal((await fetch(`${base}/auth/login`)).status, 401);
  } finally {
    await app.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("OIDC settings come from the environment and must be complete", () => {
  const env = {
    OVERLORD_OIDC_ISSUER: "https://auth.example.com",
    OVERLORD_OIDC_CLIENT_ID: "overlord",
    OVERLORD_OIDC_REDIRECT_URL: "https://overlord.example.com/auth/callback",
    OVERLORD_OIDC_ALLOWED_GROUPS: "admins, ops",
  };
  assert.equal(oidcFromEnv({}), undefined);
  // Compose passes unset variables as empty strings.
  assert.equal(oidcFromEnv({ OVERLORD_OIDC_ISSUER: "" }), undefined);
  assert.deepEqual(oidcFromEnv(env)?.allowedGroups, ["admins", "ops"]);
  const rejected: [Record<string, string>, RegExp][] = [
    [{ OVERLORD_OIDC_CLIENT_ID: "" }, /needs OVERLORD_OIDC_ISSUER/],
    [{ OVERLORD_OIDC_ALLOWED_GROUPS: " " }, /ALLOWED_EMAILS or _ALLOWED_GROUPS/],
    [{ OVERLORD_OIDC_ISSUER: "http://auth.example.com" }, /must use https/],
    [{ OVERLORD_OIDC_REDIRECT_URL: "https://overlord.example.com/cb" }, /auth\/callback/],
  ];
  for (const [change, message] of rejected)
    assert.throws(() => oidcFromEnv({ ...env, ...change }), message);
});
