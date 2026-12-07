import type { McpServer } from "@modelcontextprotocol/server";
import { ResourceTemplate } from "@modelcontextprotocol/server";
import {
  DOCKER_STATS_TOPIC,
  type LiveSnapshotStore,
  mergeDockerStatsSample,
} from "../graphql/live-store.js";
import { METRIC_SUBSCRIPTIONS } from "../graphql/metric-subscriptions.js";
import type { SubscriptionFeed } from "../graphql/subscription-feed.js";
import { stringifyRedacted } from "../tools/_shared/redact.js";

const JSON_INDENT_SPACES = 2;

const LOGS_URI_PREFIX = "unraid://logs/";

/** One upstream GraphQL subscription: its store key and document text. */
interface LiveSubscriptionSpec {
  topic: string;
  query: string;
  variables?: Record<string, unknown>;
}

/** One subscribable resource, backed by one or more upstream subscriptions. */
interface LiveTopic {
  uri: string;
  title: string;
  description: string;
  subscriptions: LiveSubscriptionSpec[];
}

/** The static live topics (log follow is templated separately). */
const LIVE_TOPICS: LiveTopic[] = [
  {
    uri: "unraid://live/parity",
    title: "Live Parity Progress",
    description: "Parity check progress pushed over WebSocket as it changes.",
    subscriptions: [
      {
        topic: "parityHistorySubscription",
        query:
          "subscription { parityHistorySubscription { date duration speed status errors progress correcting paused running } }",
      },
    ],
  },
  {
    uri: "unraid://live/docker-stats",
    title: "Live Docker Stats",
    description: "Per-container CPU/memory/IO samples pushed over WebSocket.",
    subscriptions: [
      {
        topic: "dockerContainerStats",
        query:
          "subscription { dockerContainerStats { id cpuPercent memUsage memPercent netIO blockIO } }",
      },
    ],
  },
  {
    uri: "unraid://live/metrics",
    title: "Live System Metrics",
    description:
      "CPU, memory, network, and temperature samples pushed over WebSocket, merged into one resource.",
    subscriptions: [
      ...Object.values(METRIC_SUBSCRIPTIONS).map((spec) => ({
        topic: spec.feedTopic,
        query: spec.query,
      })),
      {
        topic: "systemMetricsTemperature",
        query:
          "subscription { systemMetricsTemperature { sensors { name current { value unit } } summary { average warningCount criticalCount } } }",
      },
    ],
  },
  {
    uri: "unraid://live/ups",
    title: "Live UPS Telemetry",
    description: "UPS status and battery samples pushed over WebSocket.",
    subscriptions: [
      {
        topic: "upsUpdates",
        query: "subscription { upsUpdates { id name model status battery { chargeLevel } } }",
      },
    ],
  },
  {
    uri: "unraid://live/array",
    title: "Live Array State",
    description: "Array state and capacity updates pushed over WebSocket.",
    subscriptions: [
      {
        topic: "arraySubscription",
        query: "subscription { arraySubscription { state capacity { kilobytes { used total } } } }",
      },
    ],
  },
  {
    uri: "unraid://live/notifications",
    title: "Live Notifications",
    description: "The most recent server notification, pushed over WebSocket as it arrives.",
    subscriptions: [
      {
        topic: "notificationAdded",
        query: "subscription { notificationAdded { id title subject importance timestamp } }",
      },
    ],
  },
];

/** The follow-a-log subscription, parameterized by path. */
const LOG_QUERY =
  "subscription LogFollow($path: String!) { logFile(path: $path) { path content totalLines startLine } }";

/** What live resources need to run. */
export interface LiveResourceDeps {
  feed: SubscriptionFeed;
  store: LiveSnapshotStore;
  hub?: LiveResourceHub;
  forwardModernNotifications?: boolean;
  era?: "legacy" | "modern";
}

/** Listener notified with a resource URI whenever its live sample refreshes. */
export type LiveUpdateListener = (uri: string) => void;

interface HubEntry {
  generation: number;
  refs: number;
  stop: () => void;
  onErrors: Set<() => void>;
}

/** The honest not-yet envelope shared by every unfilled live resource. */
const WAITING_ENVELOPE = {
  waiting: true,
  hint: "No live sample yet — subscribe to this resource (stdio or HTTP subscriptions/listen); samples arrive over the WebSocket subscription.",
};

/**
 * Renders a resource's latest state: single-topic resources return
 * `{data, age_ms}`, merged resources return per-topic `parts`; either shape
 * becomes the waiting envelope until a first sample lands. Secrets are
 * redacted value by value (log lines and notifications can carry them).
 */
