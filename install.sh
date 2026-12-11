#!/bin/sh
if ! command -v node >/dev/null 2>&1; then
  printf '%s\n' 'Node.js 24.14.1 or newer 24.x is required. See README.md.' >&2
  exit 1
fi
exec node "$(dirname "$0")/scripts/start-workbench.mjs" "$@"
