#!/bin/sh
set -eu

# Agent containers run on the inner Docker daemon. Route their MCP calls to
# Overlord's address on the shared Compose runtime network.
if [ -n "${OVERLORD_COMPOSE_RUNTIME:-}" ]; then
  OVERLORD_AGENT_TOOL_IP="$(getent ahostsv4 overlord-runtime | awk 'NR == 1 { print $1 }')"
  [ -n "$OVERLORD_AGENT_TOOL_IP" ] || { echo "Overlord runtime address unavailable" >&2; exit 1; }
  export OVERLORD_AGENT_TOOL_IP
fi

exec node dist/main.js