function renderResource(store: LiveSnapshotStore, topics: string[]): string {
  if (topics.length === 1) {
    const sample = store.get(topics[0]);
    const body = sample ? { data: sample.data, age_ms: sample.ageMs } : WAITING_ENVELOPE;
    return stringifyRedacted(body, JSON_INDENT_SPACES);
  }
  const parts: Record<string, { data: unknown; age_ms: number } | null> = {};
  let any = false;
  for (const topic of topics) {
    const sample = store.get(topic);
    parts[topic] = sample ? { data: sample.data, age_ms: sample.ageMs } : null;
    any = any || sample !== null;
  }
  return stringifyRedacted(any ? { parts } : WAITING_ENVELOPE, JSON_INDENT_SPACES);
}

/** Resolves a subscribed URI to its upstream subscription list. */
function resolveSubscriptions(uri: string): LiveSubscriptionSpec[] | null {
  const staticTopic = LIVE_TOPICS.find((entry) => entry.uri === uri);
  if (staticTopic) {
    return staticTopic.subscriptions;
  }
  if (uri.startsWith(LOGS_URI_PREFIX)) {
    try {
      const path = decodeURIComponent(uri.slice(LOGS_URI_PREFIX.length));
      return [{ topic: uri, query: LOG_QUERY, variables: { path } }];
    } catch {
      return null;
    }
  }
  return null;
}

/** Registers the readable side of the static live resources. */
function registerReadables(server: McpServer, store: LiveSnapshotStore): void {
  for (const entry of LIVE_TOPICS) {
    const topics = entry.subscriptions.map((subscription) => subscription.topic);
    server.registerResource(
      entry.uri.replace("unraid://", "unraid-").replace("/", "-"),
      entry.uri,
      { title: entry.title, description: entry.description, mimeType: "application/json" },
      async () => ({
        contents: [
          { uri: entry.uri, mimeType: "application/json", text: renderResource(store, topics) },
        ],
      }),
    );
  }
  server.registerResource(
    "unraid-logs",
    new ResourceTemplate("unraid://logs/{path}", { list: undefined }),
    {
      title: "Live Log Follow",
      description:
        "Follow a server log file over WebSocket (subscribe to receive updates). {path} is the log file name from log_list.",
      mimeType: "application/json",
    },
    async (uri) => ({
      contents: [
        { uri: uri.href, mimeType: "application/json", text: renderResource(store, [uri.href]) },
      ],
    }),
  );
}

/**
 * Ref-counts upstream `SubscriptionFeed` subscriptions per resource URI and fans
 * sample updates out to legacy per-connection subscribers, modern HTTP
 * `ServerEventBus` streams, and modern STDIO `StdioListenRouter` listeners.
 */
export class LiveResourceHub {
  private readonly feed: SubscriptionFeed;
  private readonly store: LiveSnapshotStore;
  private readonly entries = new Map<string, HubEntry>();
  private readonly listeners = new Set<LiveUpdateListener>();
  private nextGeneration = 0;

  /**
   * Creates a hub backed by one shared upstream feed and snapshot store.
   *
   * @param deps - Upstream subscription feed and snapshot cache store.
   */
  constructor(deps: { feed: SubscriptionFeed; store: LiveSnapshotStore }) {
    this.feed = deps.feed;
    this.store = deps.store;
  }

