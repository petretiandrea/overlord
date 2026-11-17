import { run } from "@overlord/core";
import { EnvironmentError } from "@overlord/core/domain";

export interface SshConnection {
  destination: string;
  port: number;
  identityFile: string;
  knownHostsFile: string;
}
export type SshCommandRunner = (
  command: string,
  args: string[],
  options: { signal: AbortSignal; input?: string; onLine?: (line: string) => void },
) => Promise<{ exitCode: number; output: string }>;
/** POSIX remote argv encoding; no issue text or credentials are interpolated into shell source. */
export function quoteRemote(value: string): string {
  if (value.includes("\0")) throw new EnvironmentError("policy_denied", "NUL in SSH argument");
  return `'${value.replaceAll("'", "'\\''")}'`;
}
export class SshTransport {
  constructor(
    private readonly connection: SshConnection,
    private readonly command: SshCommandRunner = run,
  ) {
    if (
      !/^[A-Za-z0-9_.-]+@[A-Za-z0-9_.-]+$/.test(connection.destination) ||
      !Number.isInteger(connection.port) ||
      connection.port < 1 ||
      connection.port > 65535 ||
      !connection.identityFile ||
      !connection.knownHostsFile ||
      /[\r\n\0"]/.test(connection.identityFile + connection.knownHostsFile)
    )
      throw new EnvironmentError(
        "policy_denied",
        "Explicit SSH destination, key and known_hosts required",
      );
  }
  async execute(
    args: string[],
    signal: AbortSignal,
    input?: string,
    onLine?: (line: string) => void,
  ) {
    signal.throwIfAborted();
    try {
      return await this.command(
        "ssh",
        [
          "-T",
          "-F",
          "none",
          "-p",
          String(this.connection.port),
          "-i",
          this.connection.identityFile,
          "-o",
          "BatchMode=yes",
          "-o",
          "StrictHostKeyChecking=yes",
          "-o",
          `UserKnownHostsFile=${JSON.stringify(this.connection.knownHostsFile.replaceAll("\\", "/"))}`,
          "-o",
          "IdentitiesOnly=yes",
          "-o",
          "IdentityAgent=none",
          "-o",
          "ForwardAgent=no",
          "-o",
          "ClearAllForwardings=yes",
          "-o",
          "ConnectTimeout=10",
          "--",
          this.connection.destination,
          args.map(quoteRemote).join(" "),
        ],
        { signal, input, onLine },
      );
    } catch (error) {
      if (signal.aborted) throw error;
      throw new EnvironmentError("infrastructure", "SSH transport unavailable");
    }
  }
  docker(socket = "unix:///var/run/docker.sock") {
    if (!/^unix:\/\/\/[A-Za-z0-9_./-]+\.sock$/.test(socket))
      throw new EnvironmentError("policy_denied", "Remote Docker requires explicit Unix socket");
    return (args: string[], signal: AbortSignal, input?: string, onLine?: (line: string) => void) =>
      this.execute(["docker", "--host", socket, ...args], signal, input, onLine);
  }
}
