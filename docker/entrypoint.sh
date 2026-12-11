#!/bin/sh
set -eu

VOLUME_ROOT=/data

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
  echo "better-unraid-mcp-entrypoint: MCP_DATA_DIR must be a directory inside $VOLUME_ROOT, for example $VOLUME_ROOT/server, $1" >&2
  exit 1
}

without_trailing_slashes() {
  path=$1
  while [ "${path%/}" != "$path" ]; do
    path=${path%/}
  done
  printf '%s' "$path"
}

give_data_dir_to_node() {
  mkdir -p "$MCP_DATA_DIR"
  data_dir=$(realpath "$MCP_DATA_DIR")
  if [ "$data_dir" != "$(without_trailing_slashes "$MCP_DATA_DIR")" ]; then
    refuse_data_dir "written without links, '.' or '..', but $MCP_DATA_DIR leads to $data_dir"
  fi
  if [ "$(stat -c '%d:%i' "$data_dir")" = "$(stat -c '%d:%i' "$VOLUME_ROOT")" ]; then
    refuse_data_dir "not $VOLUME_ROOT itself"
  fi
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
