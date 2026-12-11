#!/bin/sh
# Container entrypoint, installed as /usr/local/bin/better-unraid-mcp-entrypoint.
# As root (the default) it gives MCP_DATA_DIR to the node user, then runs the
# command as node:node. Under docker run --user it runs the command unchanged.
# It never writes to stdout: in stdio mode stdout carries the MCP protocol.
set -eu

give_data_dir_to_node() {
  mkdir -p "$MCP_DATA_DIR"
  # The directory itself only, never recursively: Tailscale keeps root-owned state inside it.
  if [ "$(stat -c '%u:%g' "$MCP_DATA_DIR")" != "$(id -u node):$(id -g node)" ]; then
    chown node:node "$MCP_DATA_DIR"
  fi
}

if [ "$#" -eq 0 ]; then
  echo "better-unraid-mcp-entrypoint: no command to run" >&2
  exit 1
fi

if [ "$(id -u)" != "0" ]; then
  exec "$@"
fi

if [ -n "${MCP_DATA_DIR:-}" ]; then
  give_data_dir_to_node
fi

exec su-exec node:node "$@"
