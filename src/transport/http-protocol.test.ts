import { createServer, type Server as HttpServer, type ServerResponse } from "node:http";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { Logger } from "pino";
import { describe, expect, it, vi } from "vitest";
import type { GraphQLExecutor } from "../graphql/client.js";
import { LiveSnapshotStore } from "../graphql/live-store.js";
import type { FeedHandlers, SubscriptionFeed } from "../graphql/subscription-feed.js";
import { LiveResourceHub } from "../resources/live-resources.js";
import { buildServer } from "../server.js";
import { ToolCallTracker } from "../ToolCallTracker.js";
import { RequestStateStore } from "../tools/_shared/confirmation/request-state.js";
import { clearSecretValues, registerSecretValues } from "../tools/_shared/redact.js";
import { AuthFailureTracker } from "./AuthFailureTracker.js";
import { startHttp } from "./http.js";
import { SessionStore } from "./http-sessions.js";
import {
  createHeldTool,
  createSlowToolServer,
  HELD_TOOL_NAME,
  SLOW_TOOL_NAME,
  SLOW_TOOL_OUTPUT,
  waitSeveralTurns,
  watchSettled,
} from "./test-support.js";

const noopLogger = {
  info() {},
  warn() {},
  error() {},
} as unknown as Logger;

function fakeFeed() {
  const subs: Array<{
    query: string;
    variables?: Record<string, unknown>;
    handlers: FeedHandlers;
    stopped: boolean;
  }> = [];
  const feed = {
    subscribe: (
      query: string,
      variables: Record<string, unknown> | undefined,
      handlers: FeedHandlers,
    ) => {
      const entry = { query, variables, handlers, stopped: false };
      subs.push(entry);
      return () => {
        entry.stopped = true;
      };
    },
    dispose: () => {},
  } as unknown as SubscriptionFeed;
  return { feed, subs };
}

function fakeGraphql(): { client: GraphQLExecutor; calls: Array<{ variables: unknown }> } {
  const calls: Array<{ variables: unknown }> = [];
  const client: GraphQLExecutor = {
    execute: async (_doc, variables) => {
      calls.push({ variables });
      return {
        docker: {
          start: { id: "plex", names: ["/plex"], state: "RUNNING", status: "Up" },
        },
        array: {
          setState: { state: "STOPPED" },
        },
      } as never;
    },
  };
  return { client, calls };
}

function mcpUrlOf(nodeServer: HttpServer | undefined): URL {
  const address = nodeServer?.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected TCP server address");
  }
  return new URL(`http://127.0.0.1:${address.port}/mcp`);
}

type HarnessOptions = {
  sessions?: boolean;
  allowedHosts?: string[];
  bearerToken?: string;
  now?: () => number;
};

async function startRealHttpHarness(options: HarnessOptions = {}) {
  const { feed, subs } = fakeFeed();
  const { client, calls } = fakeGraphql();
  const liveStore = new LiveSnapshotStore(() => 1_000);
  const liveHub = new LiveResourceHub({ feed, store: liveStore });
  const requestStateStore = new RequestStateStore({
    key: "0123456789abcdef0123456789abcdef",
  });

  const makeRegistry = (era?: "legacy" | "modern") => ({
    client,
    shell: null,
    readOnly: false,
    schemaApiVersion: "4.37.0",
    history: null,
    feed,
    liveStore,
    liveHub,
    requestStateStore,
    era,
    forwardModernNotifications: false,
  });

  const sessionStore = options.sessions
    ? new SessionStore({
        buildServer: () => buildServer(makeRegistry("legacy")),
        logger: noopLogger,
      })
    : undefined;

  let nodeServer: HttpServer | undefined;
  const handle = await startHttp(
    {
      buildServer: (ctx) => buildServer(makeRegistry(ctx?.era)),
      port: 0,
      host: "127.0.0.1",
      allowedHosts: options.allowedHosts,
      bearerToken: options.bearerToken,
      authFailures: new AuthFailureTracker({ logger: noopLogger, now: options.now ?? Date.now }),
      sessionStore,
      liveHub,
      logger: noopLogger,
    },
    (listener) => {
      nodeServer = createServer(listener);
      return nodeServer;
    },
  );
  return {
    baseUrl: mcpUrlOf(nodeServer),
    subs,
    calls,
    liveStore,
    sessionStore,
    close: handle.close,
  };
}

