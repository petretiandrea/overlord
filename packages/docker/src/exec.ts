/**
 * Killing the `docker exec` client leaves its command running, so a cancel has to signal the
 * processes inside the container. The container itself stays: the runtime still reads files from it.
 */

/**
 * argv: pidfile command... Records the pid and becomes the command. The pidfile is created
 * exclusively: a cancel that got there first leaves it behind, and the command never starts.
 */
export const startScript = `
pidfile=$1; shift
set -C
echo $$ > "$pidfile" || exit 137
set +C
leader() { set -- $(cat "/proc/$$/stat"); [ "$5" = "$1" ]; }
leader || ! command -v setsid > /dev/null || exec setsid "$@"
exec "$@"
`;

/**
 * argv: pidfile. Kills the command's session, process group and descendants, so that a child which
 * left the group or the session is found too. Each is stopped as it is found, so none can fork
 * unseen. Succeeds when there is nothing to kill; fails when the command cannot be identified or a
 * signal is refused.
 */
export const killScript = `
if (set -C; : > "$1") 2> /dev/null; then exit 0; fi
tries=0
until root=$(cat "$1") && [ -n "$root" ]; do
  tries=$((tries+1)); [ "$tries" -gt 40 ] && exit 1
  sleep 0.05
done
found=" "
more=1
while [ "$more" = 1 ]; do
  more=0
  for file in /proc/[0-9]*/stat; do
    read -r line 2> /dev/null < "$file" || continue
    pid=\${line%% *}
    case $found in *" $pid "*) continue ;; esac
    set -- \${line##*") "}
    if [ "$pid" != "$root" ] && [ "$3" != "$root" ] && [ "$4" != "$root" ]; then
      case $found in *" $2 "*) ;; *) continue ;; esac
    fi
    if ! kill -s STOP "$pid" 2> /dev/null; then
      [ -e "/proc/$pid" ] && exit 1
      continue
    fi
    found="$found$pid "
    more=1
  done
done
for pid in $found; do
  kill -s KILL "$pid" 2> /dev/null || [ ! -e "/proc/$pid" ] || exit 1
done
exit 0
`;
