import { existsSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import type { Logger } from "pino";
import { describe, expect, it, vi } from "vitest";
import type { GraphQLExecutor } from "../graphql/client.js";
import { LiveSnapshotStore } from "../graphql/live-store.js";
import type { FeedHandlers, SubscriptionFeed } from "../graphql/subscription-feed.js";
import { LiveResourceHub } from "../resources/live-resources.js";
import { buildServer } from "../server.js";
import { ToolCallTracker } from "../ToolCallTracker.js";
import { RequestStateStore } from "../tools/_shared/confirmation/request-state.js";
import { startStdio } from "./stdio.js";
import {
  createDeferred,
  createHeldTool,
  HELD_TOOL_NAME,
  waitSeveralTurns,
  watchSettled,
} from "./test-support.js";

const DIST_ENTRYPOINT = resolve("dist/index.js");

const noopLogger = {
  info() {},
  warn() {},
  error() {},
} as unknown as Logger;

function fakeFeed() {
  const subs: Array<{ handlers: FeedHandlers; stopped: boolean }> = [];
  const feed = {
    subscribe: (_query: string, _vars: unknown, handlers: FeedHandlers) => {
      const entry = { handlers, stopped: false };
      subs.push(entry);
      return () => {
        entry.stopped = true;
      };
    },
    dispose: () => {},
  } as unknown as SubscriptionFeed;
  return { feed, subs };
}

function fakeGraphql(): { client: GraphQLExecutor; calls: unknown[] } {
  const calls: unknown[] = [];
  const client: GraphQLExecutor = {
    execute: async (_doc, variables) => {
      calls.push(variables);
      return {
        docker: { start: { id: "plex", names: ["/plex"], state: "RUNNING", status: "Up" } },
      } as never;
    },
  };
  return { client, calls };
}

const ARRAY_STATUS_RESPONSE = JSON.stringify({
  data: {
    array: {
      state: "STARTED",
      capacity: { kilobytes: { free: "100", used: "100", total: "200" } },
      parityCheckStatus: {
        status: "COMPLETED",
        progress: null,
        errors: 0,
        running: false,
        paused: false,
        speed: null,
      },
      parities: [],
      disks: [],
      caches: [],
    },
  },
});

async function startMockUnraidApi() {
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(ARRAY_STATUS_RESPONSE);
    });
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const port = (server.address() as AddressInfo).port;
  return {
    apiUrl: `http://127.0.0.1:${port}/graphql`,
    close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
  };
}