  /**
   * Registers an update listener called whenever any live topic sample updates.
   *
   * @param listener - Callback receiving the updated resource URI.
   * @returns Idempotent unsubscribe callback.
   */
  onUpdate(listener: LiveUpdateListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Returns true when `uri` resolves to a subscribable live or log resource.
   *
   * @param uri - Candidate resource URI to validate.
   * @returns `true` if `uri` maps to one or more upstream subscriptions.
   */
  isSupportedUri(uri: string): boolean {
    return resolveSubscriptions(uri) !== null;
  }

  /**
   * Acquires one reference to the upstream subscription for `uri` if valid,
   * returning a release callback (or a no-op for unsupported/malformed URIs).
   *
   * @param uri - Requested resource URI.
   * @returns Idempotent release handle.
   */
  acquireIfSupported(uri: string): () => void {
    if (!this.isSupportedUri(uri)) {
      return () => {};
    }
    return this.acquire(uri);
  }

  /**
   * Acquires a reference to the upstream subscription for `uri`.
   *
   * @param uri - Subscribable resource URI.
   * @param onError - Optional callback invoked if the upstream subscription errors.
   * @returns Idempotent release handle that decrements the reference count.
   * @throws Error when `uri` does not support subscriptions.
   */
  acquire(uri: string, onError?: () => void): () => void {
    const existing = this.entries.get(uri);
    if (existing) {
      existing.refs += 1;
      if (onError) {
        existing.onErrors.add(onError);
      }
      return this.releaseHandle({ uri, generation: existing.generation, onError });
    }
    const specs = resolveSubscriptions(uri);
    if (!specs) {
      throw new Error(`Resource ${uri} does not support subscriptions`);
    }
    this.nextGeneration += 1;
    const generation = this.nextGeneration;
    const entry = this.startEntry(uri, specs, generation);
    if (onError) {
      entry.onErrors.add(onError);
    }
    this.entries.set(uri, entry);
    return this.releaseHandle({ uri, generation, onError });
  }

  private startEntry(uri: string, specs: LiveSubscriptionSpec[], generation: number): HubEntry {
    const stops: Array<() => void> = [];
    const entry: HubEntry = {
      generation,
      refs: 1,
      onErrors: new Set(),
      stop: () => {
        for (const stop of stops) {
          stop();
        }
      },
    };
    for (const spec of specs) {
      stops.push(this.subscribeSpec(uri, spec, generation));
    }
    return entry;
  }

  private subscribeSpec(uri: string, spec: LiveSubscriptionSpec, generation: number): () => void {
    return this.feed.subscribe(spec.query, spec.variables, {
      onData: (data) => {
        this.recordAndNotify(uri, spec.topic, data);
      },
      onError: () => {
        this.dropEntryIfCurrent(uri, generation, true);
      },
    });
  }

  private recordAndNotify(uri: string, topic: string, data: unknown): void {
    this.store.set(topic, reduceSample(topic, this.store.get(topic)?.data, data));
    for (const listener of this.listeners) {
      listener(uri);
    }
  }

  private dropEntryIfCurrent(uri: string, generation: number, fromError = false): void {
    const current = this.entries.get(uri);
    if (!current || current.generation !== generation) {
      return;
    }
    this.entries.delete(uri);
    current.stop();
    if (fromError) {
      for (const notifyError of current.onErrors) {
        notifyError();
      }
    }
  }

  private releaseHandle(input: {
    uri: string;
    generation: number;
    onError?: () => void;
  }): () => void {
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      const current = this.entries.get(input.uri);
      if (!current || current.generation !== input.generation) {
        return;
      }
      if (input.onError) {
        current.onErrors.delete(input.onError);
      }
      current.refs -= 1;
      if (current.refs <= 0) {
        this.dropEntryIfCurrent(input.uri, input.generation);
      }
    };
  }
}

/**
 * Registers subscribable live resources: parity progress, docker stats,
 * system metrics (CPU + memory + network + temperature), UPS, array state,
 * notifications, and log follow — fed by the graphql-ws subscription
 * client, with `notifications/resources/updated` on every sample across
 * modern `subscriptions/listen` (STDIO & HTTP) and legacy `resources/subscribe`.
 *
 * @param server - The MCP server to register on.
 * @param deps - The subscription feed, snapshot store, and optional shared hub.
 * @returns Nothing; registers resources and subscription handlers as a side effect.
 */
export function registerLiveResources(server: McpServer, deps: LiveResourceDeps): void {
  registerReadables(server, deps.store);
  server.server.registerCapabilities({ resources: { subscribe: true, listChanged: true } });
  const hub = deps.hub ?? new LiveResourceHub(deps);
  if (deps.era === "modern") {
    registerModernSink(server, hub, deps.forwardModernNotifications === true);
    return;
  }
  registerLegacySubscriptions(server, hub);
}

function registerModernSink(server: McpServer, hub: LiveResourceHub, forward: boolean): void {
  if (!forward) {
    return;
  }
  const unsubscribe = hub.onUpdate((uri) => {
    void server.server.sendResourceUpdated({ uri }).catch(() => {});
  });
  installTeardown(server, () => {
    unsubscribe();
  });
}

function registerLegacySubscriptions(server: McpServer, hub: LiveResourceHub): void {
  const active = new Map<string, () => void>();
  const unsubscribe = hub.onUpdate((uri) => {
    if (active.has(uri)) {
      void server.server.sendResourceUpdated({ uri }).catch(() => {});
    }
  });
  server.server.setRequestHandler("resources/subscribe", async (request) => {
    const uri = request.params.uri;
    if (!active.has(uri)) {
      active.set(
        uri,
        hub.acquire(uri, () => active.delete(uri)),
      );
    }
    return {};
  });
  server.server.setRequestHandler("resources/unsubscribe", async (request) => {
    active.get(request.params.uri)?.();
    active.delete(request.params.uri);
    return {};
  });
  installTeardown(server, () => {
    unsubscribe();
    for (const release of active.values()) {
      release();
    }
    active.clear();
  });
}

function installTeardown(server: McpServer, cleanup: () => void): void {
  const previousOnClose = server.server.onclose;
  server.server.onclose = () => {
    cleanup();
    previousOnClose?.();
  };
}

/**
 * Docker-stats subscription events carry ONE container each, so samples are
 * aggregated (with eviction) via the shared merge; every other topic stores
 * the raw sample.
 */
function reduceSample(storeKey: string, previous: unknown, incoming: unknown): unknown {
  if (storeKey !== DOCKER_STATS_TOPIC) {
    return incoming;
  }
  return mergeDockerStatsSample(previous, incoming);
}
