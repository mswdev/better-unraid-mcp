import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  type NodeMcpRequestHandler,
  toNodeHandler,
  toWebRequest,
} from "@modelcontextprotocol/node";
import {
  createMcpHandler,
  InMemoryServerEventBus,
  isJsonContentType,
  isLegacyRequest,
  type McpRequestContext,
  type McpServer,
  type ServerEventBus,
} from "@modelcontextprotocol/server";
import type { Logger } from "pino";
import type { LiveResourceHub } from "../resources/live-resources.js";
import type { ToolCallTracker } from "../ToolCallTracker.js";
import type { AuthFailureTracker } from "./AuthFailureTracker.js";
import { AUTH_FAILURE_SWEEP_INTERVAL_MS } from "./auth-failure-limits.js";
import type { AuthFailureKind } from "./auth-failure-types.js";
import { authorizeRequest } from "./authorization.js";
import { describeAuthFailure } from "./describe-auth-failure.js";
import { answerHealthCheck, HEALTH_CHECK_PATH } from "./health-check.js";
import { isAllowedHost } from "./host-guard.js";
import { SESSION_SWEEP_INTERVAL_MS, type SessionStore } from "./http-sessions.js";
import { wrapHandlerWithLiveHub } from "./live-stream-bridge.js";

const MCP_PATH = "/mcp";
const UNPARSEABLE_PATH = "";
const STATUS_BAD_REQUEST = 400;
const STATUS_UNAUTHORIZED = 401;
const STATUS_FORBIDDEN = 403;
const STATUS_NOT_FOUND = 404;
const STATUS_METHOD_NOT_ALLOWED = 405;
const STATUS_PAYLOAD_TOO_LARGE = 413;
const STATUS_TOO_MANY_REQUESTS = 429;
const STATUS_SERVER_ERROR = 500;
const JSON_RPC_PARSE_ERROR = -32700;
const JSON_RPC_INTERNAL_ERROR = -32603;
const JSON_RPC_UNAUTHORIZED = -32001;
const JSON_RPC_FORBIDDEN = -32000;
const JSON_RPC_METHOD_NOT_ALLOWED = -32000;
const JSON_RPC_TOO_MANY_REQUESTS = -32000;
const MAX_BODY_BYTES = 1_000_000;
const SSE_KEEP_ALIVE_MS = 25_000;
const TOOL_CALL_METHOD = "tools/call";
const STATELESS_MCP_METHODS: readonly string[] = ["POST"];
const SESSION_MCP_METHODS: readonly string[] = ["POST", "GET", "DELETE"];

/** Options controlling the Streamable HTTP server (modern 2026-07-28 + legacy fallback/sessions). */
export interface HttpTransportOptions {
  buildServer: (ctx?: McpRequestContext) => McpServer | Promise<McpServer>;
  port: number;
  host: string;
  allowedHosts?: string[];
  bearerToken?: string;
  authFailures: AuthFailureTracker;
  /** When present, 2025-era requests route through stateful MCP sessions alongside stateless 2026-07-28. */
  sessionStore?: SessionStore;
  liveHub?: LiveResourceHub;
  eventBus?: ServerEventBus;
  keepAliveMs?: number;
  toolCalls?: Pick<ToolCallTracker, "track">;
  logger: Logger;
}

/** The slice of a `node:http` server that `startHttp` drives. Test seam. */
export interface HttpServerLike {
  on(event: "error", listener: (error: Error) => void): unknown;
  listen(port: number, host: string, onListening: () => void): unknown;
  close?(callback?: (error?: Error) => void): unknown;
  closeAllConnections?(): void;
}

/** Creates an HTTP server around a request listener: `node:http`'s `createServer` outside tests. */
export type HttpServerFactory = (
  listener: (request: IncomingMessage, response: ServerResponse) => void,
) => HttpServerLike;

/** Handle returned by {@link startHttp} to cleanly close the HTTP listener and MCP handlers. */
export interface HttpServerHandle {
  close(): Promise<void>;
}

type Sweeper = ReturnType<typeof setInterval>;

interface HttpDispatcher {
  modernNodeHandler: NodeMcpRequestHandler;
  close(): Promise<void>;
}

const dispatcherCache = new WeakMap<HttpTransportOptions, HttpDispatcher>();

