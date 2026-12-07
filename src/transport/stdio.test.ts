import {
  InMemoryTransport,
  type JSONRPCMessage,
  McpServer,
  SUBSCRIPTION_ID_META_KEY,
  type Transport,
} from "@modelcontextprotocol/server";
import type { Logger } from "pino";
import { describe, expect, it } from "vitest";
import { LiveSnapshotStore } from "../graphql/live-store.js";
import type { FeedHandlers, SubscriptionFeed } from "../graphql/subscription-feed.js";
import { LiveResourceHub } from "../resources/live-resources.js";
import { ObservingStdioTransport, startStdio } from "./stdio.js";

function noopLogger() {
  const infos: string[] = [];
  const errors: string[] = [];
  const logger = {
    info: (message: string) => infos.push(message),
    error: (_details: unknown, message: string) => errors.push(message),
  } as unknown as Logger;
  return { logger, infos, errors };
}

function fakeFeed() {
  const stopped: number[] = [];
  let count = 0;
  const feed = {
    subscribe: (_query: string, _vars: unknown, _handlers: FeedHandlers) => {
      const idx = count;
      count += 1;
      return () => stopped.push(idx);
    },
    dispose: () => {},
  } as unknown as SubscriptionFeed;
  return { feed, stopped };
}

describe("startStdio", () => {
  it("logs readiness with default transport seam via custom in-memory transport", async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const { logger, infos } = noopLogger();
    const store = new LiveSnapshotStore(() => 1_000);
    const { feed } = fakeFeed();
    const liveHub = new LiveResourceHub({ feed, store });

    const handle = await startStdio({
      buildServer: () => new McpServer({ name: "test", version: "1.0.0" }),
      liveHub,
      logger,
      transport: serverTransport,
    });

    expect(infos).toEqual(["better-unraid-mcp ready (stdio transport)"]);
    await handle.close();
    await clientTransport.close();
  });

  it("wires default StdioServerTransport when no custom transport is supplied", async () => {
    const { logger, infos } = noopLogger();
    const handle = await startStdio({
      buildServer: () => new McpServer({ name: "test", version: "1.0.0" }),
      logger,
    });

    expect(infos).toEqual(["better-unraid-mcp ready (stdio transport)"]);
    await handle.close();
  });
});

describe("ObservingStdioTransport", () => {
  it("acquires on subscriptions/acknowledged and releases on cancellation, result, or close", async () => {
    const sent: JSONRPCMessage[] = [];
    let closed = false;
    const inner: Transport = {
      sessionId: "std-session",
      start: async () => {},
      send: async (msg) => {
        sent.push(msg);
      },
      close: async () => {
        closed = true;
      },
      setProtocolVersion: () => {},
    };
    const { feed, stopped } = fakeFeed();
    const hub = new LiveResourceHub({ feed, store: new LiveSnapshotStore(() => 1_000) });
    const observed = new ObservingStdioTransport(inner, hub);
    const received: JSONRPCMessage[] = [];
    const errors: Error[] = [];
    observed.onmessage = (msg) => received.push(msg);
    observed.onerror = (err) => errors.push(err);
    observed.onclose = () => {};
    observed.setProtocolVersion("2026-07-28");

    expect(observed.sessionId).toBe("std-session");
    expect(observed.onmessage).toBeTypeOf("function");
    expect(observed.onclose).toBeTypeOf("function");
    expect(observed.onerror).toBeTypeOf("function");

    await observed.start();
    // Ignore inbound non-cancellation notifications and non-primitive requestIds.
    inner.onmessage?.({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: { nested: true } },
    } as unknown as JSONRPCMessage);
    inner.onmessage?.({ jsonrpc: "2.0", method: "notifications/progress" } as JSONRPCMessage);

    // Ack with subscription id + URI (plus duplicate ack for same id -> cleanly releases prior).
    const ackMessage = {
      jsonrpc: "2.0",
      method: "notifications/subscriptions/acknowledged",
      params: {
        notifications: { resourceSubscriptions: ["unraid://live/array"] },
        _meta: { [SUBSCRIPTION_ID_META_KEY]: 42 },
      },
    } as JSONRPCMessage;
    await observed.send(ackMessage);
    await observed.send(ackMessage);
    await observed.send({
      jsonrpc: "2.0",
      method: "notifications/subscriptions/acknowledged",
      params: { notifications: "not-an-object", _meta: { [SUBSCRIPTION_ID_META_KEY]: 99 } },
    } as unknown as JSONRPCMessage);
    await observed.send({
      jsonrpc: "2.0",
      method: "notifications/subscriptions/acknowledged",
      params: {
        notifications: { resourceSubscriptions: ["unraid://live/array"] },
        _meta: { [SUBSCRIPTION_ID_META_KEY]: {} },
      },
    } as unknown as JSONRPCMessage);
    await observed.send({
      jsonrpc: "2.0",
      method: "notifications/subscriptions/acknowledged",
      params: "not-an-object",
    } as unknown as JSONRPCMessage);
    expect(stopped).toEqual([0]);

    // Cancel via inbound notification releases remaining handle; unknown id is a no-op.
    inner.onmessage?.({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 999 },
    } as JSONRPCMessage);
    inner.onmessage?.({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 42 },
    } as JSONRPCMessage);
    expect(stopped).toEqual([0, 1]);

    // Re-ack and release via result frame + malformed ack/response no-ops.
    await observed.send(ackMessage);
    await observed.send({
      jsonrpc: "2.0",
      method: "notifications/subscriptions/acknowledged",
      params: null,
    } as unknown as JSONRPCMessage);
    await observed.send({ jsonrpc: "2.0", id: 42, result: {} } as JSONRPCMessage);
    expect(stopped).toEqual([0, 1, 2]);

    // Closing releases any remaining open subscriptions and delegates close.
    await observed.send({
      jsonrpc: "2.0",
      method: "notifications/subscriptions/acknowledged",
      params: {
        notifications: { resourceSubscriptions: ["unraid://live/ups"] },
        _meta: { [SUBSCRIPTION_ID_META_KEY]: "sub-99" },
      },
    } as JSONRPCMessage);
    inner.onerror?.(new Error("boom"));
    expect(errors).toHaveLength(1);
    await observed.close();
    expect(closed).toBe(true);
    expect(stopped).toEqual([0, 1, 2, 3]);
    inner.onclose?.();
    observed.onmessage = undefined;
    observed.onclose = undefined;
  });

  it("logs transport errors raised through serveStdio", async () => {
    const { logger, errors } = noopLogger();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const handle = await startStdio({
      buildServer: () => new McpServer({ name: "test", version: "1.0.0" }),
      logger,
      transport: serverTransport,
    });

    serverTransport.onerror?.(new Error("broken pipe"));
    expect(errors).toEqual(["MCP STDIO handler error"]);
    await handle.close();
    await clientTransport.close();
  });
});
