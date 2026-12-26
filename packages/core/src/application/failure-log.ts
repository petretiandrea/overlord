/** Where the causes of failures go. Implementations must redact secrets and must never throw. */
export interface FailureLogger {
  failure(operation: string, ids: FailureIds, cause: unknown): void;
}
export interface FailureIds {
  workId?: string;
  executionId?: string;
  actionId?: string;
}

const hidden = "[REDACTED]";
const patterns: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, hidden],
  // Provider token shapes: OpenAI/Anthropic, GitHub, Linear, Slack, then any JWT.
  [/\b(sk-|gh[pousr]_|github_pat_|lin_(api|oauth)_|xox[abposr]-)[A-Za-z0-9_-]{8,}/g, hidden],
  [/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, hidden],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${hidden}`],
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s"'@]+@/gi, `$1${hidden}@`],
  // `TOKEN=x`, `"client_secret": "x"`, `?api_key=x`, `password: x`.
  [
    /((?:token|secret|password|passwd|api[_-]?key|authorization|cookie|auth[_-]?json)["']?\s*[:=]\s*["']?)(?!\[REDACTED\]|Bearer\b|Basic\b)[^\s"',;&}]+/gi,
    `$1${hidden}`,
  ],
  // A JSON parse error quotes the text it could not read, which may be a credential file.
  [/"[\s\S]*"(\.\.\.)? is not valid JSON/g, `"${hidden}" is not valid JSON`],
];

export function redactSecrets(text: string, known: readonly string[] = []): string {
  const exact = known.reduce(
    (result, secret) => (secret ? result.split(secret).join(hidden) : result),
    text,
  );
  return patterns.reduce((result, [pattern, with_]) => result.replace(pattern, with_), exact);
}

/** Stack (or value) of an error followed by its `cause` chain. */
function describe(error: unknown, depth = 0): string {
  if (!(error instanceof Error)) return String(error);
  const own = error.stack ?? `${error.name}: ${error.message}`;
  return error.cause === undefined || depth >= 3
    ? own
    : `${own}\nCaused by: ${describe(error.cause, depth + 1)}`;
}

const repeatMs = 5 * 60_000;

/**
 * `known` are secret values the caller holds, removed wherever they appear. The scheduler ticks twice a second, so a
 * failure identical to one already written is written again only after five minutes.
 */
export function createFailureLogger(
  known: readonly string[] = [],
  write: (line: string) => void = (line) => console.error(line),
  clock: () => number = Date.now,
): FailureLogger {
  const written = new Map<string, number>();
  return {
    failure(operation, ids, cause) {
      try {
        const context = Object.entries(ids)
          .map(([key, value]) => ` ${key}=${value}`)
          .join("");
        // Redact before truncating, so a cut never leaves part of a secret unrecognised.
        const detail = redactSecrets(describe(cause), known).slice(0, 4000);
        const line = `Failure: ${operation}${context}: ${detail}`;
        const last = written.get(line);
        if (last !== undefined && clock() - last < repeatMs) return;
        // Bounded: forgetting only means a line may be written again early.
        if (written.size >= 1000) written.clear();
        written.set(line, clock());
        write(line);
      } catch {
        // Logging must not turn a handled failure into another one.
      }
    },
  };
}