/** Thrown when a request body exceeds the configured size limit. */
export class PayloadTooLargeError extends Error {}

function getServedMcpMethods(options: HttpTransportOptions): readonly string[] {
  return options.sessionStore ? SESSION_MCP_METHODS : STATELESS_MCP_METHODS;
}

/**
 * Reads a request body up to `maxBytes`, parsing it as JSON.
 *
 * @param request - The incoming HTTP request stream.
 * @param maxBytes - Maximum number of bytes to buffer before rejecting.
 * @returns The parsed JSON body, or `undefined` for an empty body.
 * @throws PayloadTooLargeError when the body exceeds `maxBytes`.
 * @throws SyntaxError when the body is not valid JSON.
 */
export async function readJsonBody(request: IncomingMessage, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    total += (chunk as Buffer).length;
    if (total > maxBytes) {
      throw new PayloadTooLargeError("Request body too large");
    }
    chunks.push(chunk as Buffer);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw.length > 0 ? JSON.parse(raw) : undefined;
}

export function requestPath(request: IncomingMessage): string {
  const parsed = URL.parse(request.url ?? "/", "http://localhost");
  if (!parsed) {
    return UNPARSEABLE_PATH;
  }
  const { pathname } = parsed;
  return pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
}

function writeJsonRpcError(
  response: ServerResponse,
  details: { status: number; code: number; message: string; headers?: Record<string, string> },
): void {
  if (response.headersSent) {
    response.end();
    return;
  }
  const body = JSON.stringify({
    jsonrpc: "2.0",
    error: { code: details.code, message: details.message },
    id: null,
  });
  response
    .writeHead(details.status, { "content-type": "application/json", ...details.headers })
    .end(body);
}

function writeUnauthorized(response: ServerResponse): void {
  writeJsonRpcError(response, {
    status: STATUS_UNAUTHORIZED,
    code: JSON_RPC_UNAUTHORIZED,
    message: "Unauthorized: missing or invalid bearer token",
    headers: { "www-authenticate": "Bearer" },
  });
}

function writeTooManyAuthFailures(response: ServerResponse, retryAfterSeconds: number): void {
  writeJsonRpcError(response, {
    status: STATUS_TOO_MANY_REQUESTS,
    code: JSON_RPC_TOO_MANY_REQUESTS,
    message: "Too many failed authentication attempts; retry later",
    headers: { "retry-after": String(retryAfterSeconds) },
  });
}

function rejectUnauthenticated(
  request: IncomingMessage,
  response: ServerResponse,
  failure: { kind: AuthFailureKind; authFailures: AuthFailureTracker },
): void {
  const verdict = failure.authFailures.record(describeAuthFailure(request, failure.kind));
  if (verdict.isThrottled) {
    writeTooManyAuthFailures(response, verdict.retryAfterSeconds);
    return;
  }
  writeUnauthorized(response);
}

function writeMethodNotAllowed(response: ServerResponse, allowedMethods: readonly string[]): void {
  writeJsonRpcError(response, {
    status: STATUS_METHOD_NOT_ALLOWED,
    code: JSON_RPC_METHOD_NOT_ALLOWED,
    message: "Method not allowed",
    headers: { allow: allowedMethods.join(", ") },
  });
}

function writeNotFound(response: ServerResponse): void {
  const body = JSON.stringify({ error: "Not found. POST JSON-RPC to /mcp." });
  response.writeHead(STATUS_NOT_FOUND, { "content-type": "application/json" }).end(body);
}

function createDispatcher(options: HttpTransportOptions): HttpDispatcher {
  const onError = (error: Error) => options.logger.error({ err: error }, "MCP HTTP handler error");
  const eventBus = options.eventBus ?? new InMemoryServerEventBus(onError);
  const stopHub = options.liveHub
    ? options.liveHub.onUpdate((uri) => eventBus.publish({ kind: "resource_updated", uri }))
    : undefined;
  const rawHandler = createMcpHandler((ctx) => options.buildServer(ctx), {
    legacy: options.sessionStore ? "reject" : "stateless",
    responseMode: "sse",
    keepAliveMs: options.keepAliveMs ?? SSE_KEEP_ALIVE_MS,
    bus: eventBus,
    maxRequestBodySize: MAX_BODY_BYTES,
    onerror: onError,
  });
  const wrapped = wrapHandlerWithLiveHub(rawHandler, options.liveHub);
  const modernNodeHandler = toNodeHandler(wrapped, {
    maxRequestBodySize: MAX_BODY_BYTES,
    onerror: onError,
  });
  return {
    modernNodeHandler,
    close: async () => {
      stopHub?.();
      await wrapped.close();
      await options.sessionStore?.closeAll();
    },
  };
}

