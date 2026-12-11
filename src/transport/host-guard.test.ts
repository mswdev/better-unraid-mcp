import { describe, expect, it } from "vitest";
import { isAllowedHost } from "./host-guard.js";

describe("isAllowedHost", () => {
  it("allows any host when allow-list is omitted or empty", () => {
    expect(isAllowedHost(undefined, undefined)).toBe(true);
    expect(isAllowedHost("unraid.local", [])).toBe(true);
  });

  it("rejects missing or empty Host header when allow-list is configured", () => {
    expect(isAllowedHost(undefined, ["localhost"])).toBe(false);
    expect(isAllowedHost("", ["localhost"])).toBe(false);
  });

  it("matches bare hostnames case-insensitively and port-agnostically including bracketed IPv6", () => {
    expect(isAllowedHost("localhost:3000", ["localhost", "127.0.0.1"])).toBe(true);
    expect(isAllowedHost("Unraid.Local:3000", ["Unraid.Local"])).toBe(true);
    expect(isAllowedHost("[::1]:8080", ["[::1]"])).toBe(true);
    expect(isAllowedHost("evil.example:3000", ["localhost", "[::1]"])).toBe(false);
  });

  it("matches a bare entry whether or not the Host header carries a port", () => {
    const allowedHosts = ["localhost", "mcp.example.com"];

    const withoutPort = isAllowedHost("mcp.example.com", allowedHosts);
    const withPort = isAllowedHost("mcp.example.com:8443", allowedHosts);
    const foreign = isAllowedHost("evil.example:8443", allowedHosts);

    expect(withoutPort).toBe(true);
    expect(withPort).toBe(true);
    expect(foreign).toBe(false);
  });

  it("rejects userinfo, path, query, fragment, and whitespace smuggling in Host header", () => {
    expect(isAllowedHost("evil.com@localhost:3000", ["localhost"])).toBe(false);
    expect(isAllowedHost("localhost/evil", ["localhost"])).toBe(false);
    expect(isAllowedHost("localhost?x=1", ["localhost"])).toBe(false);
    expect(isAllowedHost("localhost#frag", ["localhost"])).toBe(false);
    expect(isAllowedHost("localhost evil", ["localhost"])).toBe(false);
  });

  it("enforces exact case-insensitive matching for explicit host:port entries", () => {
    expect(isAllowedHost("Unraid.Local:8443", ["unraid.local:8443"])).toBe(true);
    expect(isAllowedHost("unraid.local:9999", ["unraid.local:8443"])).toBe(false);
    expect(isAllowedHost("[::1]:3000", ["[::1]:3000"])).toBe(true);
    expect(isAllowedHost("[::1]:9999", ["[::1]:3000"])).toBe(false);
  });
});
