import { ExecutionFailure } from "@overlord/core/domain";
import { GitHubAppApiError } from "./auth.js";

/** What GitHub asks for when it limits a caller without saying for how long. */
const UNSPECIFIED_LIMIT_MS = 60_000;

/** `retry-after`, in seconds or as a date, as epoch milliseconds. */
export function retryAfter(response: Response): number | undefined {
  const value = response.headers.get("retry-after")?.trim();
  if (!value) return undefined;
  const at = /^\d+$/.test(value) ? Date.now() + Number(value) * 1000 : Date.parse(value);
  return Number.isFinite(at) ? at : undefined;
}

/**
 * When to ask again if `response` is a rate limit, primary or secondary; null when it is not one.
 * GitHub answers both with 403 or 429, so a 403 is told apart by its headers or its message.
 */
export async function rateLimitedUntil(response: Response): Promise<number | null> {
  if (response.status !== 403 && response.status !== 429) return null;
  const after = retryAfter(response);
  const spent = response.headers.get("x-ratelimit-remaining") === "0";
  const limited =
    response.status === 429 ||
    spent ||
    after !== undefined ||
    /rate limit|abuse detection/i.test(await response.text().catch(() => ""));
  if (!limited) return null;
  const reset = spent ? Number(response.headers.get("x-ratelimit-reset")) * 1000 : 0;
  const until = Math.max(after ?? 0, Number.isFinite(reset) ? reset : 0);
  // A time already past (clock skew, the reset's own second) says nothing about how long to wait.
  return until > Date.now() ? until : Date.now() + UNSPECIFIED_LIMIT_MS;
}

/** A failure that may be retried, not before `retryAt` when GitHub named a time. */
export function retryableFailure(message: string, retryAt?: number): ExecutionFailure {
  const failure = new ExecutionFailure("infrastructure", message, true);
  failure.retryAt = retryAt;
  return failure;
}

/** A token for a delivery; a rate limit while issuing it is reported like any other. */
export async function deliveryToken(issue: () => Promise<string>): Promise<string> {
  try {
    return await issue();
  } catch (error) {
    if (error instanceof GitHubAppApiError && error.retryAt !== undefined)
      throw retryableFailure(error.message, error.retryAt);
    throw error;
  }
}

/** The failure an unsuccessful GitHub response stands for. */
export async function responseFailure(
  response: Response,
  message: string,
): Promise<ExecutionFailure> {
  const described = `${message} (${response.status})`;
  const limitedUntil = await rateLimitedUntil(response);
  if (limitedUntil !== null)
    return retryableFailure(`${described}: API rate limit exceeded`, limitedUntil);
  if (response.status === 401 || response.status === 403)
    return new ExecutionFailure("policy_denied", described);
  if (response.status >= 500) return retryableFailure(described, retryAfter(response));
  return new ExecutionFailure("infrastructure", described);
}