function modernHeaders(extra: Record<string, string> = {}) {
  return {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2026-07-28",
    ...extra,
  };
}

function modernMeta(capabilities: Record<string, unknown> = {}) {
  return {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientCapabilities": capabilities,
    "io.modelcontextprotocol/clientInfo": { name: "wire-client", version: "1.0.0" },
  };
}

const SSE_DATA_PREFIX = "data: ";

async function readJsonRpcMessage(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  if (!response.headers.get("content-type")?.startsWith("text/event-stream")) {
    return JSON.parse(text) as Record<string, unknown>;
  }
  const dataLines = text.split("\n").filter((line) => line.startsWith(SSE_DATA_PREFIX));
  return JSON.parse(dataLines.at(-1)?.slice(SSE_DATA_PREFIX.length) ?? "null") as Record<
    string,
    unknown
  >;
}

function postDiscover(baseUrl: URL, extraHeaders: Record<string, string>): Promise<Response> {
  return fetch(baseUrl, {
    method: "POST",
    headers: modernHeaders({ "mcp-method": "server/discover", ...extraHeaders }),
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "server/discover",
      params: { _meta: modernMeta() },
    }),
  });
}

describe("HTTP 2026-07-28 protocol integration", () => {
  it("negotiates 2026-07-28 in auto & pinned modes and serves stateless discovery, tools, resources, prompts", async () => {
    const server = await startRealHttpHarness();
    try {
      const autoClient = new Client(
        { name: "auto-client", version: "1.0.0" },
        { versionNegotiation: { mode: "auto" } },
      );
      const autoTransport = new StreamableHTTPClientTransport(server.baseUrl);
      await autoClient.connect(autoTransport);
      try {
        expect(autoTransport.sessionId).toBeUndefined();
        expect(autoClient.getServerCapabilities()?.resources?.subscribe).toBe(true);
        const tools = await autoClient.listTools();
        const resources = await autoClient.listResources();
        const prompts = await autoClient.listPrompts();
        expect(tools.tools.some((t) => t.name === "docker_container_action")).toBe(true);
        expect(resources.resources.some((r) => r.uri === "unraid://live/array")).toBe(true);
        expect(prompts.prompts.length).toBeGreaterThan(0);
      } finally {
        await autoClient.close();
      }

      const pinnedClient = new Client(
        { name: "pinned-client", version: "1.0.0" },
        { versionNegotiation: { mode: { pin: "2026-07-28" } } },
      );
      const pinnedTransport = new StreamableHTTPClientTransport(server.baseUrl);
      await pinnedClient.connect(pinnedTransport);
      try {
        expect(pinnedTransport.sessionId).toBeUndefined();
        expect(pinnedClient.getServerVersion()?.name).toBe("better-unraid-mcp");
      } finally {
        await pinnedClient.close();
      }
    } finally {
      await server.close();
    }
  });

  it("enforces _meta, header/body matching, Host allow-list, bearer auth, and 413 body limit on raw HTTP", async () => {
    const server = await startRealHttpHarness({
      allowedHosts: ["127.0.0.1"],
      bearerToken: "top-secret-token",
    });
    try {
      // Missing bearer -> 401
      const unauth = await fetch(server.baseUrl, {
        method: "POST",
        headers: modernHeaders({ "mcp-method": "server/discover" }),
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover", params: {} }),
      });
      expect(unauth.status).toBe(401);

      const authHeader = { authorization: "Bearer top-secret-token" };
      // Valid discover -> no mcp-session-id + _meta.serverInfo present
      const discoverRes = await postDiscover(server.baseUrl, authHeader);
      expect(discoverRes.status).toBe(200);
      expect(discoverRes.headers.get("mcp-session-id")).toBeNull();
      const discoverJson = (await readJsonRpcMessage(discoverRes)) as {
        result: { _meta?: Record<string, unknown> };
      };
      expect(discoverJson.result._meta?.["io.modelcontextprotocol/serverInfo"]).toBeDefined();

      // Missing _meta -> -32602
      const badMeta = await fetch(server.baseUrl, {
        method: "POST",
        headers: modernHeaders({ ...authHeader, "mcp-method": "tools/list" }),
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }),
      });
      expect(badMeta.status).toBe(400);
      expect(((await badMeta.json()) as { error: { code: number } }).error.code).toBe(-32602);

      // Method header mismatch -> -32020
      const mismatch = await fetch(server.baseUrl, {
        method: "POST",
        headers: modernHeaders({ ...authHeader, "mcp-method": "prompts/list" }),
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/list",
          params: { _meta: modernMeta() },
        }),
      });
      expect(mismatch.status).toBe(400);
      expect(((await mismatch.json()) as { error: { code: number } }).error.code).toBe(-32020);

      // Unsupported protocol version
      const badVer = await fetch(server.baseUrl, {
        method: "POST",
        headers: modernHeaders({
          ...authHeader,
          "mcp-protocol-version": "2099-01-01",
          "mcp-method": "server/discover",
        }),
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 5,
          method: "server/discover",
          params: {
            _meta: {
              ...modernMeta(),
              "io.modelcontextprotocol/protocolVersion": "2099-01-01",
            },
          },
        }),
      });
      expect(badVer.status).toBe(400);

      // Oversized body -> 413
      const huge = await fetch(server.baseUrl, {
        method: "POST",
        headers: modernHeaders({ ...authHeader, "mcp-method": "tools/list" }),
        body: "x".repeat(1_050_000),
      });
      expect(huge.status).toBe(413);
    } finally {
      await server.close();
    }
  });

  it("answers a 2026-07-28 server/discover as an SSE stream", async () => {
    const server = await startRealHttpHarness();
    try {
      const discover = await postDiscover(server.baseUrl, {});

      expect(discover.status).toBe(200);
      expect(discover.headers.get("content-type")).toBe("text/event-stream");
    } finally {
      await server.close();
    }
  });

  it("throttles repeated wrong tokens on the wire while missing credentials get 401 and the valid token works", async () => {
    const server = await startRealHttpHarness({ bearerToken: "top-secret-token", now: () => 0 });
    try {
      const wrongToken = { authorization: "Bearer wrong-token" };
      const wrongStatuses: number[] = [];

      for (let attempt = 0; attempt < 10; attempt += 1) {
        wrongStatuses.push((await postDiscover(server.baseUrl, wrongToken)).status);
      }
      const throttled = await postDiscover(server.baseUrl, wrongToken);
      const missing = await postDiscover(server.baseUrl, {});
      const valid = await postDiscover(server.baseUrl, {
        authorization: "Bearer top-secret-token",
      });

      expect(wrongStatuses).toEqual(Array(10).fill(401));
      expect(throttled.status).toBe(429);
      expect(throttled.headers.get("retry-after")).toBe("60");
      expect(((await throttled.json()) as { error: { code: number } }).error.code).toBe(-32000);
      expect(missing.status).toBe(401);
      expect(missing.headers.get("www-authenticate")).toBe("Bearer");
      expect(valid.status).toBe(200);
    } finally {
      await server.close();
    }
  });

  it("answers GET and HEAD /healthz on the wire without the Host allow-list, bearer auth, or upstream calls", async () => {
    const server = await startRealHttpHarness({
      allowedHosts: ["unraid.example"],
      bearerToken: "top-secret-token",
    });
    try {
      const healthUrl = new URL("/healthz", server.baseUrl);

      const blockedMcp = await fetch(server.baseUrl, {
        method: "POST",
        headers: modernHeaders({ "mcp-method": "server/discover" }),
        body: "{}",
      });
      const get = await fetch(healthUrl);
      const head = await fetch(healthUrl, { method: "HEAD" });

      expect(blockedMcp.status).toBe(403);
      expect(get.status).toBe(200);
      expect(get.headers.get("content-type")).toBe("application/json");
      expect(get.headers.get("cache-control")).toBe("no-store");
      expect(await get.json()).toEqual({ status: "ok" });
      expect(head.status).toBe(200);
      expect(head.headers.get("cache-control")).toBe("no-store");
      expect(await head.text()).toBe("");
      expect(server.calls).toHaveLength(0);
    } finally {
      await server.close();
    }
  });

  it("answers other methods on /healthz on the wire with 405 and Allow: GET, HEAD", async () => {
    const server = await startRealHttpHarness({
      allowedHosts: ["unraid.example"],
      bearerToken: "top-secret-token",
    });
    try {
      const healthUrl = new URL("/healthz", server.baseUrl);

      const post = await fetch(healthUrl, { method: "POST" });

      expect(post.status).toBe(405);
      expect(post.headers.get("allow")).toBe("GET, HEAD");
      expect(await post.text()).toBe("");
      expect(server.calls).toHaveLength(0);
    } finally {
      await server.close();
    }
  });

  it("answers /healthz on the wire in unauthenticated mode", async () => {
    const server = await startRealHttpHarness();
    try {
      const healthUrl = new URL("/healthz", server.baseUrl);

      const get = await fetch(healthUrl);

      expect(get.status).toBe(200);
      expect(await get.json()).toEqual({ status: "ok" });
    } finally {
      await server.close();
    }
  });

  it("answers unserved /mcp methods on the wire with 405 and Allow: POST before Host and auth checks", async () => {
    const server = await startRealHttpHarness({
      allowedHosts: ["unraid.example"],
      bearerToken: "top-secret-token",
    });
    try {
      const get = await fetch(server.baseUrl);
      const blockedPost = await fetch(server.baseUrl, {
        method: "POST",
        headers: modernHeaders({ "mcp-method": "server/discover" }),
        body: "{}",
      });
      const otherPath = await fetch(new URL("/other", server.baseUrl));

      expect(get.status).toBe(405);
      expect(get.headers.get("allow")).toBe("POST");
      expect(((await get.json()) as { error: { code: number } }).error.code).toBe(-32000);
      expect(blockedPost.status).toBe(403);
      expect(otherPath.status).toBe(404);
      expect(await otherPath.json()).toEqual({ error: "Not found. POST JSON-RPC to /mcp." });
    } finally {
      await server.close();
    }
  });

  it("answers unserved /mcp methods on the wire with 405 and Allow: POST, GET, DELETE when sessions are on", async () => {
    const server = await startRealHttpHarness({
      sessions: true,
      allowedHosts: ["unraid.example"],
      bearerToken: "top-secret-token",
    });
    try {
      const put = await fetch(server.baseUrl, { method: "PUT", body: "{}" });
      const blockedGet = await fetch(server.baseUrl);

      expect(put.status).toBe(405);
      expect(put.headers.get("allow")).toBe("POST, GET, DELETE");
      expect(blockedGet.status).toBe(403);
    } finally {
      await server.close();
    }
  });

  it("handles 2026-07-28 input_required accept, decline, fallback without capability, and requestState tamper/replay/target binding", async () => {
    const server = await startRealHttpHarness();
    try {
      // 1. Auto-fulfill accept (tier-1 & tier-2)
      let nextDecision: {
        action: "accept" | "decline" | "cancel";
        content?: Record<string, boolean>;
      } = {
        action: "accept",
        content: { confirm: true },
      };
      const elicitingClient = new Client(
        { name: "elicit-client", version: "1.0.0" },
        { capabilities: { elicitation: { form: {} } }, versionNegotiation: { mode: "auto" } },
      );
      elicitingClient.setRequestHandler("elicitation/create", () => nextDecision);
      await elicitingClient.connect(new StreamableHTTPClientTransport(server.baseUrl));
      try {
        const res = await elicitingClient.callTool({
          name: "docker_container_action",
          arguments: { id: "plex", action: "start" },
        });
        expect(res.isError).toBeUndefined();
        expect(server.calls).toHaveLength(1);

        nextDecision = { action: "decline" };
        const declined = await elicitingClient.callTool({
          name: "docker_container_action",
          arguments: { id: "plex", action: "stop" },
        });
        expect(declined.isError).toBe(true);
        expect(server.calls).toHaveLength(1);
      } finally {
        await elicitingClient.close();
      }

      // 2. Client WITHOUT form elicitation capability -> clean argument-mode refusal copy (no -32021)
      const nonEliciting = new Client(
        { name: "plain-client", version: "1.0.0" },
        { capabilities: { elicitation: { url: {} } }, versionNegotiation: { mode: "auto" } },
      );
      await nonEliciting.connect(new StreamableHTTPClientTransport(server.baseUrl));
      try {
        const fallback = await nonEliciting.callTool({
          name: "array_action",
          arguments: { action: "stop" },
        });
        expect(fallback.isError).toBe(true);
        expect(JSON.stringify(fallback.content)).toContain("acknowledge_risk");
      } finally {
        await nonEliciting.close();
      }

      // 3. Raw wire security checks: mint requestState via round 1 call
      const callRound = async (id: number, bodyParams: Record<string, unknown>) => {
        const toolName = String(bodyParams.name ?? "");
        const resp = await fetch(server.baseUrl, {
          method: "POST",
          headers: modernHeaders({ "mcp-method": "tools/call", "mcp-name": toolName }),
          body: JSON.stringify({
            jsonrpc: "2.0",
            id,
            method: "tools/call",
            params: { _meta: modernMeta({ elicitation: { form: {} } }), ...bodyParams },
          }),
        });
        return { status: resp.status, body: await readJsonRpcMessage(resp) };
      };

      const round1 = await callRound(10, {
        name: "docker_container_action",
        arguments: { id: "plex", action: "start" },
      });
      expect(round1.body.error).toBeUndefined();
      const r1Result = round1.body.result as {
        inputRequests?: Record<string, unknown>;
        requestState: string;
      };
      expect(r1Result.inputRequests?.confirm).toBeDefined();
      expect(r1Result.requestState).toEqual(expect.any(String));
      const validState = r1Result.requestState;

      // 3a. Forged inputResponses WITHOUT requestState -> refused, 0 mutations
      const forged = await callRound(11, {
        name: "docker_container_action",
        arguments: { id: "plex", action: "start" },
        inputResponses: { confirm: { action: "accept", content: { confirm: true } } },
      });
      expect((forged.body.result as { isError?: boolean }).isError).toBe(true);
      expect(server.calls).toHaveLength(1);

      // 3b. Tampered requestState -> -32602 Invalid or expired requestState
      const macIdx = validState.lastIndexOf(".") + 1;
      const flipped = validState[macIdx] === "A" ? "B" : "A";
      const tampered = await callRound(12, {
        name: "docker_container_action",
        arguments: { id: "plex", action: "start" },
        requestState: `${validState.slice(0, macIdx)}${flipped}${validState.slice(macIdx + 1)}`,
        inputResponses: { confirm: { action: "accept", content: { confirm: true } } },
      });
      expect((tampered.body.error as { code: number }).code).toBe(-32602);
      expect(server.calls).toHaveLength(1);

      // 3c. Cross-target replay of unused validState -> refused AND consumes nonce
      const wrongTarget = await callRound(13, {
        name: "docker_container_action",
        arguments: { id: "postgres", action: "start" },
        requestState: validState,
        inputResponses: { confirm: { action: "accept", content: { confirm: true } } },
      });
      expect((wrongTarget.body.result as { isError?: boolean }).isError).toBe(true);
      expect(server.calls).toHaveLength(1);

      // 3d. Replaying that burned validState on its real target -> -32602
      const replay = await callRound(14, {
        name: "docker_container_action",
        arguments: { id: "plex", action: "start" },
        requestState: validState,
        inputResponses: { confirm: { action: "accept", content: { confirm: true } } },
      });
      expect((replay.body.error as { code: number }).code).toBe(-32602);
      expect(server.calls).toHaveLength(1);
    } finally {
      await server.close();
    }
  });

  it("streams subscriptions/listen updates over stateless HTTP with filtering, redaction, and clean teardown", async () => {
    registerSecretValues(["super-secret-http-token"]);
    const server = await startRealHttpHarness();
    try {
      const client = new Client(
        { name: "listen-client", version: "1.0.0" },
        { versionNegotiation: { mode: "auto" } },
      );
      const updates: string[] = [];
      client.setNotificationHandler("notifications/resources/updated", (note) => {
        updates.push(note.params.uri);
      });
      await client.connect(new StreamableHTTPClientTransport(server.baseUrl));
      try {
        const subscription = await client.listen({
          resourceSubscriptions: ["unraid://live/array", "unraid://live/ups"],
        });
        expect(server.subs).toHaveLength(2);
        expect(server.subs.every((s) => !s.stopped)).toBe(true);

        server.subs[0].handlers.onData({ arrayState: "super-secret-http-token" });
        await new Promise((r) => setTimeout(r, 25));
        expect(updates).toEqual(["unraid://live/array"]);

        const read = await client.readResource({ uri: "unraid://live/array" });
        const text = (read.contents[0] as { text: string }).text;
        expect(text).toContain("[redacted]");
        expect(text).not.toContain("super-secret-http-token");

        await subscription.close();
        await new Promise((r) => setTimeout(r, 25));
        expect(server.subs.every((s) => s.stopped)).toBe(true);
      } finally {
        await client.close();
      }
    } finally {
      clearSecretValues();
      await server.close();
    }
  });

  it("serves both stateful legacy sessions and stateless modern clients concurrently when MCP_HTTP_SESSIONS=true", async () => {
    const server = await startRealHttpHarness({ sessions: true });
    try {
      // Legacy client (default versionNegotiation -> initialize + mcp-session-id + elicitation/create push)
      const legacyClient = new Client(
        { name: "legacy-client", version: "1.0.0" },
        { capabilities: { elicitation: {} } },
      );
      legacyClient.setRequestHandler("elicitation/create", () => ({
        action: "accept",
        content: { confirm: true },
      }));
      const legacyTransport = new StreamableHTTPClientTransport(server.baseUrl);
      await legacyClient.connect(legacyTransport);
      try {
        expect(legacyTransport.sessionId).toBeDefined();
        expect(server.sessionStore?.size()).toBe(1);

        // Concurrent modern client on same endpoint does NOT create a session entry
        const modernClient = new Client(
          { name: "modern-client", version: "1.0.0" },
          { versionNegotiation: { mode: "auto" } },
        );
        const modernTransport = new StreamableHTTPClientTransport(server.baseUrl);
        await modernClient.connect(modernTransport);
        try {
          expect(modernTransport.sessionId).toBeUndefined();
          expect(server.sessionStore?.size()).toBe(1);
        } finally {
          await modernClient.close();
        }

        // Legacy interactive confirmation shim runs elicitation/create over session SSE
        const res = await legacyClient.callTool({
          name: "docker_container_action",
          arguments: { id: "plex", action: "start" },
        });
        expect(res.isError).toBeUndefined();
        expect(server.calls).toHaveLength(1);
      } finally {
        await legacyTransport.terminateSession().catch(() => {});
        await legacyClient.close();
      }
    } finally {
      await server.close();
    }
  });
});

