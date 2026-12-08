import {
  isJSONRPCErrorResponse,
  isJSONRPCNotification,
  isJSONRPCResultResponse,
  type JSONRPCMessage,
  type McpRequestContext,
  type McpServer,
  type RequestId,
  SUBSCRIPTION_ID_META_KEY,
  type Transport,
  type TransportSendOptions,
} from "@modelcontextprotocol/server";
import {
  type StdioServerHandle,
  StdioServerTransport,
  serveStdio,
} from "@modelcontextprotocol/server/stdio";
import type { Logger } from "pino";
import type { LiveResourceHub } from "../resources/live-resources.js";

/** Configuration options for serving MCP over STDIO. */
export interface StdioTransportOptions {
  /** Factory creating a fresh McpServer per STDIO connection or discovery probe. */
  buildServer: (ctx?: McpRequestContext) => McpServer | Promise<McpServer>;
  /** Shared upstream live-resource hub for bridging `subscriptions/listen`. */
  liveHub?: LiveResourceHub;
  /** Structured stderr logger. */
  logger: Logger;
  /** Custom transport seam for unit/protocol tests; defaults to process stdio. */
  transport?: Transport;
  /** Whether to accept 2025-era legacy STDIO clients (`serve` by default). */
  legacy?: "serve" | "reject";
}

function readSubscriptionId(params: Record<string, unknown> | undefined): RequestId | undefined {
  const meta = params?._meta as Record<string, unknown> | undefined;
  const id = meta?.[SUBSCRIPTION_ID_META_KEY];
  return typeof id === "string" || typeof id === "number" ? id : undefined;
}

function readSubscribedUris(params: Record<string, unknown> | undefined): string[] {
  const notifications = params?.notifications as { resourceSubscriptions?: unknown } | undefined;
  const raw = notifications?.resourceSubscriptions;
  return Array.isArray(raw) ? raw.filter((uri): uri is string => typeof uri === "string") : [];
}

/**
 * Wraps a STDIO transport so `serveStdio`'s `StdioListenRouter` acknowledgements
 * and cancellations ref-count upstream subscriptions in {@link LiveResourceHub}.
 */
export class ObservingStdioTransport implements Transport {
  private readonly active = new Map<RequestId, Array<() => void>>();
  private onmessageHandler?: Transport["onmessage"];
  private oncloseHandler?: Transport["onclose"];

  /**
   * Creates a transport observer forwarding traffic to `inner` and hubbing `liveHub`.
   *
   * @param inner - Underlying SDK stdio transport.
   * @param liveHub - Shared upstream live-resource subscription hub.
   */
  constructor(
    private readonly inner: Transport,
    private readonly liveHub: LiveResourceHub,
  ) {}

  /**
   * Forwards the session identifier of the wrapped transport.
   *
   * @returns Optional session ID assigned by `inner`.
   */
  get sessionId(): string | undefined {
    return this.inner.sessionId;
  }

  /**
   * Current inbound message handler registered by the server.
   *
   * @returns The wrapped message callback, if set.
   */
  get onmessage(): Transport["onmessage"] {
    return this.onmessageHandler;
  }

  /**
   * Installs an inbound message handler that tears down cancelled live subscriptions.
   *
   * @param handler - Callback receiving inbound JSON-RPC messages.
   */
  set onmessage(handler: Transport["onmessage"]) {
    this.onmessageHandler = handler;
    this.inner.onmessage = handler
      ? (message, extra) => {
          this.observeInbound(message);
          handler(message, extra);
        }
      : undefined;
  }

  /**
   * Current close listener registered by the server.
   *
   * @returns The wrapped close callback, if set.
   */
  get onclose(): Transport["onclose"] {
    return this.oncloseHandler;
  }

  /**
   * Installs a close listener that releases all remaining live subscriptions.
   *
   * @param handler - Callback fired when the underlying transport closes.
   */
  set onclose(handler: Transport["onclose"]) {
    this.oncloseHandler = handler;
    this.inner.onclose = handler
      ? () => {
          this.releaseAll();
          handler();
        }
      : undefined;
  }

