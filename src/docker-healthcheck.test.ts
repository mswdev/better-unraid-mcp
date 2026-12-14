import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const HEALTHCHECK_PATH = fileURLToPath(new URL("../docker/healthcheck.sh", import.meta.url));
const SHELL_PATH = "/bin/sh";
const SYSTEM_PATH = "/usr/bin:/bin";
const EXECUTABLE_MODE = 0o755;
const SCRIPT_TIMEOUT_MS = 10_000;
const HEALTHY_STATUS = 0;
const UNHEALTHY_STATUS = 1;
const WGET_SUCCESS_STATUS = 0;
const WGET_SERVER_ERROR_STATUS = 8;
const DEFAULT_PORT = "3000";
const CUSTOM_PORT = "3001";
const LOOPBACK = "127.0.0.1";
const LAN_ADDRESS = "192.168.1.20";
const IPV6_ADDRESS = "fd00::20";
const IPV6_LOOPBACK = "::1";
const HOST_NAME = "unraid-mcp.local";
const PROXY_URL = "http://proxy.invalid:3128";

const FAKE_WGET = [
  "#!/bin/sh",
  `{ printf 'wget'; for arg in "$@"; do printf ' <%s>' "$arg"; done; printf '\\n'; } >> "$FAKE_CALLS"`,
  'exit "$FAKE_WGET_STATUS"',
  "",
].join("\n");

interface ScriptHarness {
  directory: string;
  binDirectory: string;
}

interface HealthcheckStart {
  env: Record<string, string>;
  wgetStatus?: number;
}

interface EnvironmentCase {
  description: string;
  env: Record<string, string>;
}

interface ProbeCase extends EnvironmentCase {
  url: string;
}

interface ScriptRun {
  status: number | null;
  stdout: string;
  stderr: string;
  calls: string[];
}

function createHarness(): ScriptHarness {
  const directory = mkdtempSync(join(tmpdir(), "docker-healthcheck-"));
  const binDirectory = join(directory, "bin");
  mkdirSync(binDirectory);
  writeFileSync(join(binDirectory, "wget"), FAKE_WGET, { mode: EXECUTABLE_MODE });
  return { directory, binDirectory };
}

function readCalls(callsPath: string): string[] {
  return readFileSync(callsPath, "utf8")
    .split("\n")
    .filter((line) => line !== "");
}