const CLIENT_KEEP_ALIVE_MS = 5;
const MODERN_PROTOCOL_VERSION = "2026-07-28";
const KEEP_ALIVE_FRAME = ": keepalive";

type ResponseWrite = (chunk: string | Uint8Array, ...rest: unknown[]) => boolean;

function keepAliveWatch() {
  let onNextKeepAlive: () => void = () => {};
  const tap = (response: ServerResponse) => {
    const write = response.write.bind(response) as ResponseWrite;
    const tappedWrite: ResponseWrite = (chunk, ...rest) => {
      if (Buffer.from(chunk).toString("utf8").includes(KEEP_ALIVE_FRAME)) {
        onNextKeepAlive();
      }
      return write(chunk, ...rest);
    };
    response.write = tappedWrite as ServerResponse["write"];
  };
  const nextKeepAlive = () =>
    new Promise<void>((resolve) => {
      onNextKeepAlive = resolve;
    });
  return { tap, nextKeepAlive };
}

async function startSlowToolHarness() {
  const slow = createSlowToolServer();
  const watch = keepAliveWatch();
  let nodeServer: HttpServer | undefined;
  const handle = await startHttp(
    {
      buildServer: slow.build,
      port: 0,
      host: "127.0.0.1",
      keepAliveMs: CLIENT_KEEP_ALIVE_MS,
      authFailures: new AuthFailureTracker({ logger: noopLogger, now: Date.now }),
      logger: noopLogger,
    },
    (listener) => {
      nodeServer = createServer((request, response) => {
        watch.tap(response);
        listener(request, response);
      });
      return nodeServer;
    },
  );
  return {
    baseUrl: mcpUrlOf(nodeServer),
    slow,
    nextKeepAlive: watch.nextKeepAlive,
    close: handle.close,
  };
}