function getDispatcher(options: HttpTransportOptions): HttpDispatcher {
  const existing = dispatcherCache.get(options);
  if (existing) {
    return existing;
  }
  const created = createDispatcher(options);
  dispatcherCache.set(options, created);
  return created;
}

function normalizeRequestHeaders(request: IncomingMessage): IncomingMessage {
  return request.headers
    ? request
    : (Object.assign(Object.create(request), { headers: {} }) as IncomingMessage);
}

function hasNonJsonContentType(request: IncomingMessage): boolean {
  const raw = request.headers?.["content-type"];
  return typeof raw === "string" && !isJsonContentType(raw);
}

function isToolCallRequest(body: unknown): boolean {
  return (
    typeof body === "object" &&
    body !== null &&
    "method" in body &&
    body.method === TOOL_CALL_METHOD
  );
}

function countToolCallResponse(
  body: unknown,
  response: ServerResponse,
  toolCalls: HttpTransportOptions["toolCalls"],
): void {
  if (!toolCalls || response.closed || !isToolCallRequest(body)) {
    return;
  }
  void toolCalls.track(
    () => new Promise<void>((resolve) => response.once("close", () => resolve())),
  );
}

async function dispatchPost(
  request: IncomingMessage,
  response: ServerResponse,
  options: HttpTransportOptions,
): Promise<void> {
  const dispatcher = getDispatcher(options);
  const normalized = normalizeRequestHeaders(request);
  if (hasNonJsonContentType(normalized)) {
    await dispatcher.modernNodeHandler(normalized, response);
    return;
  }
  const body = await readJsonBody(request, MAX_BODY_BYTES);
  countToolCallResponse(body, response, options.toolCalls);
  if (!options.sessionStore) {
    await dispatcher.modernNodeHandler(normalized, response, body);
    return;
  }
  const probe = await toWebRequest(normalized, body, { maxRequestBodySize: MAX_BODY_BYTES });
  if (await isLegacyRequest(probe, body, { maxRequestBodySize: MAX_BODY_BYTES })) {
    await options.sessionStore.handle(request, response, body);
    return;
  }
  await dispatcher.modernNodeHandler(normalized, response, body);
}

async function handleSessionNonPost(
  request: IncomingMessage,
  response: ServerResponse,
  sessionStore: SessionStore,
): Promise<void> {
  await sessionStore.handle(request, response, undefined);
}

function handleRouteFailure(error: unknown, response: ServerResponse, logger: Logger): void {
  if (error instanceof PayloadTooLargeError) {
    writeJsonRpcError(response, {
      status: STATUS_PAYLOAD_TOO_LARGE,
      code: JSON_RPC_PARSE_ERROR,
      message: "Request body too large",
    });
    return;
  }
  if (error instanceof SyntaxError) {
    writeJsonRpcError(response, {
      status: STATUS_BAD_REQUEST,
      code: JSON_RPC_PARSE_ERROR,
      message: "Parse error",
    });
    return;
  }
  logger.error({ err: error }, "Unhandled error in MCP HTTP handler");
  writeJsonRpcError(response, {
    status: STATUS_SERVER_ERROR,
    code: JSON_RPC_INTERNAL_ERROR,
    message: "Internal server error",
  });
}

export async function routeRequest(
  request: IncomingMessage,
  response: ServerResponse,
  options: HttpTransportOptions,
): Promise<void> {
  const path = requestPath(request);
  if (path === HEALTH_CHECK_PATH) {
    answerHealthCheck(request, response);
    return;
  }
  if (path !== MCP_PATH) {
    writeNotFound(response);
    return;
  }
  await routeMcpRequest(request, response, options);
}