function runHealthcheck(harness: ScriptHarness, start: HealthcheckStart): ScriptRun {
  const callsPath = join(mkdtempSync(join(harness.directory, "run-")), "calls");
  writeFileSync(callsPath, "");
  const result = spawnSync(SHELL_PATH, [HEALTHCHECK_PATH], {
    encoding: "utf8",
    timeout: SCRIPT_TIMEOUT_MS,
    env: {
      ...start.env,
      PATH: `${harness.binDirectory}:${SYSTEM_PATH}`,
      FAKE_CALLS: callsPath,
      FAKE_WGET_STATUS: String(start.wgetStatus ?? WGET_SUCCESS_STATUS),
    },
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    calls: readCalls(callsPath),
  };
}

function overHttp(env: Record<string, string>): HealthcheckStart {
  return { env: { MCP_TRANSPORT: "http", ...env } };
}

function probeUrl(host: string, port: string): string {
  return `http://${host}:${port}/healthz`;
}

function directProbe(url: string): string {
  return `wget <-Y> <off> <-q> <-O> </dev/null> <${url}>`;
}

const DEFAULT_PROBE_URL = probeUrl(LOOPBACK, DEFAULT_PORT);

function expectQuietExit(run: ScriptRun, status: number, calls: string[]): void {
  expect(run.status).toBe(status);
  expect(run.stdout).toBe("");
  expect(run.stderr).toBe("");
  expect(run.calls).toEqual(calls);
}

describe("docker/healthcheck.sh", () => {
  let harness: ScriptHarness;

  beforeAll(() => {
    harness = createHarness();
  });

  afterAll(() => {
    rmSync(harness.directory, { recursive: true, force: true });
  });

  it.each<EnvironmentCase>([
    { description: "unset", env: {} },
    { description: "empty", env: { MCP_TRANSPORT: "" } },
    { description: "blank", env: { MCP_TRANSPORT: " \t\n" } },
    { description: "stdio", env: { MCP_TRANSPORT: "stdio" } },
    { description: "stdio padded with whitespace", env: { MCP_TRANSPORT: " stdio\t\n" } },
  ])("reports healthy without probing when MCP_TRANSPORT is $description", ({ env }) => {
    const start = { env };

    const run = runHealthcheck(harness, start);

    expectQuietExit(run, HEALTHY_STATUS, []);
  });

  describe("over http", () => {
    it.each([
      { description: "http", transport: "http" },
      { description: "http padded with whitespace", transport: "\thttp \n" },
    ])("probes the server when MCP_TRANSPORT is $description", ({ transport }) => {
      const start = { env: { MCP_TRANSPORT: transport } };

      const run = runHealthcheck(harness, start);

      expectQuietExit(run, HEALTHY_STATUS, [directProbe(DEFAULT_PROBE_URL)]);
    });

    it.each<ProbeCase>([
      { description: "unset", env: {}, url: DEFAULT_PROBE_URL },
      { description: "empty", env: { MCP_HTTP_PORT: "" }, url: DEFAULT_PROBE_URL },
      { description: "blank", env: { MCP_HTTP_PORT: " \t" }, url: DEFAULT_PROBE_URL },
      {
        description: CUSTOM_PORT,
        env: { MCP_HTTP_PORT: CUSTOM_PORT },
        url: probeUrl(LOOPBACK, CUSTOM_PORT),
      },
      {
        description: `${CUSTOM_PORT} padded with whitespace`,
        env: { MCP_HTTP_PORT: ` ${CUSTOM_PORT}\n` },
        url: probeUrl(LOOPBACK, CUSTOM_PORT),
      },
    ])("probes $url when MCP_HTTP_PORT is $description", ({ env, url }) => {
      const start = overHttp(env);

      const run = runHealthcheck(harness, start);

      expectQuietExit(run, HEALTHY_STATUS, [directProbe(url)]);
    });

    it.each<ProbeCase>([
      { description: "unset", env: {}, url: DEFAULT_PROBE_URL },
      { description: "empty", env: { MCP_HTTP_HOST: "" }, url: DEFAULT_PROBE_URL },
      { description: "blank", env: { MCP_HTTP_HOST: " \t" }, url: DEFAULT_PROBE_URL },
      { description: "0.0.0.0", env: { MCP_HTTP_HOST: "0.0.0.0" }, url: DEFAULT_PROBE_URL },
      { description: "::", env: { MCP_HTTP_HOST: "::" }, url: DEFAULT_PROBE_URL },
      {
        description: "0.0.0.0 padded with whitespace",
        env: { MCP_HTTP_HOST: " 0.0.0.0\t" },
        url: DEFAULT_PROBE_URL,
      },
      {
        description: ":: padded with whitespace",
        env: { MCP_HTTP_HOST: "\n:: " },
        url: DEFAULT_PROBE_URL,
      },
      {
        description: "an IPv4 address",
        env: { MCP_HTTP_HOST: LAN_ADDRESS },
        url: probeUrl(LAN_ADDRESS, DEFAULT_PORT),
      },
      {
        description: "the IPv4 loopback",
        env: { MCP_HTTP_HOST: LOOPBACK },
        url: DEFAULT_PROBE_URL,
      },
      {
        description: "an IPv6 address",
        env: { MCP_HTTP_HOST: IPV6_ADDRESS },
        url: probeUrl(`[${IPV6_ADDRESS}]`, DEFAULT_PORT),
      },
      {
        description: "the IPv6 loopback",
        env: { MCP_HTTP_HOST: IPV6_LOOPBACK },
        url: probeUrl(`[${IPV6_LOOPBACK}]`, DEFAULT_PORT),
      },
      {
        description: "an IPv6 address padded with whitespace",
        env: { MCP_HTTP_HOST: ` ${IPV6_ADDRESS}\n` },
        url: probeUrl(`[${IPV6_ADDRESS}]`, DEFAULT_PORT),
      },
      {
        description: "a host name",
        env: { MCP_HTTP_HOST: HOST_NAME },
        url: probeUrl(HOST_NAME, DEFAULT_PORT),
      },
    ])("probes $url when MCP_HTTP_HOST is $description", ({ env, url }) => {
      const start = overHttp(env);

      const run = runHealthcheck(harness, start);

      expectQuietExit(run, HEALTHY_STATUS, [directProbe(url)]);
    });

    it("probes an IPv6 address on the port MCP_HTTP_PORT names", () => {
      const start = overHttp({ MCP_HTTP_HOST: IPV6_ADDRESS, MCP_HTTP_PORT: CUSTOM_PORT });

      const run = runHealthcheck(harness, start);

      const url = probeUrl(`[${IPV6_ADDRESS}]`, CUSTOM_PORT);
      expectQuietExit(run, HEALTHY_STATUS, [directProbe(url)]);
    });

    it("tells wget to bypass a proxy set in the environment", () => {
      const proxies = { http_proxy: PROXY_URL, HTTP_PROXY: PROXY_URL };
      const start = overHttp(proxies);

      const run = runHealthcheck(harness, start);

      expectQuietExit(run, HEALTHY_STATUS, [directProbe(DEFAULT_PROBE_URL)]);
    });

    it("reports unhealthy with status 1 whatever status the failed probe ends with", () => {
      const start = { ...overHttp({}), wgetStatus: WGET_SERVER_ERROR_STATUS };

      const run = runHealthcheck(harness, start);

      expectQuietExit(run, UNHEALTHY_STATUS, [directProbe(DEFAULT_PROBE_URL)]);
    });
  });
});
