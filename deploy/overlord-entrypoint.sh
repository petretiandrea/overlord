#!/bin/sh
set -eu

# Agent containers use the dedicated worker network. Resolve controller's private Compose address.
if [ -z "${OVERLORD_EXECUTION_TOOLS_URL:-}" ]; then
  controller_ip="$(getent ahostsv4 overlord-runtime | awk 'NR == 1 { print $1 }')"
  [ -n "$controller_ip" ] || { echo "Execution tools address unavailable" >&2; exit 1; }
  export OVERLORD_EXECUTION_TOOLS_URL="http://$controller_ip:3000"
fi

node /app/deploy/bootstrap-orchestration.mjs
exec node dist/main.js