  /**
   * Current error listener forwarded to `inner`.
   *
   * @returns The registered error callback, if set.
   */
  get onerror(): Transport["onerror"] {
    return this.inner.onerror;
  }

  /**
   * Sets the error listener on the underlying transport.
   *
   * @param handler - Callback invoked on transport errors.
   */
  set onerror(handler: Transport["onerror"]) {
    this.inner.onerror = handler;
  }

  /**
   * Forwards negotiated protocol version updates when supported by `inner`.
   *
   * @param version - Negotiated MCP protocol version string.
   * @returns Nothing.
   */
  setProtocolVersion = (version: string): void => {
    this.inner.setProtocolVersion?.(version);
  };

  /**
   * Starts the underlying transport.
   *
   * @returns Resolves when the underlying transport is listening.
   */
  async start(): Promise<void> {
    await this.inner.start();
  }

  /**
   * Observes outbound listen acks/results before sending through `inner`.
   *
   * @param message - Outbound JSON-RPC message.
   * @param options - Optional transport send options.
   * @returns Resolves once `inner.send` finishes.
   */
  async send(message: JSONRPCMessage, options?: TransportSendOptions): Promise<void> {
    this.observeOutbound(message);
    await this.inner.send(message, options);
  }

  /**
   * Releases all remaining live subscriptions and closes the underlying transport.
   *
   * @returns Resolves once `inner.close` finishes.
   */
  async close(): Promise<void> {
    this.releaseAll();
    await this.inner.close();
  }

  private observeOutbound(message: JSONRPCMessage): void {
    if (
      isJSONRPCNotification(message) &&
      message.method === "notifications/subscriptions/acknowledged"
    ) {
      const subId = readSubscriptionId(message.params);
      const uris = readSubscribedUris(message.params);
      if (subId !== undefined && uris.length > 0) {
        this.releaseSubscription(subId);
        this.active.set(
          subId,
          uris.map((uri) => this.liveHub.acquireIfSupported(uri)),
        );
      }
      return;
    }
    if (
      (isJSONRPCResultResponse(message) || isJSONRPCErrorResponse(message)) &&
      message.id !== undefined
    ) {
      this.releaseSubscription(message.id);
    }
  }

  private observeInbound(message: JSONRPCMessage): void {
    if (!isJSONRPCNotification(message) || message.method !== "notifications/cancelled") {
      return;
    }
    const requestId = (message.params as { requestId?: unknown } | undefined)?.requestId;
    if (typeof requestId === "string" || typeof requestId === "number") {
      this.releaseSubscription(requestId);
    }
  }

  private releaseSubscription(id: RequestId): void {
    const releases = this.active.get(id);
    if (!releases) {
      return;
    }
    this.active.delete(id);
    for (const release of releases) {
      release();
    }
  }

  private releaseAll(): void {
    for (const id of [...this.active.keys()]) {
      this.releaseSubscription(id);
    }
  }
}

/**
 * Starts serving the MCP server over stdio, negotiating 2026-07-28 via
 * `server/discover` and transparently falling back to 2025-era `initialize`.
 *
 * @param options - Server factory, optional live-resource hub, logger, and transport seam.
 * @returns Handle to close the stdio connection cleanly.
 */
export async function startStdio(options: StdioTransportOptions): Promise<StdioServerHandle> {
  const rawTransport = options.transport ?? new StdioServerTransport();
  const transport = options.liveHub
    ? new ObservingStdioTransport(rawTransport, options.liveHub)
    : rawTransport;
  const handle = serveStdio((ctx) => options.buildServer(ctx), {
    transport,
    legacy: options.legacy,
    onerror: (error) => {
      options.logger.error({ err: error }, "MCP STDIO handler error");
    },
  });
  options.logger.info("better-unraid-mcp ready (stdio transport)");
  return handle;
}