type SlowToolHarness = Awaited<ReturnType<typeof startSlowToolHarness>>;

async function callSlowToolAcrossKeepAlive(harness: SlowToolHarness, client: Client) {
  const pending = client.callTool({ name: SLOW_TOOL_NAME, arguments: {} });
  await harness.slow.started.promise;
  await harness.nextKeepAlive();
  harness.slow.release.resolve();
  return pending;
}

describe("HTTP slow tool calls", () => {
  it("delivers a slow tool result to a 2026-07-28 client after keep-alive comments", async () => {
    const harness = await startSlowToolHarness();
    const client = new Client(
      { name: "modern-client", version: "1.0.0" },
      { versionNegotiation: { mode: "auto" } },
    );
    const transport = new StreamableHTTPClientTransport(harness.baseUrl);
    try {
      await client.connect(transport);

      const result = await callSlowToolAcrossKeepAlive(harness, client);

      expect(transport.protocolVersion).toBe(MODERN_PROTOCOL_VERSION);
      expect(result.content).toEqual([{ type: "text", text: SLOW_TOOL_OUTPUT }]);
    } finally {
      await client.close();
      await harness.close();
    }
  });

  it("delivers a slow tool result to a 2025-era client on the stateless endpoint after keep-alive comments", async () => {
    const harness = await startSlowToolHarness();
    const client = new Client({ name: "legacy-client", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(harness.baseUrl);
    try {
      await client.connect(transport);

      const result = await callSlowToolAcrossKeepAlive(harness, client);

      expect(transport.protocolVersion).toMatch(/^2025-/);
      expect(transport.sessionId).toBeUndefined();
      expect(result.content).toEqual([{ type: "text", text: SLOW_TOOL_OUTPUT }]);
    } finally {
      await client.close();
      await harness.close();
    }
  });

  it("closes while a 2025-era tool call on the stateless endpoint is still streaming", async () => {
    const harness = await startSlowToolHarness();
    const response = await postLegacySlowToolCall(harness.baseUrl);
    await harness.slow.started.promise;
    await harness.nextKeepAlive();

    await harness.close();

    expect(response.headers.get("content-type")).toContain("text/event-stream");
    await expect(response.text()).rejects.toThrow();
  });
});

function postLegacySlowToolCall(baseUrl: URL): Promise<Response> {
  return fetch(baseUrl, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: SLOW_TOOL_NAME, arguments: {} },
    }),
  });
}

