import type { McpServer } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it } from "vitest";
import { LiveSnapshotStore } from "../graphql/live-store.js";
import type { FeedHandlers, SubscriptionFeed } from "../graphql/subscription-feed.js";
import { clearSecretValues, registerSecretValues } from "../tools/_shared/redact.js";
import { LiveResourceHub, registerLiveResources } from "./live-resources.js";

interface RecordedFeedSub {
  query: string;
  variables?: Record<string, unknown>;
  handlers: FeedHandlers;
}

function fakeFeed() {
  const subs: RecordedFeedSub[] = [];
  const stopped: number[] = [];
  const feed = {
    subscribe: (
      query: string,
      variables: Record<string, unknown> | undefined,
      handlers: FeedHandlers,
    ) => {
      const index = subs.length;
      subs.push({ query, variables, handlers });
      return () => stopped.push(index);
    },
    dispose: () => {},
  } as unknown as SubscriptionFeed;
  return { feed, subs, stopped };
}

type SchemaHandler = (request: { params: { uri: string } }) => Promise<unknown>;

function fakeMcpServer() {
  const resources: Array<{ name: string; read: (uri?: URL) => Promise<unknown> }> = [];
  const handlers = new Map<string, SchemaHandler>();
  const updated: string[] = [];
  const capabilities: unknown[] = [];
  const server = {
    registerResource: (name: string, _uri: unknown, _meta: unknown, read: never) => {
      resources.push({ name, read });
    },
    server: {
      registerCapabilities: (caps: unknown) => capabilities.push(caps),
      setRequestHandler: (method: string, handler: unknown) => {
        handlers.set(method, handler as SchemaHandler);
      },
      sendResourceUpdated: async (params: { uri: string }) => {
        updated.push(params.uri);
      },
    },
  } as unknown as McpServer;
  return { server, resources, handlers, updated, capabilities };
}

function setup() {
  const { feed, subs, stopped } = fakeFeed();
  const store = new LiveSnapshotStore(() => 0);
  const fake = fakeMcpServer();
  registerLiveResources(fake.server, { feed, store });
  const subscribe = fake.handlers.get("resources/subscribe") as SchemaHandler;
  const unsubscribe = fake.handlers.get("resources/unsubscribe") as SchemaHandler;
  return { subs, stopped, store, fake, subscribe, unsubscribe };
}

describe("registerLiveResources", () => {
  it("registers the live resources and the subscribe capability", () => {
    const { fake } = setup();

    expect(fake.resources.map((resource) => resource.name)).toContain("unraid-live-parity");
    expect(fake.resources.map((resource) => resource.name)).toContain("unraid-logs");
    expect(JSON.stringify(fake.capabilities)).toContain('"subscribe":true');
  });

  it("starts one feed subscription per subscribed uri, idempotently", async () => {
    const { subs, subscribe } = setup();

    await subscribe({ params: { uri: "unraid://live/docker-stats" } });
    await subscribe({ params: { uri: "unraid://live/docker-stats" } });

    expect(subs).toHaveLength(1);
    expect(subs[0].query).toContain("dockerContainerStats");
  });

  it("stores samples and sends resource-updated notifications", async () => {
    const { subs, store, fake, subscribe } = setup();
    await subscribe({ params: { uri: "unraid://live/parity" } });

    subs[0].handlers.onData({ parityHistorySubscription: { progress: 42 } });

    expect(store.get("parityHistorySubscription")?.data).toEqual({
      parityHistorySubscription: { progress: 42 },
    });
    expect(fake.updated).toEqual(["unraid://live/parity"]);
  });

  it("passes the log path variable for templated log subscriptions", async () => {
    const { subs, subscribe } = setup();

    await subscribe({ params: { uri: "unraid://logs/syslog" } });

    expect(subs[0].variables).toEqual({ path: "syslog" });
    expect(subs[0].query).toContain("logFile");
  });

  it("fans unraid://live/metrics out across cpu, memory, network, and temperature", async () => {
    const { subs, subscribe } = setup();

    await subscribe({ params: { uri: "unraid://live/metrics" } });

    expect(subs.map((sub) => sub.query)).toEqual([
      expect.stringContaining("systemMetricsCpu"),
      expect.stringContaining("systemMetricsMemory"),
      expect.stringContaining("systemMetricsNetwork"),
      expect.stringContaining("systemMetricsTemperature"),
    ]);
  });

  it("registers the ups, array, and notifications live resources", () => {
    const { fake } = setup();
    const names = fake.resources.map((resource) => resource.name);

    expect(names).toContain("unraid-live-ups");
    expect(names).toContain("unraid-live-array");
    expect(names).toContain("unraid-live-notifications");
  });

  it("stops every fanned-out feed subscription on unsubscribe", async () => {
    const { stopped, subscribe, unsubscribe } = setup();
    await subscribe({ params: { uri: "unraid://live/metrics" } });

    await unsubscribe({ params: { uri: "unraid://live/metrics" } });

    expect(stopped).toEqual([0, 1, 2, 3]);
  });

  it("rejects subscriptions to unknown uris", async () => {
    const { subscribe } = setup();

    await expect(subscribe({ params: { uri: "unraid://nope" } })).rejects.toThrow(
      /does not support subscriptions/,
    );
  });
});

