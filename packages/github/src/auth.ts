import { EnvironmentError } from "@overlord/core/domain";
import { rateLimitedUntil, retryAfter } from "./api-failure.js";
import { createPrivateKey, createSign, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export interface GitHubAppSettings {
  appId: string;
  privateKey: string;
  /** Secret GitHub signs webhook deliveries with, when set from the console or the app's creation. */
  webhookSecret?: string;
}

/** Events Overlord needs on the app's webhook: PR feedback (ADR 0021) and issue intake. */
export const GITHUB_WEBHOOK_EVENTS = [
  "check_run",
  "issue_comment",
  "issues",
  "pull_request",
  "pull_request_review",
  "pull_request_review_comment",
] as const;

export interface GitHubWebhookState {
  /** What GitHub has for the app's webhook; null when the app is not configured. */
  hook: { url: string; contentType: string } | null;
  events: string[];
  missingEvents: string[];
  /** Page of the app's settings on GitHub, where Active and the events are changed. */
  settingsUrl: string | null;
  deliveries: {
    event: string;
    action: string | null;
    statusCode: number;
    status: string;
    deliveredAt: string;
  }[];
  error?: string;
}

export interface GitHubRepository {
  fullName: string;
  cloneUrl: string;
  defaultBranch: string;
}

interface InstallationToken {
  token: string;
  expiresAt: number;
}

export type GitHubPermissions = Readonly<Record<string, "read" | "write">>;
export interface RepositoryLease extends InstallationToken {
  gitIdentity: { name: string; email: string };
  /** Present for fresh leases: invalidates the token at GitHub. */
  revoke?: () => Promise<void>;
}

export class GitHubAppApiError extends Error {
  constructor(
    readonly status: number,
    readonly endpoint: string,
    readonly rateLimited: boolean,
    /** Epoch ms before which GitHub asks for the call not to be repeated. */
    readonly retryAt?: number,
  ) {
    super(`GitHub App API failed (${status}) at ${endpoint}`);
    this.name = "GitHubAppApiError";
  }
}

const askpass = `#!/bin/sh
case "$1" in
  *Username*) printf '%s\\n' 'x-access-token' ;;
  *) printf '%s\\n' "$GH_TOKEN" ;;
esac
`;

export function repositoryName(repository: string): { owner: string; name: string } {
  const ssh = /^git@github\.com:([^/]+\/[^/]+)$/.exec(repository);
  const url = ssh ? new URL(`https://github.com/${ssh[1]}`) : new URL(repository);
  if (
    url.hostname !== "github.com" ||
    !(
      (url.protocol === "https:" && !url.username) ||
      (url.protocol === "ssh:" && url.username === "git")
    ) ||
    url.password
  )
    throw new Error("GitHub App requires github.com repository URL");
  const parts = url.pathname
    .replace(/\.git$/, "")
    .split("/")
    .filter(Boolean);
  if (parts.length !== 2 || !parts.every((part) => /^[A-Za-z0-9_.-]+$/.test(part)))
    throw new Error("Invalid GitHub repository URL");
  return { owner: parts[0], name: parts[1] };
}

function appJwt(settings: GitHubAppSettings): string {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({ iat: now - 60, exp: now + 9 * 60, iss: settings.appId }),
  ).toString("base64url");
  const input = `${header}.${payload}`;
  const signature = createSign("RSA-SHA256").update(input).sign(settings.privateKey, "base64url");
  return `${input}.${signature}`;
}

/** Global GitHub App auth with repository-scoped installation tokens. */
export class GitHubAppAuth {
  private settings: GitHubAppSettings | null = null;
  private slug: string | null = null;
  private botIdentity: RepositoryLease["gitIdentity"] | null = null;
  private readonly tokens = new Map<string, InstallationToken>();
  private readonly installationIds = new Map<string, number>();
  private repositoryCache: { value: GitHubRepository[]; expiresAt: number } | null = null;
  private readonly settingsPath: string;
  private readonly askpassPath: string;

