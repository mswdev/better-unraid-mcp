#!/bin/sh
# Container entrypoint, installed as /usr/local/bin/better-unraid-mcp-entrypoint.
# As root (the default) it makes /data, the volume root, owned and writable only
# by root, gives MCP_DATA_DIR to the node user, then runs the command as
# node:node. Under docker run --user it runs the command unchanged.
# It never writes to stdout: in stdio mode stdout carries the MCP protocol.
set -eu

VOLUME_ROOT=/data

# With Unraid's Tailscale option, root keeps Tailscale's state in /data/.tailscale_state,
# and anyone who can write to /data can rename or replace it. Only /data itself is
# changed, never its contents, and only when its owner or mode is wrong.
secure_volume_root() {
  [ -d "$VOLUME_ROOT" ] || return 0
  if [ "$(stat -c '%u:%g' "$VOLUME_ROOT")" != "0:0" ]; then
    chown root:root "$VOLUME_ROOT"
  fi
  if [ -n "$(find "$VOLUME_ROOT" -maxdepth 0 -perm /go+w)" ]; then
    chmod go-w "$VOLUME_ROOT"
  fi
}

refuse_data_dir() {
  echo "better-unraid-mcp-entrypoint: MCP_DATA_DIR $1" >&2
  exit 1
}

without_trailing_slashes() {
  path=$1
  while [ "${path%/}" != "$path" ]; do
    path=${path%/}
  done
  printf '%s' "$path"
}

# A link, '.' or '..' in MCP_DATA_DIR, such as a link someone left at /data/server, would
# make root give node whatever the path leads to, so only a plain path is accepted.
give_data_dir_to_node() {
  mkdir -p "$MCP_DATA_DIR"
  data_dir=$(realpath "$MCP_DATA_DIR")
  if [ "$data_dir" != "$(without_trailing_slashes "$MCP_DATA_DIR")" ]; then
    refuse_data_dir "must be a plain path without links, '.' or '..', but $MCP_DATA_DIR leads to $data_dir"
  fi
  if [ "$(stat -c '%d:%i' "$data_dir")" = "$(stat -c '%d:%i' "$VOLUME_ROOT")" ]; then
    refuse_data_dir "must be a directory inside $VOLUME_ROOT, for example $VOLUME_ROOT/server, not $VOLUME_ROOT itself"
  fi
  # Only this directory, never its contents or its parent: /data itself stays root-owned.
  if [ "$(stat -c '%u:%g' "$data_dir")" != "$(id -u node):$(id -g node)" ]; then
    chown -h node:node "$data_dir"
  fi
}

if [ "$#" -eq 0 ]; then
  echo "better-unraid-mcp-entrypoint: no command to run" >&2
  exit 1
fi

if [ "$(id -u)" != "0" ]; then
  exec "$@"
fi

secure_volume_root

if [ -n "${MCP_DATA_DIR:-}" ]; then
  give_data_dir_to_node
fi

exec su-exec node:node "$@"