describe("HTTP handle close order", () => {
  it("ends an open subscriptions/listen stream with its final result when the handle closes", async () => {
    const server = await startRealHttpHarness();
    const response = await fetch(server.baseUrl, {
      method: "POST",
      headers: modernHeaders({ "mcp-method": "subscriptions/listen" }),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "subscriptions/listen",
        params: {
          _meta: modernMeta(),
          notifications: { resourceSubscriptions: ["unraid://live/array"] },
        },
      }),
    });
    await vi.waitFor(() => expect(server.subs).toHaveLength(1));

    await server.close();

    const message = await readJsonRpcMessage(response);
    expect(message.result).toMatchObject({ resultType: "complete" });
  });
});

const LARGE_RESULT_CHARS = 2_000_000;

async function startDrainingHarness(mode: { sessions: boolean }) {
  const toolCalls = new ToolCallTracker();
  const large = createHeldTool("x".repeat(LARGE_RESULT_CHARS));
  const build = (era?: "legacy" | "modern") => {
    const server = buildServer({
      client: fakeGraphql().client,
      shell: null,
      readOnly: false,
      schemaApiVersion: "4.37.0",
      toolCalls,
      era,
    });
    large.register(server);
    return server;
  };
  const sessionStore = mode.sessions
    ? new SessionStore({ buildServer: () => build("legacy"), logger: noopLogger })
    : undefined;
  let nodeServer: HttpServer | undefined;
  const handle = await startHttp(
    {
      buildServer: (ctx) => build(ctx?.era),
      port: 0,
      host: "127.0.0.1",
      authFailures: new AuthFailureTracker({ logger: noopLogger, now: Date.now }),
      sessionStore,
      toolCalls,
      logger: noopLogger,
    },
    (listener) => {
      nodeServer = createServer(listener);
      return nodeServer;
    },
  );
  return { baseUrl: mcpUrlOf(nodeServer), toolCalls, large, close: handle.close };
}

