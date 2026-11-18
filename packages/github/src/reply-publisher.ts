import type { DeliveryVerification, ExternalActionPublisher } from "@overlord/core/application";
import { ExecutionFailure, type ExternalAction } from "@overlord/core/domain";

interface Comment {
  id: number;
  body?: string | null;
  html_url?: string;
}

const parse = (action: ExternalAction) => {
  const match = /^([A-Za-z0-9_][\w.-]*)\/([A-Za-z0-9_][\w.-]*)#(\d{1,9})$/.exec(action.target.id);
  if (!match || action.target.provider !== "github" || action.target.type !== "issue")
    throw new ExecutionFailure("policy_denied", "GitHub issue target invalid");
  return { owner: match[1], name: match[2], number: Number(match[3]) };
};

/**
 * Posts the Work's final result as a comment on the issue or pull request that started it.
 * Idempotent: a hidden marker carries the action key, so a retry finds the comment instead of
 * writing a second one.
 */
export class GitHubIssueReplyPublisher implements ExternalActionPublisher {
  readonly deliveryGuarantee = "idempotent" as const;
  constructor(
    /** Token for the repository (`owner/name`), issued by the caller's credential policy. */
    private readonly credential: (repository: string) => Promise<string>,
    private readonly request: typeof fetch = fetch,
  ) {}
  supports(kind: string) {
    return kind === "reply.post";
  }
  private headers(token: string) {
    return {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    };
  }
  private marker(action: ExternalAction) {
    return `<!-- overlord-reply:${action.idempotencyKey} -->`;
  }
  private async find(action: ExternalAction, token: string, signal: AbortSignal) {
    const { owner, name, number } = parse(action);
    const base = `https://api.github.com/repos/${owner}/${name}/issues/${number}/comments`;
    for (let page = 1; page <= 5; page++) {
      const response = await this.request(`${base}?per_page=100&page=${page}`, {
        signal,
        headers: this.headers(token),
      });
      if (!response.ok) return undefined;
      const comments = (await response.json()) as Comment[];
      if (!Array.isArray(comments)) return undefined;
      const found = comments.find((comment) => comment.body?.includes(this.marker(action)));
      if (found) return found;
      if (comments.length < 100) return null;
    }
    return undefined;
  }
  async verify(action: ExternalAction, signal: AbortSignal): Promise<DeliveryVerification> {
    if (!this.supports(action.kind)) return { state: "unknown" };
    const { owner, name } = parse(action);
    const found = await this.find(action, await this.credential(`${owner}/${name}`), signal);
    if (found === undefined) return { state: "unknown" };
    return found === null
      ? { state: "absent" }
      : { state: "delivered", receipt: { externalId: String(found.id), url: found.html_url } };
  }
  async publish(action: ExternalAction, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!this.supports(action.kind))
      throw new ExecutionFailure("unsupported_capability", "GitHub action unsupported");
    const { owner, name, number } = parse(action);
    const body = action.attributes.body;
    if (typeof body !== "string" || !body.trim())
      throw new ExecutionFailure("policy_denied", "Reply body required");
    const token = await this.credential(`${owner}/${name}`);
    const existing = await this.find(action, token, signal);
    if (existing) return { externalId: String(existing.id), url: existing.html_url };
    const response = await this.request(
      `https://api.github.com/repos/${owner}/${name}/issues/${number}/comments`,
      {
        method: "POST",
        signal,
        headers: { ...this.headers(token), "Content-Type": "application/json" },
        body: JSON.stringify({ body: `${body.slice(0, 60000)}\n\n${this.marker(action)}` }),
      },
    );
    if (!response.ok)
      throw new ExecutionFailure(
        "infrastructure",
        `GitHub comment failed (${response.status})`,
        response.status >= 500,
      );
    const created = (await response.json()) as Comment;
    return { externalId: String(created.id), url: created.html_url };
  }
}
