import type { DeliveryVerification, ExternalActionPublisher } from "@overlord/core/application";
import { ExecutionFailure, type ExternalAction } from "@overlord/core/domain";

interface PullRequest {
  number: number;
  html_url: string;
  body: string | null;
  state: string;
  head: { ref: string };
  base: { ref: string };
}

/** GitHub API mechanism, independent from trigger routing and compute/runtime implementations. */
export class GitHubPullRequestPublisher implements ExternalActionPublisher {
  readonly deliveryGuarantee = "idempotent" as const;
  constructor(
    private readonly credential: (repository: string) => Promise<string>,
    private readonly request: typeof fetch = fetch,
  ) {}
  supports(kind: string) {
    return kind === "pull_request.ensure";
  }
  /** Read-only: is the pull request for this action already on GitHub and owned by this Work? */
  async verify(action: ExternalAction, signal: AbortSignal): Promise<DeliveryVerification> {
    if (!this.supports(action.kind)) return { state: "unknown" };
    const { repository, head, base } = action.attributes;
    let url: URL;
    try {
      url = new URL(repository);
    } catch {
      return { state: "unknown" };
    }
    const match = url.pathname.match(/^\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/);
    if (url.protocol !== "https:" || url.hostname !== "github.com" || !match || !head || !base)
      return { state: "unknown" };
    const [, owner, name] = match;
    const query = new URLSearchParams({
      state: "all",
      head: `${owner}:${head}`,
      base,
      per_page: "100",
    });
    const response = await this.request(
      `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls?${query}`,
      {
        signal,
        headers: {
          Authorization: `Bearer ${await this.credential(repository)}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
      },
    );
    if (!response.ok) return { state: "unknown" };
    const entries = (await response.json()) as PullRequest[];
    if (!Array.isArray(entries)) return { state: "unknown" };
    const existing = entries.find((entry) => entry.head.ref === head && entry.base.ref === base);
    if (!existing) return { state: "absent" };
    const owned = existing.body?.includes(`<!-- overlord-work:${action.workId} -->`);
    const usable =
      existing.state === "open" ||
      existing.body?.includes(`<!-- overlord-action:${action.idempotencyKey} -->`);
    if (
      !owned ||
      !usable ||
      !Number.isSafeInteger(existing.number) ||
      !existing.html_url?.startsWith(`https://github.com/${owner}/${name}/pull/`)
    )
      return { state: "unknown" };
    return {
      state: "delivered",
      receipt: { externalId: String(existing.number), url: existing.html_url },
    };
  }
  async publish(
    action: ExternalAction,
    signal: AbortSignal,
  ): Promise<{ externalId: string; url: string }> {
    signal.throwIfAborted();
    if (!this.supports(action.kind))
      throw new ExecutionFailure("unsupported_capability", "GitHub action unsupported");
    const { repository, head, base, title, body } = action.attributes;
    let url: URL;
    try {
      url = new URL(repository);
    } catch {
      throw new ExecutionFailure("policy_denied", "Explicit GitHub HTTPS repository required");
    }
    const match = url.pathname.match(/^\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/);
    if (
      url.protocol !== "https:" ||
      url.hostname !== "github.com" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !match ||
      action.target.id !== repository ||
      !head ||
      !base ||
      !title ||
      typeof body !== "string"
    )
      throw new ExecutionFailure("policy_denied", "GitHub action repository/branch scope invalid");
    const [, owner, name] = match;
    const token = await this.credential(repository);
    const endpoint = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls`;
    const headers = {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json",
    };
    const marker = `<!-- overlord-work:${action.workId} -->`;
    const actionMarker = `<!-- overlord-action:${action.idempotencyKey} -->`;
    const find = async () => {
      const query = new URLSearchParams({
        state: "all",
        head: `${owner}:${head}`,
        base,
        per_page: "100",
      });
      const response = await this.request(`${endpoint}?${query}`, { headers, signal });
      if (!response.ok)
        throw new ExecutionFailure(
          response.status === 401 || response.status === 403 ? "policy_denied" : "infrastructure",
          "GitHub pull request lookup failed",
        );
      const entries = (await response.json()) as PullRequest[];
      if (!Array.isArray(entries))
        throw new ExecutionFailure("infrastructure", "Invalid GitHub pull request response");
      const existing = entries.find((entry) => entry.head.ref === head && entry.base.ref === base);
      if (!existing) return null;
      if (!existing.body?.includes(marker))
        throw new ExecutionFailure(
          "policy_denied",
          "Existing pull request is not owned by this Work",
        );
      if (existing.state !== "open" && !existing.body.includes(actionMarker))
        throw new ExecutionFailure(
          "policy_denied",
          "Existing managed pull request is closed; explicit intervention required",
        );
      return existing;
    };
    const receipt = (pullRequest: PullRequest) => {
      if (
        !Number.isSafeInteger(pullRequest.number) ||
        !pullRequest.html_url?.startsWith(`https://github.com/${owner}/${name}/pull/`)
      )
        throw new ExecutionFailure(
          "infrastructure",
          "GitHub result does not contain a valid pull request receipt",
        );
      return { externalId: String(pullRequest.number), url: pullRequest.html_url };
    };
    const existing = await find();
    if (existing) return receipt(existing);
    try {
      const response = await this.request(endpoint, {
        method: "POST",
        headers,
        signal,
        body: JSON.stringify({ head, base, title, body: `${body}\n\n${marker}\n${actionMarker}` }),
      });
      if (!response.ok) {
        if (response.status === 422) {
          const duplicate = await find();
          if (duplicate) return receipt(duplicate);
        }
        throw new ExecutionFailure(
          response.status === 401 || response.status === 403 ? "policy_denied" : "infrastructure",
          "GitHub pull request creation failed",
        );
      }
      return receipt((await response.json()) as PullRequest);
    } catch (error) {
      if (error instanceof ExecutionFailure) throw error;
      // Retry starts with a server lookup; never blindly repeats a possibly committed write.
      throw new ExecutionFailure(
        "infrastructure",
        "GitHub delivery outcome pending idempotent lookup",
        true,
      );
    }
  }
}