describe("live subscription lifecycle hardening", () => {
  it("stops every active subscription when the server closes", async () => {
    const { stopped, subscribe, fake } = setup();
    await subscribe({ params: { uri: "unraid://live/parity" } });
    await subscribe({ params: { uri: "unraid://live/ups" } });

    (fake.server.server as unknown as { onclose: () => void }).onclose();

    expect(stopped.sort()).toEqual([0, 1]);
  });

  it("self-heals after a subscription error: the next subscribe restarts the feed", async () => {
    const { subs, subscribe } = setup();
    await subscribe({ params: { uri: "unraid://live/parity" } });

    subs[0].handlers.onError?.(new Error("socket gone"));
    await subscribe({ params: { uri: "unraid://live/parity" } });

    expect(subs).toHaveLength(2);
  });

  it("evicts stale containers from the docker-stats aggregate", async () => {
    const { subs, store, subscribe } = setup();
    await subscribe({ params: { uri: "unraid://live/docker-stats" } });

    subs[0].handlers.onData({
      dockerContainerStats: { id: "old", cpuPercent: 90 },
    });
    const aggregate = store.get("dockerContainerStats")?.data as {
      containers: Record<string, { id: string }>;
    };

    expect(Object.keys(aggregate.containers)).toEqual(["old"]);
  });
});

describe("live resource reads", () => {
  afterEach(() => {
    clearSecretValues();
  });

  type ReadResult = { contents: Array<{ uri: string; text: string }> };

  async function readBody(fake: ReturnType<typeof fakeMcpServer>, name: string, uri?: URL) {
    const resource = fake.resources.find((entry) => entry.name === name);
    const result = (await resource?.read(uri)) as ReadResult;
    return JSON.parse(result.contents[0].text) as Record<string, unknown>;
  }

  it("serves the waiting envelope from a single-topic resource before any sample", async () => {
    const { fake } = setup();

    const body = await readBody(fake, "unraid-live-parity");

    expect(body.waiting).toBe(true);
  });

  it("serves the latest sample and its age from a single-topic resource", async () => {
    const { fake, store } = setup();
    store.set("parityHistorySubscription", { progress: 12 });

    const body = await readBody(fake, "unraid-live-parity");

    expect(body).toEqual({ data: { progress: 12 }, age_ms: 0 });
  });

  it("serves the waiting envelope from a merged resource until any part arrives", async () => {
    const { fake } = setup();

    const body = await readBody(fake, "unraid-live-metrics");

    expect(body.waiting).toBe(true);
  });

  it("serves per-topic parts once any merged topic has a sample", async () => {
    const { fake, store } = setup();
    store.set("systemMetricsCpu", { percentTotal: 9 });

    const body = await readBody(fake, "unraid-live-metrics");

    expect(body).toEqual({
      parts: {
        systemMetricsCpu: { data: { percentTotal: 9 }, age_ms: 0 },
        systemMetricsMemory: null,
        systemMetricsNetwork: null,
        systemMetricsTemperature: null,
      },
    });
  });

  it("serves a followed log keyed by its full resource URI", async () => {
    const { fake, store } = setup();
    const uri = new URL("unraid://logs/syslog");
    const before = await readBody(fake, "unraid-logs", uri);
    store.set("unraid://logs/syslog", { logFile: { content: "line" } });

    const after = await readBody(fake, "unraid-logs", uri);

    expect(before.waiting).toBe(true);
    expect(after).toEqual({ data: { logFile: { content: "line" } }, age_ms: 0 });
  });

  it("redacts a secret in a followed log line and stays valid JSON", async () => {
    const { fake, store } = setup();
    const uri = new URL("unraid://logs/syslog");
    store.set("unraid://logs/syslog", { logFile: { content: 'PASSWORD="hunter2"\nnext' } });

    const body = await readBody(fake, "unraid-logs", uri);

    expect(body).toEqual({
      data: { logFile: { content: 'PASSWORD="[redacted]"\nnext' } },
      age_ms: 0,
    });
  });

  it("redacts registered secrets inside a merged resource's parts", async () => {
    registerSecretValues(["s3cr3t-api-key"]);
    const { fake, store } = setup();
    store.set("systemMetricsCpu", { note: "s3cr3t-api-key" });

    const body = await readBody(fake, "unraid-live-metrics");

    expect(JSON.stringify(body)).not.toContain("s3cr3t-api-key");
    expect(body).toMatchObject({ parts: { systemMetricsCpu: { data: { note: "[redacted]" } } } });
  });

  it("swallows a failed resource-updated notification", async () => {
    const { subs, fake, subscribe } = setup();
    const attempted: string[] = [];
    const failingServer = fake.server.server as unknown as {
      sendResourceUpdated: (params: { uri: string }) => Promise<void>;
    };
    failingServer.sendResourceUpdated = async ({ uri }) => {
      attempted.push(uri);
      throw new Error("transport closed");
    };
    await subscribe({ params: { uri: "unraid://live/ups" } });

    // An unswallowed rejection here would surface as an unhandled rejection and fail the run.
    subs[0].handlers.onData({ upsUpdates: { status: "ONLINE" } });
    await Promise.resolve();

    expect(attempted).toEqual(["unraid://live/ups"]);
  });
});