type DrainingHarness = Awaited<ReturnType<typeof startDrainingHarness>>;

async function drainThenCloseDuringCall(harness: DrainingHarness, client: Client) {
  const pending = client.callTool({ name: HELD_TOOL_NAME, arguments: {} });
  await harness.large.started.promise;
  const draining = watchSettled(harness.toolCalls.drain());
  await waitSeveralTurns();
  const isDrainedWhileRunning = draining.isSettled();
  harness.large.release.resolve();
  await draining.settled;
  await harness.close();
  return { result: await pending, isDrainedWhileRunning };
}

describe("HTTP shutdown drain", () => {
  it.each([
    { label: "a 2026-07-28 client", sessions: false, negotiation: { mode: "auto" as const } },
    {
      label: "a 2025-era client on the stateless endpoint",
      sessions: false,
      negotiation: undefined,
    },
    { label: "a 2025-era client in a session", sessions: true, negotiation: undefined },
  ])(
    "delivers a large result to $label when the server drains and then closes",
    async ({ sessions, negotiation }) => {
      const harness = await startDrainingHarness({ sessions });
      const client = new Client(
        { name: "draining-client", version: "1.0.0" },
        negotiation ? { versionNegotiation: negotiation } : undefined,
      );
      await client.connect(new StreamableHTTPClientTransport(harness.baseUrl));

      const { result, isDrainedWhileRunning } = await drainThenCloseDuringCall(harness, client);

      const content = result.content as Array<{ type: string; text: string }>;
      expect(isDrainedWhileRunning).toBe(false);
      expect(content[0].text).toHaveLength(LARGE_RESULT_CHARS);
      await client.close();
    },
  );
});
