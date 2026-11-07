import { createHash, randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import {
  checked,
  run,
  RunDetachedError,
  type CommandOptions,
  type CommandResult,
} from "@overlord/core";

const runRoot = "/tmp/overlord-runs";

function quote(value: string): string {
  if (value.includes("\0")) throw new Error("Invalid Docker command argument");
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Detached command with replayable stdout. Run files stay in the container until removed. */
export class DockerRunProtocol {
  private directory(runId: string): string {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(runId)) throw new Error("Invalid Docker run ID");
    return `${runRoot}/${runId}`;
  }

  async exists(containerId: string, runId: string): Promise<boolean> {
    const directory = this.directory(runId);
    const found = await run("docker", [
      "exec",
      containerId,
      "sh",
      "-c",
      `test -f ${directory}/meta && (test -f ${directory}/exit || (test -f ${directory}/pid && kill -0 "$(cat ${directory}/pid)" 2>/dev/null))`,
    ]);
    return found.exitCode === 0;
  }

  async start(
    containerId: string,
    cwd: string,
    args: string[],
    input = "",
    runId: string = randomUUID(),
    execArgs: string[] = [],
    interactive = false,
  ): Promise<string> {
    if (!args.length || !cwd.startsWith("/")) throw new Error("Invalid Docker run command");
    const directory = this.directory(runId);
    const digest = createHash("sha256")
      .update(JSON.stringify({ cwd, args, input, interactive }))
      .digest("hex");
    const existing = await run("docker", [
      "exec",
      containerId,
      "sh",
      "-c",
      `cat ${directory}/meta 2>/dev/null`,
    ]);
    if (existing.exitCode === 0) {
      if (existing.output.trim() !== digest)
        throw new Error("Docker run ID belongs to another command");
      return runId;
    }
    const supervisor = await run("docker", ["exec", containerId, "sh", "-c", "setsid -w true"]);
    if (supervisor.exitCode !== 0)
      throw new Error("Runtime image requires setsid with wait support");
    await checked("docker", [
      "exec",
      containerId,
      "sh",
      "-c",
      `umask 077; mkdir -p ${directory}; : > ${directory}/output; : > ${directory}/stderr`,
    ]);
    if (interactive)
      await checked("docker", [
        "exec",
        containerId,
        "sh",
        "-c",
        `mkfifo ${directory}/stdin.pipe; : > ${directory}/interactive`,
      ]);
    await checked(
      "docker",
      ["exec", "-i", containerId, "sh", "-c", `umask 077; cat > ${directory}/input`],
      { input },
    );
    const writer = interactive
      ? `(
  exec 3> ${directory}/stdin.pipe
  offset=0
  while :; do
    size=$(wc -c < ${directory}/input)
    if [ "$size" -gt "$offset" ]; then
      tail -c +$((offset + 1)) ${directory}/input | head -c $((size - offset)) >&3
      offset=$size
    fi
    [ -f ${directory}/stdin.closed ] && break
    sleep 0.1
  done
  exec 3>&-
) &
writer=$!
`
      : "";
    const script = `#!/bin/sh
cd ${quote(cwd)} || exit 1
${writer}setsid -w sh -c 'printf "%s" "$$" > ${directory}/pid; exec "$@"' sh ${args.map(quote).join(" ")} < ${directory}/${interactive ? "stdin.pipe" : "input"} > ${directory}/output 2> ${directory}/stderr &
child=$!
wait "$child"
code=$?
${interactive ? `kill "$writer" 2>/dev/null || true\n` : ""}
printf '%s' "$code" > ${directory}/exit.next
mv ${directory}/exit.next ${directory}/exit
`;
    await checked(
      "docker",
      ["exec", "-i", containerId, "sh", "-c", `umask 077; cat > ${directory}/command.sh`],
      { input: script },
    );
    await checked("docker", [
      "exec",
      "-d",
      ...execArgs,
      containerId,
      "sh",
      `${directory}/command.sh`,
    ]);
    await checked("docker", [
      "exec",
      "-i",
      containerId,
      "sh",
      "-c",
      `printf '%s' "$1" > ${directory}/meta`,
      "sh",
      digest,
    ]);
    return runId;
  }

  async attach(
    containerId: string,
    runId: string,
    options: CommandOptions & { fromByte?: number } = {},
  ): Promise<CommandResult & { nextByte: number }> {
    const directory = this.directory(runId);
    let offset = options.fromByte ?? 0;
    if (!Number.isSafeInteger(offset) || offset < 0)
      throw new Error("Invalid Docker output offset");
    const decoder = new StringDecoder("utf8");
    let pending = Buffer.alloc(0);
    let output = "";
    for (;;) {
      if (options.signal?.aborted) {
        if (options.signal.reason instanceof RunDetachedError) throw options.signal.reason;
        await this.stop(containerId, runId);
        throw options.signal.reason ?? new Error("Docker run aborted");
      }
      const chunk = await checked("docker", [
        "exec",
        containerId,
        "sh",
        "-c",
        `tail -c +${offset + 1} ${directory}/output | head -c 32768 | base64 | tr -d '\\n'; printf '\\n'; if test -f ${directory}/exit; then cat ${directory}/exit; fi`,
      ]);
      const [encoded, exit] = chunk.output.split("\n", 2);
      const bytes = Buffer.from(encoded ?? "", "base64");
      const chunkStart = offset;
      offset += bytes.length;
      if (bytes.length) {
        output = (output + decoder.write(bytes)).slice(-65536);
        const combined = Buffer.concat([pending, bytes]);
        const base = chunkStart - pending.length;
        let start = 0;
        let end: number;
        while ((end = combined.indexOf(10, start)) >= 0) {
          options.onLine?.(combined.subarray(start, end).toString("utf8"), base + end + 1);
          start = end + 1;
        }
        pending = Buffer.from(combined.subarray(start));
        if (pending.length > 1024 * 1024) throw new Error("Docker output line exceeds 1 MiB");
      }
      if (exit?.trim() && bytes.length === 0) {
        output = (output + decoder.end()).slice(-65536);
        if (pending.length) options.onLine?.(pending.toString("utf8"), offset);
        const stderr = await run("docker", [
          "exec",
          containerId,
          "tail",
          "-c",
          "65536",
          `${directory}/stderr`,
        ]);
        return {
          exitCode: Number(exit.trim()),
          output: (output + stderr.output).slice(-65536),
          nextByte: offset,
        };
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 250));
    }
  }

  async stop(containerId: string, runId: string): Promise<void> {
    const directory = this.directory(runId);
    await run("docker", [
      "exec",
      containerId,
      "sh",
      "-c",
      `if test -f ${directory}/pid; then pid=$(cat ${directory}/pid); kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true; fi`,
    ]);
  }

  async deliverStdin(containerId: string, runId: string, value: string): Promise<void> {
    const directory = this.directory(runId);
    if (!value) return;
    await checked(
      "docker",
      [
        "exec",
        "-i",
        containerId,
        "sh",
        "-c",
        `test -f ${directory}/interactive && ! test -f ${directory}/stdin.closed && ! test -f ${directory}/exit && cat >> ${directory}/input`,
      ],
      { input: value },
    );
  }

  async closeStdin(containerId: string, runId: string): Promise<void> {
    const directory = this.directory(runId);
    await checked("docker", [
      "exec",
      containerId,
      "sh",
      "-c",
      `test -f ${directory}/interactive && : > ${directory}/stdin.closed`,
    ]);
  }

  async remove(containerId: string, runId: string): Promise<void> {
    const directory = this.directory(runId);
    await run("docker", ["exec", containerId, "rm", "-rf", directory]);
  }
}