describe("LiveResourceHub and modern era wiring", () => {
  it("ref-counts shared upstream subscriptions, handles idempotent/stale releases, and filters per-server", async () => {
    const { feed, subs, stopped } = fakeFeed();
    const store = new LiveSnapshotStore(() => 1_000);
    const hub = new LiveResourceHub({ feed, store });
    const events: string[] = [];
    const offListener = hub.onUpdate((uri) => events.push(uri));

    const noopRelease = hub.acquireIfSupported("unraid://unknown");
    noopRelease();
    const malformedLogRelease = hub.acquireIfSupported("unraid://logs/%E0%A4%A");
    malformedLogRelease();

    const releaseFirst = hub.acquireIfSupported("unraid://live/array");
    const releaseSecond = hub.acquire("unraid://live/array");
    expect(subs).toHaveLength(1);

    subs[0].handlers.onData({ arrayState: "STARTED" });
    expect(events).toEqual(["unraid://live/array"]);

    releaseFirst();
    releaseFirst();
    expect(stopped).toEqual([]);

    releaseSecond();
    expect(stopped).toEqual([0]);
    offListener();
  });

  it("ignores stale releases after upstream error and notifies secondary error hooks", () => {
    const { feed, subs, stopped } = fakeFeed();
    const store = new LiveSnapshotStore(() => 1_000);
    const hub = new LiveResourceHub({ feed, store });
    const dropped: string[] = [];

    const staleRelease = hub.acquire("unraid://live/ups", () => dropped.push("first"));
    const secondRelease = hub.acquire("unraid://live/ups", () => dropped.push("second"));
    secondRelease();

    subs[0].handlers.onError?.(new Error("socket reset"));
    subs[0].handlers.onError?.(new Error("duplicate error"));
    expect(dropped).toEqual(["first"]);
    expect(stopped).toEqual([0]);

    const freshRelease = hub.acquire("unraid://live/ups");
    staleRelease();
    expect(stopped).toEqual([0]);
    freshRelease();
    expect(stopped).toEqual([0, 1]);
  });

  it("wires modern resources with optional STDIO forwarding and filters legacy updates by server", async () => {
    const { feed, subs } = fakeFeed();
    const store = new LiveSnapshotStore(() => 1_000);
    const hub = new LiveResourceHub({ feed, store });

    const httpServer = fakeMcpServer();
    registerLiveResources(httpServer.server, {
      feed,
      store,
      hub,
      era: "modern",
      forwardModernNotifications: false,
    });
    expect(httpServer.handlers.size).toBe(0);

    const stdioServer = fakeMcpServer();
    registerLiveResources(stdioServer.server, {
      feed,
      store,
      hub,
      era: "modern",
      forwardModernNotifications: true,
    });
    const failingStdio = stdioServer.server.server as unknown as {
      sendResourceUpdated: (params: { uri: string }) => Promise<void>;
    };
    const originalSend = failingStdio.sendResourceUpdated;

    const legacyA = fakeMcpServer();
    const legacyB = fakeMcpServer();
    registerLiveResources(legacyA.server, { feed, store, hub });
    registerLiveResources(legacyB.server, { feed, store, hub });

    const subA = legacyA.handlers.get("resources/subscribe");
    const subB = legacyB.handlers.get("resources/subscribe");
    await subA?.({ params: { uri: "unraid://live/array" } });
    await subB?.({ params: { uri: "unraid://live/ups" } });

    subs[0].handlers.onData({ arrayState: "STARTED" });
    expect(legacyA.updated).toEqual(["unraid://live/array"]);
    expect(legacyB.updated).toEqual([]);
    expect(stdioServer.updated).toEqual(["unraid://live/array"]);

    failingStdio.sendResourceUpdated = async () => {
      throw new Error("stdio closed");
    };
    subs[0].handlers.onData({ arrayState: "STOPPED" });
    await Promise.resolve();
    failingStdio.sendResourceUpdated = originalSend;

    stdioServer.server.server.onclose?.();
    legacyA.server.server.onclose?.();
    legacyB.server.server.onclose?.();
  });
});
