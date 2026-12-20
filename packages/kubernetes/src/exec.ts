/**
 * Exec wrapper (ADR 0008, 0010). `pods/exec` has no reattach, so every execution is detached
 * with `setsid` and leaves its state on files under /tmp/overlord-exec/<execId>:
 *   pgid  process group (= session) id        log   combined stdout and stderr
 *   in    the command's stdin                  exit  exit code, written last (atomically)
 * The client then streams `log` from a byte offset and can reconnect as often as it needs.
 * The per-execution environment arrives on stdin, never in argv (it would reach the audit log).
 */

export const execRoot = "/tmp/overlord-exec";
export const execDir = (execId: string) => `${execRoot}/${execId}`;

/** argv: id sentinel cwd executable args... ; stdin: startPayload(). Returns once detached. */
export const startScript = `
id=$1; sentinel=$2; cwd=$3; shift 3
dir=/tmp/overlord-exec/$id
umask 077
mkdir -p "$dir" || exit 1
: > "$dir/env"; : > "$dir/log"
while IFS= read -r line; do
  [ "$line" = "$sentinel" ] && break
  printf '%s\\n' "$line" >> "$dir/env"
done
cat > "$dir/in"
setsid sh -c '
  dir=$1; cwd=$2; shift 2
  echo $$ > "$dir/pgid.tmp"; mv "$dir/pgid.tmp" "$dir/pgid"
  exec > "$dir/log" 2>&1
  . "$dir/env"; rm -f "$dir/env"
  cd "$cwd" || { echo "cannot enter $cwd"; echo 127 > "$dir/exit.tmp"; mv "$dir/exit.tmp" "$dir/exit"; exit 127; }
  "$@" < "$dir/in"
  code=$?
  echo $code > "$dir/exit.tmp"; mv "$dir/exit.tmp" "$dir/exit"
' sh "$dir" "$cwd" "$@" > /dev/null 2>&1 < /dev/null &
n=0
while [ ! -e "$dir/pgid" ]; do
  n=$((n+1)); [ "$n" -gt 200 ] && { echo "wrapper did not start" >&2; exit 1; }
  sleep 0.05
done
`;

/** argv: id offset. Writes the log from the byte offset until the command is done. */
export const streamScript = `
dir=/tmp/overlord-exec/$1; off=$2
pgid=$(cat "$dir/pgid") || exit 1
# The leader is gone or a zombie (nothing reaps in a Pod without init): killed from outside.
alive() {
  case "$(cat "/proc/$pgid/stat" 2>/dev/null)" in
    ""|*") Z "*) return 1 ;;
  esac
}
while :; do
  finished=0
  [ -e "$dir/exit" ] && finished=1
  if [ "$finished" = 0 ] && ! alive; then
    sleep 0.2
    [ -e "$dir/exit" ] || { echo 137 > "$dir/exit.tmp"; mv "$dir/exit.tmp" "$dir/exit"; }
    finished=1
  fi
  size=$(wc -c < "$dir/log")
  if [ "$size" -gt "$off" ]; then
    tail -c "+$((off+1))" "$dir/log" | head -c "$((size-off))"
    off=$size
  fi
  [ "$finished" = 1 ] && break
  sleep 0.2
done
`;

/** argv: id. Prints the exit code and removes the execution directory. */
export const finishScript = `
dir=/tmp/overlord-exec/$1
cat "$dir/exit" || exit 1
rm -rf "$dir"
`;

/** argv: id. Kills the whole process group; succeeding when it is already gone. */
export const killScript = `
dir=/tmp/overlord-exec/$1
pgid=$(cat "$dir/pgid" 2>/dev/null) || exit 0
kill -s KILL -- "-$pgid" 2>/dev/null
# Success means the signal was sent or the group was already gone; the caller then drops the Pod
# only if this exec itself failed.
exit 0
`;

const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/** stdin of the start script: env as shell assignments, sentinel line, then the command's input. */
export function startPayload(
  environment: Readonly<Record<string, string>>,
  sentinel: string,
  input = "",
): string {
  const lines = Object.entries(environment).map(([key, value]) => `export ${key}=${quote(value)}`);
  return [...lines, sentinel].join("\n") + "\n" + input;
}

export type ExecChannel = "stdin" | "stdout" | "stderr" | "status" | "resize" | "close";
const channels: ExecChannel[] = ["stdin", "stdout", "stderr", "status", "resize"];

/** WebSocket v5 (`v5.channel.k8s.io`): first byte is the channel, the rest is payload. */
export function parseExecFrame(frame: Buffer): { channel: ExecChannel; data: Buffer } {
  const channel = frame[0] === 255 ? "close" : (channels[frame[0]] ?? "close");
  return { channel, data: frame.subarray(1) };
}
export const stdinFrame = (data: Buffer) => Buffer.concat([Buffer.from([0]), data]);
/** v5 half-close: tells the server this channel reached EOF. */
export const closeStdinFrame = () => Buffer.from([255, 0]);

/** Exit code carried by the status channel; undefined when the status is not an exit. */
export function statusExitCode(text: string): number | undefined {
  try {
    const status = JSON.parse(text) as {
      status?: string;
      details?: { causes?: { reason?: string; message?: string }[] };
    };
    if (status.status === "Success") return 0;
    const cause = status.details?.causes?.find((candidate) => candidate.reason === "ExitCode");
    const code = Number(cause?.message);
    return cause && Number.isInteger(code) ? code : undefined;
  } catch {
    return undefined;
  }
}