  constructor(
    private readonly dataDir: string,
    private readonly request: typeof fetch = fetch,
    private readonly apiBase = "https://api.github.com",
  ) {
    this.settingsPath = join(dataDir, "github-app.json");
    this.askpassPath = join(dataDir, "github-askpass.sh");
  }

  async load(): Promise<void> {
    try {
      const parsed = JSON.parse(await readFile(this.settingsPath, "utf8")) as GitHubAppSettings;
      this.validate(parsed);
      this.settings = parsed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  status(): { configured: boolean; appId: string | null; slug: string | null } {
    return {
      configured: this.settings !== null,
      appId: this.settings?.appId ?? null,
      slug: this.slug,
    };
  }

  async configure(settings: GitHubAppSettings): Promise<{ slug: string }> {
    this.validate(settings);
    // A new key for the same app keeps the webhook secret GitHub already signs with.
    if (
      !settings.webhookSecret &&
      this.settings?.appId === settings.appId &&
      this.settings.webhookSecret
    )
      settings = { ...settings, webhookSecret: this.settings.webhookSecret };
    const app = await this.getApp(settings);
    await this.save(settings);
    this.settings = settings;
    this.slug = app.slug;
    this.botIdentity = null;
    this.tokens.clear();
    this.installationIds.clear();
    this.repositoryCache = null;
    return app;
  }

  /** The webhook secret saved with the app, if any. */
  webhookSecret(): string | undefined {
    return this.settings?.webhookSecret || undefined;
  }

  /**
   * Points the app's webhook at `url` with `secret` (JSON payloads) and saves the secret with the
   * app when `save` is set. GitHub does not let an app change Active or its events by API.
   */
  async connectWebhook(url: string, secret: string, save: boolean): Promise<void> {
    if (!this.settings) throw new EnvironmentError("conflict", "GitHub App not configured");
    if (!/^https:\/\//.test(url))
      throw new EnvironmentError("policy_denied", "GitHub webhooks need an HTTPS address");
    await this.api("/app/hook/config", this.settings, {
      method: "PATCH",
      body: { url, content_type: "json", insecure_ssl: "0", secret },
    });
    if (save && this.settings.webhookSecret !== secret) {
      const settings = { ...this.settings, webhookSecret: secret };
      await this.save(settings);
      this.settings = settings;
    }
  }

  /** What GitHub reports about the app's webhook: address, events and the latest deliveries. */
  async webhookState(): Promise<GitHubWebhookState> {
    const empty: GitHubWebhookState = {
      hook: null,
      events: [],
      missingEvents: [...GITHUB_WEBHOOK_EVENTS],
      settingsUrl: null,
      deliveries: [],
    };
    if (!this.settings) return empty;
    const settings = this.settings;
    try {
      const app = await this.api<{
        slug: string;
        events?: string[];
        owner?: { login?: string; type?: string };
      }>("/app", settings);
      const events = Array.isArray(app.events)
        ? app.events.filter((e) => typeof e === "string")
        : [];
      const owner = app.owner?.login;
      const settingsUrl =
        app.owner?.type === "Organization" && owner
          ? `https://github.com/organizations/${encodeURIComponent(owner)}/settings/apps/${encodeURIComponent(app.slug)}`
          : `https://github.com/settings/apps/${encodeURIComponent(app.slug)}`;
      const state: GitHubWebhookState = {
        ...empty,
        events,
        missingEvents: GITHUB_WEBHOOK_EVENTS.filter((event) => !events.includes(event)),
        settingsUrl,
      };
      try {
        const hook = await this.api<{ url?: string; content_type?: string }>(
          "/app/hook/config",
          settings,
        );
        state.hook = { url: hook.url ?? "", contentType: hook.content_type ?? "" };
        const deliveries = await this.api<
          {
            event?: string;
            action?: string | null;
            status_code?: number;
            status?: string;
            delivered_at?: string;
          }[]
        >("/app/hook/deliveries?per_page=5", settings);
        state.deliveries = (Array.isArray(deliveries) ? deliveries : []).map((delivery) => ({
          event: String(delivery.event ?? ""),
          action: delivery.action ?? null,
          statusCode: Number(delivery.status_code ?? 0),
          status: String(delivery.status ?? ""),
          deliveredAt: String(delivery.delivered_at ?? ""),
        }));
      } catch (error) {
        // An app created without a webhook has no hook configuration yet.
        if (!(error instanceof GitHubAppApiError && error.status === 404)) throw error;
      }
      return state;
    } catch (error) {
      return { ...empty, error: error instanceof Error ? error.message : String(error) };
    }
  }

  private async save(settings: GitHubAppSettings): Promise<void> {
    const temporary = `${this.settingsPath}.${randomUUID()}.tmp`;
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    try {
      await writeFile(temporary, `${JSON.stringify(settings)}\n`, { mode: 0o600 });
      await rename(temporary, this.settingsPath);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  }

  async configureFromManifest(code: string): Promise<{ slug: string }> {
    if (!/^[A-Za-z0-9_-]+$/.test(code))
      throw new EnvironmentError("policy_denied", "Invalid GitHub manifest code");
    const response = await this.request(
      `${this.apiBase}/app-manifests/${encodeURIComponent(code)}/conversions`,
      {
        method: "POST",
        headers: {
          accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28",
        },
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!response.ok)
      throw new GitHubAppApiError(response.status, "/app-manifests/{code}/conversions", false);
    const result = (await response.json()) as {
      id?: number;
      pem?: string;
      webhook_secret?: string | null;
    };
    if (!Number.isSafeInteger(result.id) || !result.pem)
      throw new Error("GitHub App conversion returned incomplete credentials");
    return this.configure({
      appId: String(result.id),
      privateKey: result.pem,
      ...(result.webhook_secret ? { webhookSecret: result.webhook_secret } : {}),
    });
  }

  async installationUrl(): Promise<string> {
    if (!this.settings) throw new EnvironmentError("conflict", "GitHub App not configured");
    this.slug ??= (await this.getApp(this.settings)).slug;
    return `https://github.com/apps/${encodeURIComponent(this.slug)}/installations/new`;
  }

  async listRepositories(): Promise<GitHubRepository[]> {
    if (!this.settings) return [];
    if (this.repositoryCache && this.repositoryCache.expiresAt > Date.now())
      return this.repositoryCache.value;
    const found = new Map<string, GitHubRepository>();
    for (let page = 1; ; page++) {
      const installations = await this.api<{ id: number }[]>(
        `/app/installations?per_page=100&page=${page}`,
        this.settings,
      );
      for (const installation of installations) {
        if (!Number.isSafeInteger(installation.id)) continue;
        const token = (await this.installationToken(installation.id, this.settings)).token;
        for (let repoPage = 1; ; repoPage++) {
          const result = await this.api<{
            repositories: {
              full_name: string;
              clone_url: string;
              default_branch: string;
              archived?: boolean;
            }[];
          }>(`/installation/repositories?per_page=100&page=${repoPage}`, this.settings, { token });
          for (const repo of result.repositories) {
            try {
              if (repo.archived) continue;
              const { owner, name } = repositoryName(repo.clone_url);
              if (
                repo.full_name.toLowerCase() !== `${owner}/${name}`.toLowerCase() ||
                !repo.default_branch
              )
                continue;
              found.set(repo.full_name.toLowerCase(), {
                fullName: repo.full_name,
                cloneUrl: repo.clone_url,
                defaultBranch: repo.default_branch,
              });
            } catch {
              // Ignore malformed repository entries from API.
            }
          }
          if (result.repositories.length < 100) break;
        }
      }
      if (installations.length < 100) break;
    }
    const value = [...found.values()];
    this.repositoryCache = { value, expiresAt: Date.now() + 60_000 };
    return value;
  }

  async environment(repository: string): Promise<NodeJS.ProcessEnv | undefined> {
    const lease = await this.lease(repository);
    if (!lease) return;
    const { token } = lease;
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    await writeFile(this.askpassPath, askpass, { mode: 0o700 });
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GH_TOKEN: token,
      GIT_ASKPASS: this.askpassPath,
      GIT_TERMINAL_PROMPT: "0",
    };
    const count = Number(env.GIT_CONFIG_COUNT ?? 0);
    if (!Number.isSafeInteger(count) || count < 0) throw new Error("Invalid GIT_CONFIG_COUNT");
    env.GIT_CONFIG_COUNT = String(count + 3);
    env[`GIT_CONFIG_KEY_${count}`] = "url.https://github.com/.insteadOf";
    env[`GIT_CONFIG_VALUE_${count}`] = "git@github.com:";
    env[`GIT_CONFIG_KEY_${count + 1}`] = "url.https://github.com/.insteadOf";
    env[`GIT_CONFIG_VALUE_${count + 1}`] = "ssh://git@github.com/";
    env[`GIT_CONFIG_KEY_${count + 2}`] = "credential.helper";
    env[`GIT_CONFIG_VALUE_${count + 2}`] = "";
    // Git before 2.31 ignores GIT_CONFIG_COUNT. Keep SSH rewrite and disable
    // credential helpers on older installations without writing host config.
    env.GIT_CONFIG_PARAMETERS = [
      env.GIT_CONFIG_PARAMETERS,
      "'url.https://github.com/.insteadOf=git@github.com:'",
      "'url.https://github.com/.insteadOf=ssh://git@github.com/'",
      "'credential.helper='",
    ]
      .filter(Boolean)
      .join(" ");
    return env;
  }

  /**
   * Repository-scoped token. `permissions` narrows it below the App's grant; `fresh` skips the
   * shared cache and returns `revoke` so the caller can invalidate it when done.
   */
  async lease(
    repository: string,
    options: { permissions?: GitHubPermissions; fresh?: boolean } = {},
  ): Promise<RepositoryLease | null> {
    if (!this.settings) return null;
    let owner: string;
    let name: string;
    try {
      ({ owner, name } = repositoryName(repository));
    } catch {
      return null;
    }
    const key = `${owner.toLowerCase()}/${name.toLowerCase()}`;
    let installationId = this.installationIds.get(key);
    if (installationId === undefined) {
      const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/installation`;
      let installation: { id: number };
      try {
        installation = await this.api<{ id: number }>(path, this.settings);
      } catch (error) {
        if (error instanceof Error && error.message === `GitHub App API failed (404) at ${path}`)
          return null;
        throw error;
      }
      if (!Number.isSafeInteger(installation.id)) throw new Error("Invalid GitHub installation ID");
      installationId = installation.id;
      this.installationIds.set(key, installationId);
    }
    const token = await this.installationToken(
      installationId,
      this.settings,
      name,
      options.permissions,
      options.fresh,
    );
    return {
      ...token,
      gitIdentity: (await this.gitIdentity(token.token))!,
      ...(options.fresh ? { revoke: () => this.revoke(token.token) } : {}),
    };
  }

  /** A file as it is on the repository's default branch, or null when there is none. */
  async defaultBranchFile(repository: string, path: string, token: string): Promise<string | null> {
    if (!this.settings) return null;
    const { owner, name } = repositoryName(repository);
    let file: { type?: string; encoding?: string; content?: string };
    try {
      file = await this.api(
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/contents/${encodeURIComponent(path)}`,
        this.settings,
        { token },
      );
    } catch (error) {
      if (error instanceof GitHubAppApiError && error.status === 404) return null;
      throw error;
    }
    if (file.type !== "file") return null;
    // GitHub leaves the content out of files over 1 MB.
    if (file.encoding !== "base64") throw new Error("File too large to read");
    return Buffer.from(file.content ?? "", "base64").toString("utf8");
  }

  /** Bot display identity only. Lookup is authenticated; installation tokens never enter agent environment. */
  async gitIdentity(token?: string): Promise<RepositoryLease["gitIdentity"] | null> {
    if (!this.settings) return null;
    this.slug ??= (await this.getApp(this.settings)).slug;
    if (!this.botIdentity) {
      if (!token) {
        for (let page = 1; !token; page++) {
          const installations = await this.api<{ id: number; suspended_at?: string | null }[]>(
            `/app/installations?per_page=100&page=${page}`,
            this.settings,
          );
          if (!Array.isArray(installations))
            throw new Error("Invalid GitHub App installation response");
          const active = installations.find(
            (installation) =>
              Number.isSafeInteger(installation.id) &&
              installation.id > 0 &&
              !installation.suspended_at,
          );
          if (active) token = (await this.installationToken(active.id, this.settings)).token;
          else if (installations.length < 100)
            throw new Error("GitHub App has no active installation for bot identity");
        }
      }
      const login = `${this.slug}[bot]`;
      const bot = await this.api<{ id: number; login: string; type: string }>(
        `/users/${encodeURIComponent(login)}`,
        this.settings,
        { token },
      );
      if (!Number.isSafeInteger(bot.id) || bot.id <= 0 || bot.login !== login || bot.type !== "Bot")
        throw new Error("Invalid GitHub App bot identity");
      this.botIdentity = {
        name: login,
        email: `${bot.id}+${login}@users.noreply.github.com`,
      };
    }
    return { ...this.botIdentity };
  }

  private validate(settings: GitHubAppSettings): void {
    if (!settings || !/^[1-9]\d*$/.test(settings.appId))
      throw new EnvironmentError("policy_denied", "Invalid GitHub App ID");
    if (typeof settings.privateKey !== "string")
      throw new EnvironmentError("policy_denied", "GitHub private key required");
    if (settings.webhookSecret !== undefined && typeof settings.webhookSecret !== "string")
      throw new EnvironmentError("policy_denied", "Invalid GitHub webhook secret");
    let key;
    try {
      key = createPrivateKey(settings.privateKey);
    } catch {
      throw new EnvironmentError("policy_denied", "GitHub private key is not a readable PEM key");
    }
    if (key.asymmetricKeyType !== "rsa")
      throw new EnvironmentError("policy_denied", "GitHub App requires RSA private key");
  }

  private async getApp(settings: GitHubAppSettings): Promise<{ slug: string }> {
    const app = await this.api<{ slug: string }>("/app", settings);
    if (typeof app.slug !== "string" || !app.slug) throw new Error("GitHub App slug missing");
    return app;
  }

  private async installationToken(
    id: number,
    settings: GitHubAppSettings,
    repository?: string,
    permissions?: GitHubPermissions,
    fresh = false,
  ): Promise<InstallationToken> {
    const cacheKey = `${id}:${repository?.toLowerCase() ?? "*"}:${JSON.stringify(permissions ?? null)}`;
    const cached = fresh ? undefined : this.tokens.get(cacheKey);
    if (cached && cached.expiresAt > Date.now() + 5 * 60_000) return cached;
    const result = await this.api<{ token: string; expires_at: string }>(
      `/app/installations/${id}/access_tokens`,
      settings,
      {
        method: "POST",
        body:
          repository || permissions
            ? {
                ...(repository ? { repositories: [repository] } : {}),
                ...(permissions ? { permissions } : {}),
              }
            : undefined,
      },
    );
    const expiresAt = Date.parse(result.expires_at);
    if (!result.token || !Number.isFinite(expiresAt) || expiresAt <= Date.now())
      throw new Error("Invalid GitHub installation token response");
    const token = { token: result.token, expiresAt };
    if (!fresh) this.tokens.set(cacheKey, token);
    return token;
  }

  /** Best effort: an expired or already revoked token is not an error. */
  async revoke(token: string): Promise<void> {
    try {
      await this.request(`${this.apiBase}/installation/token`, {
        method: "DELETE",
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28",
        },
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      // Token still expires on its own within the hour.
    }
  }

  private async api<T>(
    path: string,
    settings: GitHubAppSettings,
    { method = "GET", token, body }: { method?: string; token?: string; body?: object } = {},
  ): Promise<T> {
    const response = await this.request(`${this.apiBase}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token ?? appJwt(settings)}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      const limitedUntil = await rateLimitedUntil(response);
      const retryAt = limitedUntil ?? (response.status >= 500 ? retryAfter(response) : undefined);
      throw new GitHubAppApiError(response.status, path, limitedUntil !== null, retryAt);
    }
    return (await response.json()) as T;
  }
}
