import { validateHostHeader } from "@modelcontextprotocol/server";

const DISALLOWED_HOST_CHARS = /[/?#@\s]/;

function hasExplicitPort(entry: string): boolean {
  if (entry.startsWith("[")) {
    return entry.includes("]:");
  }
  return entry.includes(":");
}

/**
 * Validates an incoming HTTP `Host` header against `MCP_HTTP_ALLOWED_HOSTS`.
 * Rejects userinfo, paths, queries, fragments, or whitespace before checking
 * bare hostnames case-insensitively via {@link validateHostHeader} and exact
 * `host:port` / `[::1]:port` entries.
 *
 * @param hostHeader - Raw `Host` header from the incoming HTTP request.
 * @param allowedHosts - Configured allow-list (unset means allow all hosts).
 * @returns `true` when the request may proceed.
 */
export function isAllowedHost(hostHeader: unknown, allowedHosts?: string[]): boolean {
  if (!allowedHosts || allowedHosts.length === 0) {
    return true;
  }
  if (typeof hostHeader !== "string" || hostHeader.length === 0) {
    return false;
  }
  if (DISALLOWED_HOST_CHARS.test(hostHeader)) {
    return false;
  }
  const bareHosts = allowedHosts
    .filter((entry) => !hasExplicitPort(entry))
    .map((entry) => entry.toLowerCase());
  if (bareHosts.length > 0 && validateHostHeader(hostHeader, bareHosts).ok) {
    return true;
  }
  const normalized = hostHeader.toLowerCase();
  return allowedHosts.some((entry) => hasExplicitPort(entry) && entry.toLowerCase() === normalized);
}