describe("STDIO 2026-07-28 & legacy integration (in-process serveStdio)", () => {
  it("serves 2026-07-28 auto negotiation, input_required confirmations, and filtered subscriptions/listen", async () => {
    const { feed, subs } = fakeFeed();
    const { client: graphql, calls } = fakeGraphql();
    const liveStore = new LiveSnapshotStore(() => 1_000);
    const liveHub = new LiveResourceHub({ feed, store: liveStore });
    const requestStateStore = new RequestStateStore({ key: "0123456789abcdef0123456789abcdef" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    const handle = await startStdio({
      buildServer: (ctx) =>
        buildServer({
          client: graphql,
          shell: null,
          readOnly: false,
          schemaApiVersion: "4.37.0",
          history: null,
          feed,
          liveStore,
          liveHub,
          requestStateStore,
          era: ctx?.era,
          forwardModernNotifications: ctx?.era === "modern",
        }),
      liveHub,
      logger: noopLogger,
      transport: serverTransport,
    });

    const client = new Client(
      { name: "stdio-modern", version: "1.0.0" },
      { capabilities: { elicitation: { form: {} } }, versionNegotiation: { mode: "auto" } },
    );
    const updates: string[] = [];
    client.setNotificationHandler("notifications/resources/updated", (note) => {
      updates.push(note.params.uri);
    });
    client.setRequestHandler("elicitation/create", () => ({
      action: "accept",
      content: { confirm: true },
    }));

    await client.connect(clientTransport);
    try {
      const sub = await client.listen({ resourceSubscriptions: ["unraid://live/array"] });
      expect(subs).toHaveLength(1);
      subs[0].handlers.onData({ arrayState: "STARTED" });
      await new Promise((r) => setTimeout(r, 25));
      expect(updates).toEqual(["unraid://live/array"]);

      await sub.close();
      await new Promise((r) => setTimeout(r, 25));
      expect(subs[0].stopped).toBe(true);

      const toolResult = await client.callTool({
        name: "docker_container_action",
        arguments: { id: "plex", action: "start" },
      });
      expect(toolResult.isError).toBeUndefined();
      expect(calls).toHaveLength(1);
    } finally {
      await client.close();
      await handle.close();
    }
  });

  it("falls back transparently to 2025 initialize & legacy elicitation/create shim", async () => {
    const { feed, subs } = fakeFeed();
    const { client: graphql, calls } = fakeGraphql();
    const liveStore = new LiveSnapshotStore(() => 1_000);
    const liveHub = new LiveResourceHub({ feed, store: liveStore });
    const requestStateStore = new RequestStateStore({ key: "0123456789abcdef0123456789abcdef" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    const handle = await startStdio({
      buildServer: (ctx) =>
        buildServer({
          client: graphql,
          shell: null,
          readOnly: false,
          schemaApiVersion: "4.37.0",
          history: null,
          feed,
          liveStore,
          liveHub,
          requestStateStore,
          era: ctx?.era,
          forwardModernNotifications: ctx?.era === "modern",
        }),
      liveHub,
      logger: noopLogger,
      transport: serverTransport,
    });

    const client = new Client(
      { name: "stdio-legacy", version: "1.0.0" },
      { capabilities: { elicitation: {} } },
    );
    client.setRequestHandler("elicitation/create", () => ({
      action: "accept",
      content: { confirm: true },
    }));
    const updates: string[] = [];
    client.setNotificationHandler("notifications/resources/updated", (note) => {
      updates.push(note.params.uri);
    });

    await client.connect(clientTransport);
    try {
      await client.subscribeResource({ uri: "unraid://live/array" });
      subs[0].handlers.onData({ arrayState: "STARTED" });
      await new Promise((r) => setTimeout(r, 25));
      expect(updates).toEqual(["unraid://live/array"]);

      const toolResult = await client.callTool({
        name: "docker_container_action",
        arguments: { id: "plex", action: "start" },
      });
      expect(toolResult.isError).toBeUndefined();
      expect(calls).toHaveLength(1);
    } finally {
      await client.close();
      await handle.close();
    }
  });
});

describe("Spawned dist/index.js STDIO protocol tests", () => {
  it("serves modern 2026-07-28 and legacy 2025 clients over spawned child stdio with stderr-only logging", async () => {
    expect(existsSync(DIST_ENTRYPOINT)).toBe(true);
    const mockApi = await startMockUnraidApi();
    try {
      for (const negotiation of [
        { mode: "auto" as const },
        { mode: { pin: "2026-07-28" as const } },
        undefined,
      ]) {
        const stderrChunks: string[] = [];
        const transport = new StdioClientTransport({
          command: process.execPath,
          args: [DIST_ENTRYPOINT],
          env: {
            ...process.env,
            UNRAID_API_URL: mockApi.apiUrl,
            UNRAID_API_KEY: "test-api-key",
            MCP_TRANSPORT: "stdio",
            LOG_LEVEL: "info",
          },
          stderr: "pipe",
        });
        transport.stderr?.on("data", (chunk) => stderrChunks.push(String(chunk)));

        const client = new Client(
          { name: "spawn-test", version: "1.0.0" },
          negotiation ? { versionNegotiation: negotiation } : undefined,
        );
        await client.connect(transport);
        try {
          const tools = await client.listTools();
          expect(tools.tools.some((t) => t.name === "array_status")).toBe(true);
          const status = await client.callTool({ name: "array_status", arguments: {} });
          expect(status.content).not.toHaveLength(0);
          expect(JSON.stringify(status.content)).toContain("STARTED");
          expect(status.isError).toBeUndefined();
        } finally {
          await client.close();
        }
        expect(stderrChunks.join("")).toContain("better-unraid-mcp ready (stdio transport)");
      }
    } finally {
      await mockApi.close();
    }
  }, 15_000);
});

const HELD_RESULT_TEXT = "held tool finished";

async function startDrainingStdio() {
  const toolCalls = new ToolCallTracker();
  const held = createHeldTool(HELD_RESULT_TEXT);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const handle = await startStdio({
    buildServer: (ctx) => {
      const server = buildServer({
        client: fakeGraphql().client,
        shell: null,
        readOnly: false,
        schemaApiVersion: "4.37.0",
        toolCalls,
        era: ctx?.era,
        forwardModernNotifications: ctx?.era === "modern",
      });
      held.register(server);
      return server;
    },
    logger: noopLogger,
    transport: serverTransport,
  });
  return { handle, toolCalls, held, clientTransport };
}

describe("STDIO shutdown drain (in-process serveStdio)", () => {
  it.each([
    { label: "a 2026-07-28 client", negotiation: { mode: "auto" as const } },
    { label: "a 2025-era client", negotiation: undefined },
  ])(
    "delivers the result of a running call to $label when the server drains and then closes",
    async ({ negotiation }) => {
      const stdio = await startDrainingStdio();
      const client = new Client(
        { name: "draining-client", version: "1.0.0" },
        negotiation ? { versionNegotiation: negotiation } : undefined,
      );
      await client.connect(stdio.clientTransport);
      const pending = client.callTool({ name: HELD_TOOL_NAME, arguments: {} });
      await stdio.held.started.promise;

      const draining = watchSettled(stdio.toolCalls.drain());
      await waitSeveralTurns();
      const isDrainedWhileRunning = draining.isSettled();
      stdio.held.release.resolve();
      await draining.settled;
      await stdio.handle.close();
      const result = await pending;

      expect(isDrainedWhileRunning).toBe(false);
      expect(result.content).toEqual([{ type: "text", text: HELD_RESULT_TEXT }]);
    },
  );
});

const ARRAY_STATUS_OPERATION = "ArrayStatus";
const SPAWNED_SHUTDOWN_TIMEOUT_MS = 15_000;

async function startHoldingUnraidApi() {
  const queried = createDeferred();
  const release = createDeferred();
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", async () => {
      if (Buffer.concat(chunks).toString("utf8").includes(ARRAY_STATUS_OPERATION)) {
        queried.resolve();
      }
      await release.promise;
      res.writeHead(200, { "content-type": "application/json" }).end(ARRAY_STATUS_RESPONSE);
    });
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const port = (server.address() as AddressInfo).port;
  const close = () =>
    new Promise<void>((resolveClose) => {
      server.close(() => resolveClose());
      server.closeAllConnections();
    });
  return { apiUrl: `http://127.0.0.1:${port}/graphql`, queried, release, close };
}

function spawnStdioServer(apiUrl: string) {
  const stderrChunks: string[] = [];
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [DIST_ENTRYPOINT],
    env: {
      ...process.env,
      UNRAID_API_URL: apiUrl,
      UNRAID_API_KEY: "test-api-key",
      MCP_TRANSPORT: "stdio",
      LOG_LEVEL: "info",
    },
    stderr: "pipe",
  });
  transport.stderr?.on("data", (chunk) => stderrChunks.push(String(chunk)));
  return { transport, stderr: () => stderrChunks.join("") };
}

