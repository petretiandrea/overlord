#!/bin/sh
if [ -n "$OVERLORD_GITHUB_ACCESS" ]; then
  exec node "$OVERLORD_GITHUB_ACCESS" "$@"
fi
exec /usr/local/lib/gh/gh "$@"
