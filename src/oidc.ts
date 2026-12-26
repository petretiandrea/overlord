import { randomBytes } from "node:crypto";
import express, { type Request, type Response, type Router } from "express";
import * as client from "openid-client";

/** OpenID Connect sign-in for the console (ADR 0024). The admin token keeps working beside it. */
export interface OidcOptions {
  issuer: string;
  clientId: string;
  /** Absent for a public client (PKCE only). */
  clientSecret?: string;
  /** Public address of `/auth/callback`, as registered at the provider. */
  redirectUrl: string;
  scopes: string;
  groupsClaim: string;
  allowedEmails: string[];
  allowedGroups: string[];
}

const loopback = (url: URL) => ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
const list = (value: string | undefined) =>
  (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);

/** Reads `OVERLORD_OIDC_*`. Undefined when OIDC is not configured; throws when it is half done. */
export function oidcFromEnv(env: Record<string, string | undefined>): OidcOptions | undefined {
  const value = (name: string) => env[`OVERLORD_OIDC_${name}`]?.trim() || undefined;
  const issuer = value("ISSUER");
  const clientId = value("CLIENT_ID");
  const redirectUrl = value("REDIRECT_URL");
  const clientSecret = value("CLIENT_SECRET");
  if (!issuer && !clientId && !redirectUrl && !clientSecret) return undefined;
  if (!issuer || !clientId || !redirectUrl)
    throw new Error("OIDC needs OVERLORD_OIDC_ISSUER, _CLIENT_ID and _REDIRECT_URL");
  for (const [name, address] of [
    ["ISSUER", issuer],
    ["REDIRECT_URL", redirectUrl],
  ] as const) {
    const url = new URL(address);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback(url)))
      throw new Error(`OVERLORD_OIDC_${name} must use https`);
  }
  if (new URL(redirectUrl).pathname !== "/auth/callback")
    throw new Error("OVERLORD_OIDC_REDIRECT_URL must end with /auth/callback");
  const allowedEmails = list(value("ALLOWED_EMAILS")).map((email) => email.toLowerCase());
  const allowedGroups = list(value("ALLOWED_GROUPS"));
  // Every signed-in user is an administrator: never let "anyone the provider knows" be the default.
  if (!allowedEmails.length && !allowedGroups.length)
    throw new Error("OIDC needs OVERLORD_OIDC_ALLOWED_EMAILS or _ALLOWED_GROUPS");
  return {
    issuer,
    clientId,
    ...(clientSecret ? { clientSecret } : {}),
    redirectUrl,
    scopes: value("SCOPES") ?? "openid profile email groups",
    groupsClaim: value("GROUPS_CLAIM") ?? "groups",
    allowedEmails,
    allowedGroups,
  };
}

const LOGIN_TTL = 10 * 60_000;
const SESSION_TTL = 12 * 60 * 60_000;
const MAX_ENTRIES = 1000;
/** Console pages only, so the sign-in cannot be used to redirect elsewhere. */
const returnPath = /^\/(app\/[a-z-]+)?(\?[A-Za-z0-9_=&%.-]*)?$/;

/** In memory on purpose: one controller replica, and a restart signs everyone out. */
class Expiring<T> {
  private readonly entries = new Map<string, { value: T; expires: number }>();
  constructor(private readonly ttl: number) {}
  add(value: T): string {
    for (const [key, entry] of this.entries)
      if (entry.expires <= Date.now() || this.entries.size >= MAX_ENTRIES) this.entries.delete(key);
    const key = randomBytes(32).toString("base64url");
    this.entries.set(key, { value, expires: Date.now() + this.ttl });
    return key;
  }
  get(key: string | undefined): T | undefined {
    const entry = key === undefined ? undefined : this.entries.get(key);
    return entry && entry.expires > Date.now() ? entry.value : undefined;
  }
  delete(key: string | undefined) {
    if (key !== undefined) this.entries.delete(key);
  }
}