function sendSigterm(transport: StdioClientTransport): void {
  const pid = transport.pid;
  if (pid === null) {
    throw new Error("The spawned server has no process id");
  }
  process.kill(pid, "SIGTERM");
}

describe("Spawned dist/index.js shutdown", () => {
  it(
    "finishes a running tool call, sends its result and exits cleanly on SIGTERM",
    async () => {
      const mockApi = await startHoldingUnraidApi();
      const spawned = spawnStdioServer(mockApi.apiUrl);
      const client = new Client({ name: "spawn-shutdown-test", version: "1.0.0" });
      const exited = new Promise<void>((resolveExit) => {
        client.onclose = () => resolveExit();
      });
      await client.connect(spawned.transport);
      try {
        const pending = client.callTool({ name: "array_status", arguments: {} });
        await mockApi.queried.promise;

        sendSigterm(spawned.transport);
        await vi.waitFor(() =>
          expect(spawned.stderr()).toContain("Received SIGTERM; shutting down"),
        );
        mockApi.release.resolve();
        const status = await pending;
        await exited;

        expect(JSON.stringify(status.content)).toContain("STARTED");
        expect(status.isError).toBeUndefined();
        expect(spawned.stderr()).not.toContain("did not finish");
        expect(spawned.stderr()).not.toContain("Failed to close");
      } finally {
        await client.close();
        await mockApi.close();
      }
    },
    SPAWNED_SHUTDOWN_TIMEOUT_MS,
  );
});
