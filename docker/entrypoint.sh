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

refuse_data_dir_outside_volume() {
  if [ "$1" = "$VOLUME_ROOT" ]; then
    refuse_data_dir "not $VOLUME_ROOT itself"
  fi
  case "$1" in
    "$VOLUME_ROOT"/*) ;;
    *) refuse_data_dir "but $MCP_DATA_DIR is outside $VOLUME_ROOT" ;;
  esac
}

refuse_data_dir_with_dot_parts() {
  case "$1/" in
    *//* | */./* | */../*)
      refuse_data_dir "written without empty, '.' or '..' parts, but $MCP_DATA_DIR has one"
      ;;
  esac
}

refuse_hidden_data_dir() {
  case "$1" in
    "$VOLUME_ROOT"/.*)
      refuse_data_dir "not a hidden folder such as $VOLUME_ROOT/.tailscale_state or a folder inside one, but $MCP_DATA_DIR is"
      ;;
  esac
}

refuse_tailscale_state_overlap() {
  refuse_data_dir "not the TAILSCALE_STATE_DIR folder $TAILSCALE_STATE_DIR, a folder inside it or a folder that contains it, but $MCP_DATA_DIR is"
}

refuse_data_dir_sharing_tailscale_state() {
  [ -n "${TAILSCALE_STATE_DIR:-}" ] || return 0
  state_dir=$(without_trailing_slashes "$TAILSCALE_STATE_DIR")
  case "$1/" in
    "$state_dir"/*) refuse_tailscale_state_overlap ;;
  esac
  case "$state_dir/" in
    "$1"/*) refuse_tailscale_state_overlap ;;
  esac
}

refuse_unsafe_data_dir_spelling() {
  [ -n "${MCP_DATA_DIR:-}" ] || return 0
  spelled=$(without_trailing_slashes "$MCP_DATA_DIR")
  refuse_data_dir_outside_volume "$spelled"
  refuse_data_dir_with_dot_parts "$spelled"
  refuse_hidden_data_dir "$spelled"
  refuse_data_dir_sharing_tailscale_state "$spelled"
}

refuse_unsafe_tailscale_state() {
  state_dir=$(without_trailing_slashes "${TAILSCALE_STATE_DIR:-$VOLUME_ROOT/.tailscale_state}")
  if [ ! -e "$state_dir" ] && [ ! -L "$state_dir" ]; then
    return 0
  fi
  if [ "$(stat -c '%u:%g' "$state_dir")" != "0:0" ] || [ -n "$(find "$state_dir" -maxdepth 0 -perm /go+w)" ]; then
    echo "better-unraid-mcp-entrypoint: the Tailscale state folder $state_dir must be owned by root and writable only by root" >&2
    exit 1
  fi
}

deepest_existing_ancestor() {
  ancestor=$1
  while [ -n "$ancestor" ] && [ ! -e "$ancestor" ] && [ ! -L "$ancestor" ]; do
    ancestor=${ancestor%/*}
  done
  printf '%s' "${ancestor:-/}"
}

refuse_linked_ancestor() {
  ancestor=$(deepest_existing_ancestor "$1")
  if [ -L "$ancestor" ] || [ "$(realpath "$ancestor")" != "$ancestor" ]; then
    refuse_data_dir "written without links, but $MCP_DATA_DIR goes through a link at $ancestor or above it"
  fi
}

refuse_data_dir_reaching_elsewhere() {
  data_dir=$(realpath "$1")
  if [ "$data_dir" != "$1" ]; then
    refuse_data_dir "written without links, '.' or '..', but $MCP_DATA_DIR leads to $data_dir"
  fi
  if [ "$(stat -c '%d:%i' "$data_dir")" = "$(stat -c '%d:%i' "$VOLUME_ROOT")" ]; then
    refuse_data_dir "not $VOLUME_ROOT itself"
  fi
}

give_data_dir_to_node() {
  [ -n "${MCP_DATA_DIR:-}" ] || return 0
  spelled=$(without_trailing_slashes "$MCP_DATA_DIR")
  refuse_linked_ancestor "$spelled"
  mkdir -p "$spelled"
  refuse_data_dir_reaching_elsewhere "$spelled"
  if [ "$(stat -c '%u:%g' "$spelled")" != "$(id -u node):$(id -g node)" ]; then
    chown -h node:node "$spelled"
  fi
}

if [ "$#" -eq 0 ]; then
  echo "better-unraid-mcp-entrypoint: no command to run" >&2
  exit 1
fi

if [ "$(id -u)" != "0" ]; then
  exec "$@"
fi

refuse_unsafe_data_dir_spelling
secure_volume_root
refuse_unsafe_tailscale_state
give_data_dir_to_node

exec su-exec node:node "$@"
