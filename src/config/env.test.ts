import { describe, expect, it } from "vitest";
import { isAllowedHost } from "../transport/host-guard.js";
import { loadEnv } from "./env.js";

const valid = {
  UNRAID_API_URL: "https://tower.local/graphql",
  UNRAID_API_KEY: "secret-key",
};

const MINIMUM_BEARER_TOKEN_LENGTH = 32;
const SHORT_BEARER_TOKEN = "too-short-bearer-token".padEnd(MINIMUM_BEARER_TOKEN_LENGTH - 1, "x");
const MINIMUM_BEARER_TOKEN = "minimum-bearer-token".padEnd(MINIMUM_BEARER_TOKEN_LENGTH, "x");
const TRAILING_SPACE_BEARER_TOKEN = `${"a".repeat(MINIMUM_BEARER_TOKEN_LENGTH - 1)} `;
const LEADING_SPACE_BEARER_TOKEN = ` ${"a".repeat(MINIMUM_BEARER_TOKEN_LENGTH)}`;
const BEARER_TOKEN_WHITESPACE_MESSAGE =
  "MCP_HTTP_BEARER_TOKEN must not start or end with whitespace when MCP_TRANSPORT=http";

function loadEnvFailure(source: Record<string, string | undefined>): string {
  try {
    loadEnv(source);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("Expected loadEnv to reject the environment");
}

describe("loadEnv", () => {
  it("parses a valid environment with defaults applied", () => {
    const env = loadEnv(valid);

    expect(env.UNRAID_API_URL).toBe("https://tower.local/graphql");
    expect(env.MCP_TRANSPORT).toBe("stdio");
    expect(env.MCP_HTTP_PORT).toBe(3000);
    expect(env.UNRAID_ALLOW_SELF_SIGNED).toBe(false);
  });

  it("coerces UNRAID_ALLOW_SELF_SIGNED to a boolean", () => {
    const env = loadEnv({ ...valid, UNRAID_ALLOW_SELF_SIGNED: "true" });

    expect(env.UNRAID_ALLOW_SELF_SIGNED).toBe(true);
  });

  it("throws a descriptive error when the API key is missing", () => {
    expect(() => loadEnv({ UNRAID_API_URL: valid.UNRAID_API_URL })).toThrow(/UNRAID_API_KEY/);
  });

  it("throws when the URL is not a valid URL", () => {
    expect(() => loadEnv({ ...valid, UNRAID_API_URL: "tower.local" })).toThrow(/UNRAID_API_URL/);
  });

  it("defaults MCP_READ_ONLY to false", () => {
    const env = loadEnv(valid);

    expect(env.MCP_READ_ONLY).toBe(false);
  });

  it("parses MCP_READ_ONLY=true", () => {
    const env = loadEnv({ ...valid, MCP_READ_ONLY: "true" });

    expect(env.MCP_READ_ONLY).toBe(true);
  });

  it("defaults MCP_METRICS_HISTORY to false", () => {
    const env = loadEnv(valid);

    expect(env.MCP_METRICS_HISTORY).toBe(false);
  });

  it("parses MCP_METRICS_HISTORY=true", () => {
    const env = loadEnv({ ...valid, MCP_METRICS_HISTORY: "true" });

    expect(env.MCP_METRICS_HISTORY).toBe(true);
  });

  it("defaults UNRAID_SSH_IDLE_SECONDS to 90", () => {
    const env = loadEnv(valid);

    expect(env.UNRAID_SSH_IDLE_SECONDS).toBe(90);
  });

  it("parses a custom UNRAID_SSH_IDLE_SECONDS", () => {
    const env = loadEnv({ ...valid, UNRAID_SSH_IDLE_SECONDS: "300" });

    expect(env.UNRAID_SSH_IDLE_SECONDS).toBe(300);
  });
});

describe("loadEnv HTTP authentication", () => {
  it("rejects http transport without a bearer token", () => {
    expect(() => loadEnv({ ...valid, MCP_TRANSPORT: "http" })).toThrow(/MCP_HTTP_BEARER_TOKEN/);
  });

  it("accepts http transport with a bearer token of the minimum length", () => {
    const env = loadEnv({
      ...valid,
      MCP_TRANSPORT: "http",
      MCP_HTTP_BEARER_TOKEN: MINIMUM_BEARER_TOKEN,
    });

    expect(env.MCP_HTTP_BEARER_TOKEN).toBe(MINIMUM_BEARER_TOKEN);
  });

  it("rejects http transport with a bearer token one character too short", () => {
    const source = { ...valid, MCP_TRANSPORT: "http", MCP_HTTP_BEARER_TOKEN: SHORT_BEARER_TOKEN };

    expect(() => loadEnv(source)).toThrow(/MCP_HTTP_BEARER_TOKEN/);
  });

  it("explains the minimum token length and how to generate one without echoing the token", () => {
    const source = { ...valid, MCP_TRANSPORT: "http", MCP_HTTP_BEARER_TOKEN: SHORT_BEARER_TOKEN };

    const failure = loadEnvFailure(source);

    expect(failure).toContain("MCP_HTTP_BEARER_TOKEN must be at least 32 characters");
    expect(failure).toContain("openssl rand -hex 32");
    expect(failure).not.toContain(SHORT_BEARER_TOKEN);
  });

  it("rejects a short bearer token in http mode even with the unauthenticated opt-in", () => {
    const source = {
      ...valid,
      MCP_TRANSPORT: "http",
      MCP_HTTP_ALLOW_UNAUTHENTICATED: "true",
      MCP_HTTP_BEARER_TOKEN: SHORT_BEARER_TOKEN,
    };

    expect(() => loadEnv(source)).toThrow(/at least 32 characters/);
  });

  it("accepts a short bearer token in stdio mode, where it is unused", () => {
    const env = loadEnv({ ...valid, MCP_TRANSPORT: "stdio", MCP_HTTP_BEARER_TOKEN: "short" });

    expect(env.MCP_HTTP_BEARER_TOKEN).toBe("short");
  });

  it("rejects an http bearer token that ends with whitespace", () => {
    const source = {
      ...valid,
      MCP_TRANSPORT: "http",
      MCP_HTTP_BEARER_TOKEN: TRAILING_SPACE_BEARER_TOKEN,
    };

    const failure = loadEnvFailure(source);

    expect(failure).toContain(BEARER_TOKEN_WHITESPACE_MESSAGE);
    expect(failure).not.toContain(TRAILING_SPACE_BEARER_TOKEN);
  });

  it("rejects an http bearer token that starts with whitespace", () => {
    const source = {
      ...valid,
      MCP_TRANSPORT: "http",
      MCP_HTTP_BEARER_TOKEN: LEADING_SPACE_BEARER_TOKEN,
    };

    const failure = loadEnvFailure(source);

    expect(failure).toContain(BEARER_TOKEN_WHITESPACE_MESSAGE);
    expect(failure).not.toContain(LEADING_SPACE_BEARER_TOKEN);
  });

  it("accepts a padded bearer token in stdio mode, where it is unused", () => {
    const env = loadEnv({
      ...valid,
      MCP_TRANSPORT: "stdio",
      MCP_HTTP_BEARER_TOKEN: LEADING_SPACE_BEARER_TOKEN,
    });

    expect(env.MCP_HTTP_BEARER_TOKEN).toBe(LEADING_SPACE_BEARER_TOKEN);
  });

  it("accepts http transport with explicit unauthenticated opt-in", () => {
    const env = loadEnv({
      ...valid,
      MCP_TRANSPORT: "http",
      MCP_HTTP_ALLOW_UNAUTHENTICATED: "true",
    });

    expect(env.MCP_HTTP_ALLOW_UNAUTHENTICATED).toBe(true);
  });

  it("defaults MCP_HTTP_SESSIONS to false and parses true", () => {
    expect(loadEnv(valid).MCP_HTTP_SESSIONS).toBe(false);
    expect(loadEnv({ ...valid, MCP_HTTP_SESSIONS: "true" }).MCP_HTTP_SESSIONS).toBe(true);
  });

  it("keeps stdio transport free of the bearer requirement", () => {
    const env = loadEnv(valid);

    expect(env.MCP_HTTP_BEARER_TOKEN).toBeUndefined();
  });
});

describe("loadEnv SSH configuration", () => {
  it("leaves SSH unset with defaults when no host is given", () => {
    const env = loadEnv(valid);

    expect(env.UNRAID_SSH_HOST).toBeUndefined();
    expect(env.UNRAID_SSH_PORT).toBe(22);
    expect(env.UNRAID_SSH_USER).toBe("root");
  });

  it("accepts a host with a password credential", () => {
    const env = loadEnv({ ...valid, UNRAID_SSH_HOST: "tower.local", UNRAID_SSH_PASSWORD: "pw" });

    expect(env.UNRAID_SSH_HOST).toBe("tower.local");
    expect(env.UNRAID_SSH_PASSWORD).toBe("pw");
  });

  it("accepts a host with a key path credential and custom port/user", () => {
    const env = loadEnv({
      ...valid,
      UNRAID_SSH_HOST: "tower.local",
      UNRAID_SSH_KEY_PATH: "/keys/id_ed25519",
      UNRAID_SSH_PORT: "2222",
      UNRAID_SSH_USER: "admin",
    });

    expect(env.UNRAID_SSH_KEY_PATH).toBe("/keys/id_ed25519");
    expect(env.UNRAID_SSH_PORT).toBe(2222);
    expect(env.UNRAID_SSH_USER).toBe("admin");
  });

  it("rejects a host without any credential", () => {
    expect(() => loadEnv({ ...valid, UNRAID_SSH_HOST: "tower.local" })).toThrow(
      /UNRAID_SSH_PASSWORD or UNRAID_SSH_KEY_PATH/,
    );
  });
});

describe("loadEnv blank values", () => {
  it.each(["", "   "])("leaves an optional variable unset when its value is %j", (blank) => {
    const env = loadEnv({ ...valid, UNRAID_SSH_HOST: blank, MCP_HTTP_BEARER_TOKEN: blank });

    expect(env.UNRAID_SSH_HOST).toBeUndefined();
    expect(env.MCP_HTTP_BEARER_TOKEN).toBeUndefined();
  });

  it("applies defaults when defaulted variables are blank", () => {
    const env = loadEnv({ ...valid, MCP_TRANSPORT: "", MCP_HTTP_PORT: " ", LOG_LEVEL: "\t" });

    expect(env.MCP_TRANSPORT).toBe("stdio");
    expect(env.MCP_HTTP_PORT).toBe(3000);
    expect(env.LOG_LEVEL).toBe("info");
  });

  it("reports a blank required variable exactly as if it were missing", () => {
    const missingKey = { UNRAID_API_URL: valid.UNRAID_API_URL };

    const blankFailure = loadEnvFailure({ ...missingKey, UNRAID_API_KEY: "  " });

    expect(blankFailure).toBe(loadEnvFailure(missingKey));
  });

  it("reports a blank bearer token in http mode as a missing token", () => {
    const blankFailure = loadEnvFailure({
      ...valid,
      MCP_TRANSPORT: "http",
      MCP_HTTP_BEARER_TOKEN: "",
    });

    expect(blankFailure).toBe(loadEnvFailure({ ...valid, MCP_TRANSPORT: "http" }));
  });

  it("treats an explicitly undefined variable as unset", () => {
    const env = loadEnv({ ...valid, UNRAID_SSH_HOST: undefined });

    expect(env.UNRAID_SSH_HOST).toBeUndefined();
  });
});

describe("loadEnv MCP_HTTP_ALLOWED_HOSTS", () => {
  it("is undefined when unset", () => {
    expect(loadEnv(valid).MCP_HTTP_ALLOWED_HOSTS).toBeUndefined();
  });

  it("splits and trims a comma-separated list, dropping empty entries", () => {
    const env = loadEnv({ ...valid, MCP_HTTP_ALLOWED_HOSTS: " tower.local, ,192.168.1.10 ," });

    expect(env.MCP_HTTP_ALLOWED_HOSTS).toEqual(["tower.local", "192.168.1.10"]);
  });

  it("is undefined when the list holds only separators and whitespace", () => {
    expect(
      loadEnv({ ...valid, MCP_HTTP_ALLOWED_HOSTS: " , ," }).MCP_HTTP_ALLOWED_HOSTS,
    ).toBeUndefined();
  });
});

describe("loadEnv MCP_PUBLIC_URL", () => {
  it("is undefined when unset", () => {
    expect(loadEnv(valid).MCP_PUBLIC_URL).toBeUndefined();
  });

  it("accepts an https URL whose path is /mcp", () => {
    const env = loadEnv({ ...valid, MCP_PUBLIC_URL: "https://mcp.example.com/mcp" });

    expect(env.MCP_PUBLIC_URL).toBe("https://mcp.example.com/mcp");
  });

  it("accepts a non-default port", () => {
    const env = loadEnv({ ...valid, MCP_PUBLIC_URL: "https://mcp.example.com:8443/mcp" });

    expect(env.MCP_PUBLIC_URL).toBe("https://mcp.example.com:8443/mcp");
  });

  it.each([
    ["a trailing slash", "https://mcp.example.com/mcp/"],
    ["an upper-case host", "https://MCP.Example.com/mcp"],
    ["the default port written out", "https://mcp.example.com:443/mcp"],
  ])("stores the URL normalised when it has %s", (_shape, publicUrl) => {
    const env = loadEnv({ ...valid, MCP_PUBLIC_URL: publicUrl });

    expect(env.MCP_PUBLIC_URL).toBe("https://mcp.example.com/mcp");
  });

  it.each([
    ["is not a URL", "not a url"],
    ["uses http", "http://mcp.example.com/mcp"],
    ["has a path prefix", "https://mcp.example.com/unraid/mcp"],
    ["has a path suffix", "https://mcp.example.com/mcp/extra"],
    ["has only the root path", "https://mcp.example.com/"],
    ["has a username", "https://admin@mcp.example.com/mcp"],
    ["has a password", "https://:hunter2@mcp.example.com/mcp"],
    ["has a query string", "https://mcp.example.com/mcp?token=1"],
    ["has a fragment", "https://mcp.example.com/mcp#section"],
  ])("rejects a URL that %s and explains the expected shape", (_shape, publicUrl) => {
    const failure = loadEnvFailure({ ...valid, MCP_PUBLIC_URL: publicUrl });

    expect(failure).toContain("MCP_PUBLIC_URL");
    expect(failure).toContain("https://host[:port]/mcp");
  });

  it("does not echo a rejected URL, which may carry a password", () => {
    const failure = loadEnvFailure({
      ...valid,
      MCP_PUBLIC_URL: "https://admin:hunter2@mcp.example.com/mcp",
    });

    expect(failure).not.toContain("hunter2");
  });
});

describe("loadEnv MCP_PUBLIC_URL and the Host allow-list", () => {
  it("leaves the allow-list off when MCP_HTTP_ALLOWED_HOSTS is unset", () => {
    const env = loadEnv({ ...valid, MCP_PUBLIC_URL: "https://mcp.example.com/mcp" });

    expect(env.MCP_HTTP_ALLOWED_HOSTS).toBeUndefined();
    expect(isAllowedHost("192.168.1.10:3000", env.MCP_HTTP_ALLOWED_HOSTS)).toBe(true);
  });

  it("appends the public host to a configured allow-list", () => {
    const env = loadEnv({
      ...valid,
      MCP_HTTP_ALLOWED_HOSTS: "localhost",
      MCP_PUBLIC_URL: "https://mcp.example.com/mcp",
    });

    expect(env.MCP_HTTP_ALLOWED_HOSTS).toEqual(["localhost", "mcp.example.com"]);
    expect(isAllowedHost("mcp.example.com", env.MCP_HTTP_ALLOWED_HOSTS)).toBe(true);
    expect(isAllowedHost("evil.example", env.MCP_HTTP_ALLOWED_HOSTS)).toBe(false);
  });

  it("appends the bare host when the URL spells out the default port", () => {
    const env = loadEnv({
      ...valid,
      MCP_HTTP_ALLOWED_HOSTS: "localhost",
      MCP_PUBLIC_URL: "https://mcp.example.com:443/mcp",
    });

    expect(env.MCP_HTTP_ALLOWED_HOSTS).toEqual(["localhost", "mcp.example.com"]);
    expect(isAllowedHost("mcp.example.com", env.MCP_HTTP_ALLOWED_HOSTS)).toBe(true);
  });

  it("appends host and port when the URL uses a non-default port", () => {
    const env = loadEnv({
      ...valid,
      MCP_HTTP_ALLOWED_HOSTS: "localhost",
      MCP_PUBLIC_URL: "https://mcp.example.com:8443/mcp",
    });

    expect(env.MCP_HTTP_ALLOWED_HOSTS).toEqual(["localhost", "mcp.example.com:8443"]);
    expect(isAllowedHost("mcp.example.com:8443", env.MCP_HTTP_ALLOWED_HOSTS)).toBe(true);
    expect(isAllowedHost("mcp.example.com:9999", env.MCP_HTTP_ALLOWED_HOSTS)).toBe(false);
  });

  it("does not append the public host when the list already holds it in another case", () => {
    const env = loadEnv({
      ...valid,
      MCP_HTTP_ALLOWED_HOSTS: "MCP.Example.com,localhost",
      MCP_PUBLIC_URL: "https://mcp.example.com/mcp",
    });

    expect(env.MCP_HTTP_ALLOWED_HOSTS).toEqual(["MCP.Example.com", "localhost"]);
  });

  it("does not append host and port when the list already holds them in another case", () => {
    const env = loadEnv({
      ...valid,
      MCP_HTTP_ALLOWED_HOSTS: "MCP.Example.com:8443,localhost",
      MCP_PUBLIC_URL: "https://mcp.example.com:8443/mcp",
    });

    expect(env.MCP_HTTP_ALLOWED_HOSTS).toEqual(["MCP.Example.com:8443", "localhost"]);
  });

  it("keeps a configured allow-list unchanged when MCP_PUBLIC_URL is unset", () => {
    const env = loadEnv({ ...valid, MCP_HTTP_ALLOWED_HOSTS: "localhost" });

    expect(env.MCP_HTTP_ALLOWED_HOSTS).toEqual(["localhost"]);
  });
});
