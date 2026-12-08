import type { McpHttpHandler } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { LiveSnapshotStore } from "../graphql/live-store.js";
import type { FeedHandlers, SubscriptionFeed } from "../graphql/subscription-feed.js";
import { LiveResourceHub } from "../resources/live-resources.js";
import { wrapHandlerWithLiveHub } from "./live-stream-bridge.js";

function fakeFeed() {
  const stopped: number[] = [];
  let next = 0;
  const feed = {
    subscribe: (_q: string, _v: unknown, _h: FeedHandlers) => {
      const id = next;
      next += 1;
      return () => stopped.push(id);
    },
    dispose: () => {},
  } as unknown as SubscriptionFeed;
  return { feed, stopped };
}

function makeSseResponse(): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("data: {}\n\n"));
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

describe("wrapHandlerWithLiveHub", () => {
  it("returns the inner handler unchanged when no liveHub is provided", () => {
    const inner = { fetch: async () => new Response("ok") } as unknown as McpHttpHandler;
    expect(wrapHandlerWithLiveHub(inner, undefined)).toBe(inner);
  });

  it("acquires on SSE subscriptions/listen and releases idempotently on drain, cancel, and abort", async () => {
    const { feed, stopped } = fakeFeed();
    const hub = new LiveResourceHub({ feed, store: new LiveSnapshotStore(() => 1_000) });
    const inner = {
      fetch: async () => makeSseResponse(),
    } as unknown as McpHttpHandler;
    const wrapped = wrapHandlerWithLiveHub(inner, hub);

    // 1. Drain to completion via request body JSON (no parsedBody option)
    const req1 = new Request("http://localhost/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "subscriptions/listen",
        params: { notifications: { resourceSubscriptions: ["unraid://live/array"] } },
      }),
    });
    const res1 = await wrapped.fetch(req1);
    await res1.text();
    expect(stopped).toEqual([0]);

    // 2. Cancel reader + signal abort -> idempotent single release
    const abortController = new AbortController();
    const req2 = new Request("http://localhost/mcp", {
      method: "POST",
      signal: abortController.signal,
      headers: { "content-type": "application/json" },
      body: "not-used",
    });
    const res2 = await wrapped.fetch(req2, {
      parsedBody: {
        jsonrpc: "2.0",
        id: 2,
        method: "subscriptions/listen",
        params: { notifications: { resourceSubscriptions: ["unraid://live/ups"] } },
      },
    });
    await res2.body?.cancel();
    abortController.abort();
    expect(stopped).toEqual([0, 1]);

    // 3. Pre-aborted signal releases immediately without leaking
    const preAborted = new AbortController();
    preAborted.abort();
    const res3 = await wrapped.fetch(
      new Request("http://localhost/mcp", { method: "POST", signal: preAborted.signal }),
      {
        parsedBody: {
          jsonrpc: "2.0",
          id: 3,
          method: "subscriptions/listen",
          params: { notifications: { resourceSubscriptions: ["unraid://live/array"] } },
        },
      },
    );
    expect(stopped).toEqual([0, 1, 2]);
    await res3.body?.cancel();

    // 4. Stream read failure releases subscription instead of leaking
    const failingInner = {
      fetch: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull() {
              throw new Error("stream read failed");
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        ),
    } as unknown as McpHttpHandler;
    const res4 = await wrapHandlerWithLiveHub(failingInner, hub).fetch(
      new Request("http://localhost/mcp", { method: "POST" }),
      {
        parsedBody: {
          jsonrpc: "2.0",
          id: 4,
          method: "subscriptions/listen",
          params: { notifications: { resourceSubscriptions: ["unraid://live/array"] } },
        },
      },
    );
    await expect(res4.text()).rejects.toThrow("stream read failed");
    expect(stopped).toEqual([0, 1, 2, 3]);
  });

  it("skips acquisition for non-SSE, non-listen, non-POST, malformed JSON, or missing arrays", async () => {
    const { feed, stopped } = fakeFeed();
    const hub = new LiveResourceHub({ feed, store: new LiveSnapshotStore(() => 1_000) });
    const inner = {
      fetch: async (req: Request) =>
        req.url.endsWith("/sse") ? makeSseResponse() : new Response("{}", { status: 200 }),
    } as unknown as McpHttpHandler;
    const wrapped = wrapHandlerWithLiveHub(inner, hub);

    await wrapped.fetch(new Request("http://localhost/mcp", { method: "GET" }));
    await wrapped.fetch(
      new Request("http://localhost/mcp", { method: "POST", body: "invalid-json" }),
    );
    await wrapped.fetch(new Request("http://localhost/sse", { method: "POST", body: "null" }));
    await wrapped.fetch(
      new Request("http://localhost/sse", {
        method: "POST",
        body: JSON.stringify({ method: "tools/call" }),
      }),
    );
    await wrapped.fetch(
      new Request("http://localhost/sse", {
        method: "POST",
        body: JSON.stringify({ method: "subscriptions/listen", params: { notifications: {} } }),
      }),
    );
    await wrapped.fetch(new Request("http://localhost/mcp", { method: "POST" }), {
      parsedBody: {
        method: "subscriptions/listen",
        params: { notifications: { resourceSubscriptions: ["unraid://live/array"] } },
      },
    });
    const noContentTypeInner = {
      fetch: async () => new Response(new ReadableStream(), { status: 200 }),
    } as unknown as McpHttpHandler;
    await wrapHandlerWithLiveHub(noContentTypeInner, hub).fetch(
      new Request("http://localhost/mcp", { method: "POST" }),
      {
        parsedBody: {
          method: "subscriptions/listen",
          params: { notifications: { resourceSubscriptions: ["unraid://live/array"] } },
        },
      },
    );

    expect(stopped).toEqual([]);
  });
});
