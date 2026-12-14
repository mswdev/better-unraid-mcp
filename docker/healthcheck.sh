#!/bin/sh
set -eu

DEFAULT_PORT=3000
LOOPBACK=127.0.0.1

strip_whitespace() {
  printf '%s' "$1" | tr -d '[:space:]'
}

probe_host() {
  host=$(strip_whitespace "${MCP_HTTP_HOST:-}")
  case "$host" in
    '' | 0.0.0.0 | ::) printf '%s' "$LOOPBACK" ;;
    *:*) printf '[%s]' "$host" ;;
    *) printf '%s' "$host" ;;
  esac
}

transport=$(strip_whitespace "${MCP_TRANSPORT:-}")
if [ "${transport:-stdio}" = "stdio" ]; then
  exit 0
fi

port=$(strip_whitespace "${MCP_HTTP_PORT:-}")
wget -Y off -q -O /dev/null "http://$(probe_host):${port:-$DEFAULT_PORT}/healthz" || exit 1