async function routeMcpRequest(
  request: IncomingMessage,
  response: ServerResponse,
  options: HttpTransportOptions,
): Promise<void> {
  const servedMethods = getServedMcpMethods(options);
  if (!servedMethods.includes(request.method ?? "")) {
    writeMethodNotAllowed(response, servedMethods);
    return;
  }
  if (!isAllowedHost(request.headers?.host, options.allowedHosts)) {
    writeJsonRpcError(response, {
      status: STATUS_FORBIDDEN,
      code: JSON_RPC_FORBIDDEN,
      message: "Invalid Host header",
    });
    return;
  }
  const authorization = authorizeRequest(request, options.bearerToken);
  if (authorization.kind !== "authorized") {
    rejectUnauthenticated(request, response, {
      kind: authorization.kind,
      authFailures: options.authFailures,
    });
    return;
  }
  await dispatchMcpRequest(request, response, options);
}

async function dispatchMcpRequest(
  request: IncomingMessage,
  response: ServerResponse,
  options: HttpTransportOptions,
): Promise<void> {
  try {
    if (request.method === "POST" || !options.sessionStore) {
      await dispatchPost(request, response, options);
      return;
    }
    await handleSessionNonPost(request, response, options.sessionStore);
  } catch (error) {
    handleRouteFailure(error, response, options.logger);
  }
}

function closeHttpServer(httpServer: HttpServerLike): Promise<void> {
  if (!httpServer.close) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    httpServer.close?.((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
    httpServer.closeAllConnections?.();
  });
}

function startSweeper(sweep: () => void, intervalMs: number): Sweeper {
  const sweeper = setInterval(sweep, intervalMs);
  sweeper.unref();
  return sweeper;
}

function startSweepers(options: HttpTransportOptions): Sweeper[] {
  const { sessionStore, authFailures } = options;
  const sweepers: Sweeper[] = [];
  if (sessionStore) {
    sweepers.push(startSweeper(() => sessionStore.sweep(), SESSION_SWEEP_INTERVAL_MS));
  }
  if (options.bearerToken !== undefined) {
    sweepers.push(startSweeper(() => authFailures.sweep(), AUTH_FAILURE_SWEEP_INTERVAL_MS));
  }
  return sweepers;
}

function stopSweepers(sweepers: readonly Sweeper[]): void {
  for (const sweeper of sweepers) {
    clearInterval(sweeper);
  }
}

function buildServerHandle(input: {
  options: HttpTransportOptions;
  httpServer: HttpServerLike;
  sweepers: readonly Sweeper[];
  dispatcher: HttpDispatcher;
}): HttpServerHandle {
  return {
    close: async () => {
      stopSweepers(input.sweepers);
      dispatcherCache.delete(input.options);
      await input.dispatcher.close();
      await closeHttpServer(input.httpServer);
    },
  };
}

function createRequestListener(options: HttpTransportOptions) {
  return (request: IncomingMessage, response: ServerResponse) => {
    routeRequest(request, response, options).catch((error) => {
      options.logger.error({ err: error }, "Fatal error routing MCP request");
      if (!response.headersSent) {
        response.writeHead(STATUS_SERVER_ERROR).end();
      }
    });
  };
}

/**
 * Starts the Streamable HTTP server supporting 2026-07-28 stateless discovery,
 * `input_required`, and SSE `subscriptions/listen` alongside optional stateful
 * legacy sessions.
 *
 * @param options - Server factory, bind host/port, allowed hosts, and logger.
 * @param createHttpServer - Builds the listening server; `node:http` `createServer` outside tests.
 * @returns Handle whose `close()` shuts down the HTTP server and active MCP handlers.
 */
export function startHttp(
  options: HttpTransportOptions,
  createHttpServer: HttpServerFactory = createServer,
): Promise<HttpServerHandle> {
  const dispatcher = getDispatcher(options);
  return new Promise((resolve, reject) => {
    const httpServer = createHttpServer(createRequestListener(options));
    const sweepers = startSweepers(options);
    httpServer.on("error", (error) => {
      stopSweepers(sweepers);
      dispatcherCache.delete(options);
      void dispatcher.close();
      options.logger.error({ err: error }, "HTTP server error");
      reject(error);
    });
    httpServer.listen(options.port, options.host, () => {
      options.logger.info(
        `better-unraid-mcp ready (http transport on ${options.host}:${options.port}${MCP_PATH})`,
      );
      resolve(buildServerHandle({ options, httpServer, sweepers, dispatcher }));
    });
  });
}
