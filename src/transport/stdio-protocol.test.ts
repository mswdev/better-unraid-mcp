import { existsSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import type { Logger } from "pino";
import { describe, expect, it } from "vitest";
import type { GraphQLExecutor } from "../graphql/client.js";
import { LiveSnapshotStore } from "../graphql/live-store.js";
import type { FeedHandlers, SubscriptionFeed } from "../graphql/subscription-feed.js";
import { LiveResourceHub } from "../resources/live-resources.js";
import { buildServer } from "../server.js";
import { RequestStateStore } from "../tools/_shared/confirmation/request-state.js";
import { startStdio } from "./stdio.js";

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

async function startMockUnraidApi() {
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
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
        }),
      );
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
