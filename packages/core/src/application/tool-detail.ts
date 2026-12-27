import { redactSecrets } from "./failure-log.js";

const maxLength = 120;
// Shapes a command line carries that error messages usually do not.
const commandSecrets: [RegExp, string][] = [
  // `--password x`, `--client-secret=x`
  [/(--[\w-]*(?:token|secret|password|passwd|key)[= ]+["']?)[^\s"']+/gi, "$1[REDACTED]"],
  // `-u user:password`, `--user user:password`
  [/((?:^|\s)(?:-u|--user)[= ]*["']?[^\s"':]+:)[^\s"']+/g, "$1[REDACTED]"],
  // `AWS_SECRET_ACCESS_KEY=x`
  [/(\b\w*(?:TOKEN|SECRET|PASSWORD|KEY)\w*=["']?)[^\s"']+/g, "$1[REDACTED]"],
  // `Authorization: token x`: the shared patterns take the word "token" for the value and leave x.
  [/(authorization:\s*)\[REDACTED\]\s+[^\s"']+/gi, "$1[REDACTED]"],
];

/**
 * What a running tool works on (a command, a file, a tool name), safe to show outside: one short line without
 * secrets. `known` are secret values the caller holds. `keep` says which end survives the cut: a path is
 * recognised by its end. Undefined when there is nothing to show.
 */
export function toolDetail(
  value: unknown,
  known: readonly string[] = [],
  keep: "start" | "end" = "start",
): string | undefined {
  if (typeof value !== "string") return undefined;
  // Redact before truncating, so a cut never leaves part of a secret unrecognised.
  const line = commandSecrets
    .reduce(
      (text, [pattern, replacement]) => text.replace(pattern, replacement),
      redactSecrets(value, known),
    )
    .replace(/\s+/g, " ")
    .trim();
  if (!line) return undefined;
  if (line.length <= maxLength) return line;
  return keep === "start" ? `${line.slice(0, maxLength - 1)}…` : `…${line.slice(1 - maxLength)}`;
}