export function createOidcAuth(options: OidcOptions) {
  const redirect = new URL(options.redirectUrl);
  const secure = redirect.protocol === "https:";
  // `__Host-` stops sibling subdomains from planting these cookies.
  const sessionCookie = `${secure ? "__Host-" : ""}overlord_session`;
  const loginCookie = `${secure ? "__Host-" : ""}overlord_login`;
  const cookieOptions = { httpOnly: true, secure, sameSite: "lax", path: "/" } as const;
  const logins = new Expiring<{
    state: string;
    nonce: string;
    verifier: string;
    returnTo: string;
  }>(LOGIN_TTL);
  const sessions = new Expiring<{ subject: string }>(SESSION_TTL);

  const cookie = (req: Request, name: string) =>
    req.headers.cookie
      ?.split(";")
      .map((part) => part.trim())
      .find((part) => part.startsWith(`${name}=`))
      ?.slice(name.length + 1);

  // Discovered at the first sign-in: a provider that is down must not stop the controller.
  let discovered: Promise<client.Configuration> | undefined;
  const provider = () =>
    (discovered ??= client
      .discovery(
        new URL(options.issuer),
        options.clientId,
        undefined,
        options.clientSecret ? client.ClientSecretBasic(options.clientSecret) : client.None(),
        new URL(options.issuer).protocol === "http:"
          ? { execute: [client.allowInsecureRequests] }
          : undefined,
      )
      .catch((error: unknown) => {
        discovered = undefined;
        throw error;
      }));

  const allowed = (claims: Record<string, unknown>) => {
    const { email, email_verified: verified } = claims;
    if (
      typeof email === "string" &&
      verified === true &&
      options.allowedEmails.includes(email.toLowerCase())
    )
      return true;
    const groups = claims[options.groupsClaim];
    return (
      Array.isArray(groups) && groups.some((group) => options.allowedGroups.includes(String(group)))
    );
  };

  const fail = (res: Response, reason: "denied" | "failed", detail: unknown) => {
    console.error(
      `OIDC sign-in ${reason}:`,
      detail instanceof Error ? detail.message : String(detail),
    );
    res.redirect(303, `/?login_error=${reason}`);
  };

  const router: Router = express.Router();
  router.get("/auth/login", async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      const config = await provider();
      const requested = String(req.query.returnTo ?? "/");
      const login = {
        state: client.randomState(),
        nonce: client.randomNonce(),
        verifier: client.randomPKCECodeVerifier(),
        returnTo: returnPath.test(requested) ? requested : "/",
      };
      const url = client.buildAuthorizationUrl(config, {
        redirect_uri: options.redirectUrl,
        scope: options.scopes,
        state: login.state,
        nonce: login.nonce,
        code_challenge: await client.calculatePKCECodeChallenge(login.verifier),
        code_challenge_method: "S256",
      });
      res.cookie(loginCookie, logins.add(login), { ...cookieOptions, maxAge: LOGIN_TTL });
      res.redirect(303, url.href);
    } catch (error) {
      fail(res, "failed", error);
    }
  });
  router.get("/auth/callback", async (req, res) => {
    res.set("Cache-Control", "no-store");
    const id = cookie(req, loginCookie);
    const login = logins.get(id);
    logins.delete(id);
    res.clearCookie(loginCookie, cookieOptions);
    if (!login) {
      fail(res, "failed", "no pending sign-in for this browser");
      return;
    }
    try {
      const config = await provider();
      // Built from the configured address: proxy headers are never trusted.
      const current = new URL(options.redirectUrl);
      current.search = new URL(req.originalUrl, redirect).search;
      const tokens = await client.authorizationCodeGrant(config, current, {
        expectedState: login.state,
        expectedNonce: login.nonce,
        pkceCodeVerifier: login.verifier,
        idTokenExpected: true,
      });
      const idToken = tokens.claims()!;
      // Some providers (Authelia among them) send email and groups only from UserInfo.
      const userInfo = config.serverMetadata().userinfo_endpoint
        ? await client.fetchUserInfo(config, tokens.access_token, idToken.sub)
        : {};
      if (!allowed({ ...idToken, ...userInfo })) {
        fail(res, "denied", `subject ${idToken.sub} is not in the allowlist`);
        return;
      }
      sessions.delete(cookie(req, sessionCookie));
      res.cookie(sessionCookie, sessions.add({ subject: idToken.sub }), {
        ...cookieOptions,
        maxAge: SESSION_TTL,
      });
      res.redirect(303, login.returnTo);
    } catch (error) {
      fail(res, "failed", error);
    }
  });

  /** Browsers send Origin on every write: this blocks requests forged from another site. */
  const sameOrigin = (req: Request) =>
    req.method === "GET" || req.method === "HEAD" || req.headers.origin === redirect.origin;

  router.post("/auth/logout", (req, res) => {
    if (!sameOrigin(req)) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }
    sessions.delete(cookie(req, sessionCookie));
    res.clearCookie(sessionCookie, cookieOptions);
    res.json({ signedOut: true });
  });

  return {
    router,
    sameOrigin,
    hasSession: (req: Request) => sessions.get(cookie(req, sessionCookie)) !== undefined,
  };
}
