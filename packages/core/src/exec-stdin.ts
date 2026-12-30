/**
 * Per-execution variables travel on exec stdin, never argv (ADR 0004): argv shows in process
 * listings and audit logs. The receiving shell reads the assignments up to the sentinel line and
 * leaves the rest of stdin to the command.
 */
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/** stdin of the receiving shell: env as shell assignments, sentinel line, then the command's input. */
export function environmentPayload(
  environment: Readonly<Record<string, string>>,
  sentinel: string,
  input = "",
): string {
  const lines = Object.entries(environment).map(([key, value]) => `export ${key}=${quote(value)}`);
  return [...lines, sentinel].join("\n") + "\n" + input;
}
