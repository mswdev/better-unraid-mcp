import { IncomingMessage, ServerResponse } from "node:http";
import { Duplex } from "node:stream";
import { McpServer } from "@modelcontextprotocol/server";
import type { Logger } from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ToolCallTracker } from "../ToolCallTracker.js";
import { AuthFailureTracker } from "./AuthFailureTracker.js";
import { AUTH_FAILURE_SWEEP_INTERVAL_MS, AUTH_FAILURE_WINDOW_MS } from "./auth-failure-limits.js";
import {
  type HttpServerFactory,
  type HttpTransportOptions,
  readJsonBody,
  requestPath,
  routeRequest,
  startHttp,
} from "./http.js";
import {
  SESSION_IDLE_EXPIRY_MS,
  SESSION_SWEEP_INTERVAL_MS,
  SessionStore,
} from "./http-sessions.js";
import {
  createSlowToolServer,
  SLOW_TOOL_NAME,
  SLOW_TOOL_OUTPUT,
  waitSeveralTurns,
} from "./test-support.js";

/** Builds a fake IncomingMessage that yields `body` as a single chunk. */
function fakeRequest(
  method: string | undefined,
  url: string | undefined,
  body?: string,
): IncomingMessage {
  async function* chunks() {
    if (body !== undefined) {
      yield Buffer.from(body);
    }
  }
  return { method, url, [Symbol.asyncIterator]: chunks } as unknown as IncomingMessage;
}

function fakeResponse() {
  const calls = { status: 0, body: "", headers: {} as Record<string, unknown> };
  const response = {
    headersSent: false,
    writeHead(status: number, headers: Record<string, unknown> = {}) {
      calls.status = status;
      calls.headers = headers;
      this.headersSent = true;
      return this;
    },
    end(body?: string) {
      if (body) {
        calls.body = body;
      }
    },
    on() {
      return this;
    },
  };
  return { response: response as unknown as ServerResponse, calls };
}

const noopLogger = { error() {}, info() {}, warn() {} } as unknown as Logger;

/** Stands in for a server factory that fails: the handler must answer 500, not crash. */
function failingBuildServer(): McpServer {
  throw new Error("server construction failed");
}

const options: HttpTransportOptions = {
  buildServer: failingBuildServer,
  port: 0,
  host: "127.0.0.1",
  logger: noopLogger,
  authFailures: new AuthFailureTracker({ logger: noopLogger, now: Date.now }),
};

describe("requestPath", () => {
  it("strips the query string", () => {
    expect(requestPath(fakeRequest("POST", "/mcp?foo=bar"))).toBe("/mcp");
  });

  it("strips a trailing slash", () => {
    expect(requestPath(fakeRequest("POST", "/mcp/"))).toBe("/mcp");
  });
});

describe("readJsonBody", () => {
  it("parses a valid JSON body", async () => {
    const parsed = await readJsonBody(fakeRequest("POST", "/mcp", '{"a":1}'), 1000);

    expect(parsed).toEqual({ a: 1 });
  });

  it("returns undefined for an empty body", async () => {
    const parsed = await readJsonBody(fakeRequest("POST", "/mcp"), 1000);

    expect(parsed).toBeUndefined();
  });

  it("throws SyntaxError on malformed JSON", async () => {
    await expect(readJsonBody(fakeRequest("POST", "/mcp", "{ not json"), 1000)).rejects.toThrow(
      SyntaxError,
    );
  });
});

describe("routeRequest", () => {
  it("returns 404 for a non-/mcp path", async () => {
    const { response, calls } = fakeResponse();

    await routeRequest(fakeRequest("POST", "/other"), response, options);

    expect(calls.status).toBe(404);
  });

  it.each(["GET", "POST", "PUT", "DELETE"])(
    "returns 404 with the usage hint for %s on a non-/mcp path",
    async (method) => {
      const { response, calls } = fakeResponse();

      await routeRequest(fakeRequest(method, "/other"), response, options);

      expect(calls.status).toBe(404);
      expect(JSON.parse(calls.body)).toEqual({ error: "Not found. POST JSON-RPC to /mcp." });
    },
  );

  it.each(["GET", "DELETE", "PUT", "HEAD", "OPTIONS"])(
    "returns 405 with Allow: POST for %s /mcp without sessions",
    async (method) => {
      const { response, calls } = fakeResponse();

      await routeRequest(fakeRequest(method, "/mcp"), response, options);

      expect(calls.status).toBe(405);
      expect(calls.headers.allow).toBe("POST");
    },
  );

  it.each(["PUT", "PATCH", "HEAD", "OPTIONS"])(
    "returns 405 with Allow: POST, GET, DELETE for %s /mcp with sessions",
    async (method) => {
      const { response, calls } = fakeResponse();
      const sessionStore = new SessionStore({
        buildServer: failingBuildServer,
        logger: noopLogger,
      });

      await routeRequest(fakeRequest(method, "/mcp"), response, { ...options, sessionStore });

      expect(calls.status).toBe(405);
      expect(calls.headers.allow).toBe("POST, GET, DELETE");
    },
  );

  it("describes the 405 on /mcp as a JSON-RPC error", async () => {
    const { response, calls } = fakeResponse();

    await routeRequest(fakeRequest("GET", "/mcp"), response, options);

    expect(calls.headers).toEqual({ "content-type": "application/json", allow: "POST" });
    expect(JSON.parse(calls.body)).toEqual({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed" },
      id: null,
    });
  });

  it.each([
    { mode: "without sessions", method: "GET", hasSessions: false },
    { mode: "with sessions", method: "PUT", hasSessions: true },
  ])(
    "returns 405 before the Host check and authentication $mode",
    async ({ method, hasSessions }) => {
      const { response, calls } = fakeResponse();
      const request = Object.assign(fakeRequest(method, "/mcp"), {
        headers: { host: "evil.example" },
      }) as IncomingMessage;
      const sessionStore = hasSessions
        ? new SessionStore({ buildServer: failingBuildServer, logger: noopLogger })
        : undefined;

      await routeRequest(request, response, {
        ...options,
        allowedHosts: ["localhost"],
        bearerToken: "expected-token",
        sessionStore,
      });

      expect(calls.status).toBe(405);
    },
  );

  it("returns 400 on a malformed JSON body without throwing", async () => {
    const { response, calls } = fakeResponse();

    await routeRequest(fakeRequest("POST", "/mcp", "{ not json"), response, options);

    expect(calls.status).toBe(400);
    expect(calls.body).toContain("Parse error");
  });

  it("returns 413 when the body exceeds the size cap", async () => {
    const { response, calls } = fakeResponse();
    const huge = "x".repeat(2_000_000);

    await routeRequest(fakeRequest("POST", "/mcp", huge), response, options);

    expect(calls.status).toBe(413);
  });
});

/** Builds a fake IncomingMessage with headers, yielding `body` as one chunk. */
function fakeAuthedRequest(headers: Record<string, string>, body = "{}"): IncomingMessage {
  const request = fakeRequest("POST", "/mcp", body) as IncomingMessage & {
    headers: Record<string, string>;
  };
  request.headers = headers;
  return request;
}

const MIXED_CASE_TOKEN = "Mixed-Case-Token-0123456789abcdefXYZ";

describe("routeRequest bearer auth", () => {
  const authedOptions = (): HttpTransportOptions => ({
    ...options,
    bearerToken: "expected-token",
    authFailures: new AuthFailureTracker({ logger: noopLogger, now: Date.now }),
  });

  it("rejects a request with no Authorization header", async () => {
    const { response, calls } = fakeResponse();

    await routeRequest(fakeAuthedRequest({}), response, authedOptions());

    expect(calls.status).toBe(401);
    expect(calls.body).toContain("Unauthorized");
  });

  it("rejects a wrong token", async () => {
    const { response, calls } = fakeResponse();

    await routeRequest(
      fakeAuthedRequest({ authorization: "Bearer wrong-token" }),
      response,
      authedOptions(),
    );

    expect(calls.status).toBe(401);
  });

  it("rejects a token that differs from the configured token only in letter case", async () => {
    const { response, calls } = fakeResponse();
    const routeOptions = { ...authedOptions(), bearerToken: MIXED_CASE_TOKEN };

    await routeRequest(
      fakeAuthedRequest({ authorization: `Bearer ${MIXED_CASE_TOKEN.toLowerCase()}` }),
      response,
      routeOptions,
    );

    expect(calls.status).toBe(401);
  });

  it("rejects a non-bearer scheme", async () => {
    const { response, calls } = fakeResponse();

    await routeRequest(
      fakeAuthedRequest({ authorization: "Basic abc" }),
      response,
      authedOptions(),
    );

    expect(calls.status).toBe(401);
  });

  it("passes a correct token through to the MCP handler", async () => {
    const { response, calls } = fakeResponse();

    await routeRequest(
      fakeAuthedRequest({ authorization: "Bearer expected-token" }),
      response,
      authedOptions(),
    );

    expect(calls.status).not.toBe(401);
  });

  it.each([
    "bearer expected-token",
    "BEARER expected-token",
    "bEaReR expected-token",
    "Bearer   expected-token",
  ])("accepts the bearer scheme in any letter case and spacing: %j", async (authorization) => {
    const { response, calls } = fakeResponse();

    await routeRequest(fakeAuthedRequest({ authorization }), response, authedOptions());

    expect(calls.status).not.toBe(401);
  });

  it.each([
    "Basic expected-token",
    "Bearerexpected-token",
    "Bearer\texpected-token",
    "Bearer ",
    "Bearer",
    "Basic bearer expected-token",
    "XBearer expected-token",
    "Bearer expected-token extra",
    "expected-token",
  ])(
    "rejects an Authorization header that is not a bearer scheme and token: %j",
    async (authorization) => {
      const { response, calls } = fakeResponse();

      await routeRequest(fakeAuthedRequest({ authorization }), response, authedOptions());

      expect(calls.status).toBe(401);
    },
  );
});

function healthRequest(method: string, headers: Record<string, string> = {}): IncomingMessage {
  return Object.assign(fakeRequest(method, "/healthz"), { headers }) as IncomingMessage;
}

const healthCheckModes = [
  { mode: "unauthenticated", extra: {} },
  { mode: "Host allow-list set", extra: { allowedHosts: ["unraid.example"] } },
  { mode: "bearer token required", extra: { bearerToken: "expected-token" } },
  {
    mode: "Host allow-list and bearer token",
    extra: { allowedHosts: ["unraid.example"], bearerToken: "expected-token" },
  },
  {
    mode: "sessions enabled",
    extra: {
      sessionStore: new SessionStore({ buildServer: failingBuildServer, logger: noopLogger }),
    },
  },
];

describe("routeRequest health check", () => {
  it.each(healthCheckModes)(
    "answers GET /healthz from a foreign Host without credentials ($mode)",
    async ({ extra }) => {
      const { response, calls } = fakeResponse();

      await routeRequest(healthRequest("GET", { host: "evil.example" }), response, {
        ...options,
        ...extra,
      });

      expect(calls.status).toBe(200);
      expect(calls.headers["content-type"]).toBe("application/json");
      expect(calls.headers["cache-control"]).toBe("no-store");
      expect(JSON.parse(calls.body)).toEqual({ status: "ok" });
    },
  );

  it.each(healthCheckModes)("answers HEAD /healthz with no body ($mode)", async ({ extra }) => {
    const { response, calls } = fakeResponse();

    await routeRequest(healthRequest("HEAD", { host: "evil.example" }), response, {
      ...options,
      ...extra,
    });

    expect(calls.status).toBe(200);
    expect(calls.body).toBe("");
  });

  it.each(healthCheckModes)(
    "answers POST /healthz with 405 and Allow: GET, HEAD ($mode)",
    async ({ extra }) => {
      const { response, calls } = fakeResponse();

      await routeRequest(healthRequest("POST", { host: "evil.example" }), response, {
        ...options,
        ...extra,
      });

      expect(calls.status).toBe(405);
      expect(calls.headers.allow).toBe("GET, HEAD");
    },
  );

  it("answers /healthz without building an MCP server or logging", async () => {
    let builds = 0;
    const { logger, infos, errors } = recordingLogger();
    const { response, calls } = fakeResponse();

    await routeRequest(healthRequest("GET"), response, {
      ...options,
      buildServer: () => {
        builds += 1;
        return buildRealServer();
      },
      logger,
    });

    expect(calls.status).toBe(200);
    expect(builds).toBe(0);
    expect(infos).toEqual([]);
    expect(errors).toEqual([]);
  });

  it("matches /healthz with a query string or trailing slash", async () => {
    const withQuery = fakeResponse();
    const withSlash = fakeResponse();

    await routeRequest(fakeRequest("GET", "/healthz?probe=1"), withQuery.response, options);
    await routeRequest(fakeRequest("GET", "/healthz/"), withSlash.response, options);

    expect(withQuery.calls.status).toBe(200);
    expect(withSlash.calls.status).toBe(200);
  });
});

describe("requestPath and method edge cases", () => {
  it("treats a request without a URL as the root path", () => {
    expect(requestPath(fakeRequest("POST", undefined))).toBe("/");
  });

  it("returns an empty path for a URL it cannot parse", () => {
    expect(requestPath(fakeRequest("GET", "//"))).toBe("");
  });

  it.each(["GET", "POST"])(
    "returns 404 for an unparseable URL on %s instead of failing",
    async (method) => {
      const { response, calls } = fakeResponse();

      await routeRequest(fakeRequest(method, "//"), response, options);

      expect(calls.status).toBe(404);
    },
  );

  it("returns 405 with Allow: POST, GET, DELETE for a request without a method in session mode", async () => {
    const { response, calls } = fakeResponse();
    const sessionStore = new SessionStore({ buildServer: failingBuildServer, logger: noopLogger });

    await routeRequest(fakeRequest(undefined, "/mcp"), response, { ...options, sessionStore });

    expect(calls.status).toBe(405);
    expect(calls.headers.allow).toBe("POST, GET, DELETE");
  });

  it("returns 405 with Allow: POST for a request without a method without sessions", async () => {
    const { response, calls } = fakeResponse();

    await routeRequest(fakeRequest(undefined, "/mcp"), response, options);

    expect(calls.status).toBe(405);
    expect(calls.headers.allow).toBe("POST");
  });

  it("only ends a response whose headers were already sent when routing throws", async () => {
    let wroteHead = false;
    let ended = false;
    const brokenRequest = {
      method: "POST",
      url: "/mcp",
      async *[Symbol.asyncIterator]() {
        yield Buffer.from("{");
        throw new Error("socket reset");
      },
    } as unknown as IncomingMessage;
    const response = {
      headersSent: true,
      writeHead() {
        wroteHead = true;
        return this;
      },
      end() {
        ended = true;
      },
      on() {
        return this;
      },
    } as unknown as ServerResponse;

    await routeRequest(brokenRequest, response, options);

    expect(wroteHead).toBe(false);
    expect(ended).toBe(true);
  });
});

/** An in-memory duplex socket that records every byte written to it. */
function memorySocket() {
  const written: Buffer[] = [];
  const socket = new Duplex({
    read() {},
    write(chunk, _encoding, callback) {
      written.push(Buffer.from(chunk));
      callback();
    },
  });
  return { socket, raw: () => Buffer.concat(written).toString("utf8") };
}

/** A fully-buffered request on the socket, shaped the way node's HTTP parser leaves it. */
function memoryRequest(
  socket: Duplex,
  method: string,
  extra: { body?: unknown; sessionId?: string },
) {
  const request = new IncomingMessage(socket as never);
  const headers: Record<string, string> = {
    host: "localhost",
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...(extra.sessionId ? { "mcp-session-id": extra.sessionId } : {}),
  };
  Object.assign(request, {
    method,
    url: "/mcp",
    headers,
    rawHeaders: Object.entries(headers).flat(),
  });
  if (extra.body !== undefined) {
    request.push(JSON.stringify(extra.body));
  }
  request.push(null);
  // Set by the HTTP parser on a real server; without it, reading the body destroys the socket.
  request.complete = true;
  return request;
}

/**
 * A real IncomingMessage/ServerResponse pair over an in-memory socket: the
 * SDK transport runs for real, but no listener or network is involved.
 */
function memoryExchange(method: string, extra: { body?: unknown; sessionId?: string } = {}) {
  const { socket, raw } = memorySocket();
  const request = memoryRequest(socket, method, extra);
  const response = new ServerResponse(request);
  response.assignSocket(socket as never);
  // Response bytes reach the socket asynchronously (corked writes, streamed SSE bodies).
  const finished = new Promise<void>((resolve) => response.on("finish", () => resolve()));
  return { request, response, finished, raw };
}

const initializeRequest = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test-client", version: "1.0.0" },
  },
};

const buildRealServer = () => new McpServer({ name: "test-server", version: "1.0.0" });

describe("routeRequest with the real SDK transport", () => {
  it("answers a stateless initialize through a fresh server and transport", async () => {
    const exchange = memoryExchange("POST", { body: initializeRequest });

    await routeRequest(exchange.request, exchange.response, {
      ...options,
      buildServer: buildRealServer,
    });
    await exchange.finished;

    expect(exchange.raw()).toMatch(/^HTTP\/1\.1 200 OK/);
    expect(exchange.raw()).toContain('"serverInfo":{"name":"test-server","version":"1.0.0"}');
  });

  it("closes the per-request server once the stateless response completes", async () => {
    const server = buildRealServer();
    const serverClosed = new Promise<void>((resolve) => {
      server.server.onclose = resolve;
    });
    const exchange = memoryExchange("POST", { body: initializeRequest });

    await routeRequest(exchange.request, exchange.response, {
      ...options,
      buildServer: () => server,
    });
    await exchange.finished;
    await serverClosed;

    expect(server.isConnected()).toBe(false);
  });

  it("opens a session on initialize and tears it down on DELETE", async () => {
    const sessionStore = new SessionStore({ buildServer: buildRealServer, logger: noopLogger });
    const sessionOptions = { ...options, sessionStore };
    const opened = memoryExchange("POST", { body: initializeRequest });
    await routeRequest(opened.request, opened.response, sessionOptions);
    await opened.finished;
    const sessionId = /mcp-session-id: (\S+)/i.exec(opened.raw())?.[1];
    const sizeAfterOpen = sessionStore.size();

    const closed = memoryExchange("DELETE", { sessionId });
    await routeRequest(closed.request, closed.response, sessionOptions);

    expect(sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(sizeAfterOpen).toBe(1);
    expect(sessionStore.size()).toBe(0);
  });
});

function recordingLogger() {
  const infos: string[] = [];
  const warns: string[] = [];
  const errors: string[] = [];
  let signalError: () => void = () => {};
  const errorLogged = new Promise<void>((resolve) => {
    signalError = resolve;
  });
  const logger = {
    info: (message: string) => infos.push(message),
    error: (_details: unknown, message: string) => {
      errors.push(message);
      signalError();
    },
    warn: (_details: unknown, message: string) => warns.push(message),
  } as unknown as Logger;
  return { logger, infos, warns, errors, errorLogged };
}

/** A fake node:http server: captures the request listener and scripts listen's outcome. */
function fakeHttpServer(outcome: "listening" | Error) {
  const captured: {
    listener?: (request: IncomingMessage, response: ServerResponse) => void;
    boundTo?: string;
  } = {};
  const factory: HttpServerFactory = (listener) => {
    captured.listener = listener;
    let onError: ((error: Error) => void) | undefined;
    return {
      on: (_event, errorListener) => {
        onError = errorListener;
      },
      listen: (port, host, onListening) => {
        captured.boundTo = `${host}:${port}`;
        if (outcome === "listening") {
          onListening();
          return;
        }
        onError?.(outcome);
      },
    };
  };
  return { factory, captured };
}

/** A response whose first writeHead throws (a client that already hung up). */
function hungUpResponse(headersSent: boolean) {
  const calls = { attempts: 0, statuses: [] as number[] };
  const response = {
    headersSent,
    writeHead(status: number) {
      calls.attempts += 1;
      if (calls.attempts === 1) {
        throw new Error("socket hang up");
      }
      calls.statuses.push(status);
      return this;
    },
    end() {},
  } as unknown as ServerResponse;
  return { response, calls };
}

/** A session store on a controllable clock whose fake transports initialize on first request. */
function clockedSessionStore(clock: { nowMs: number }) {
  let opened = 0;
  const sessionStore = new SessionStore({
    buildServer: () => ({ connect: async () => {}, close: async () => {} }) as unknown as McpServer,
    logger: noopLogger,
    now: () => clock.nowMs,
    buildTransport: (onInitialized) => ({
      handleRequest: async () => onInitialized(`session-${opened}`),
      close: async () => {},
    }),
  });
  const openSession = async () => {
    opened += 1;
    await sessionStore.handle(
      fakeRequest("POST", "/mcp"),
      fakeResponse().response,
      initializeRequest,
    );
  };
  return { sessionStore, openSession };
}

describe("startHttp", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("binds the configured host and port and logs readiness", async () => {
    const { logger, infos } = recordingLogger();
    const { factory, captured } = fakeHttpServer("listening");

    await startHttp({ ...options, host: "0.0.0.0", port: 8080, logger }, factory);

    expect(captured.boundTo).toBe("0.0.0.0:8080");
    expect(infos).toEqual(["better-unraid-mcp ready (http transport on 0.0.0.0:8080/mcp)"]);
  });

  it("logs nothing beyond readiness when the listener answers GET /healthz", async () => {
    const { logger, infos, warns, errors } = recordingLogger();
    const { factory, captured } = fakeHttpServer("listening");
    await startHttp({ ...options, logger }, factory);
    const { response, calls } = fakeResponse();

    captured.listener?.(healthRequest("GET"), response);
    await vi.waitFor(() => expect(calls.status).toBe(200));

    expect(infos).toEqual(["better-unraid-mcp ready (http transport on 127.0.0.1:0/mcp)"]);
    expect(warns).toEqual([]);
    expect(errors).toEqual([]);
  });

  it("rejects and clears session sweeper and dispatcher when bind fails", async () => {
    vi.useFakeTimers();
    const { logger, errors } = recordingLogger();
    const { factory } = fakeHttpServer(new Error("EADDRINUSE"));
    const sessionStore = new SessionStore({ buildServer: buildRealServer, logger });

    await expect(startHttp({ ...options, logger }, factory)).rejects.toThrow("EADDRINUSE");
    await expect(startHttp({ ...options, sessionStore, logger }, factory)).rejects.toThrow(
      "EADDRINUSE",
    );
    expect(errors).toEqual(["HTTP server error", "HTTP server error"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("schedules no sweeper in stateless mode without a bearer token", async () => {
    vi.useFakeTimers();
    const { factory } = fakeHttpServer("listening");

    await startHttp(options, factory);

    expect(vi.getTimerCount()).toBe(0);
  });

  it("schedules only the session sweeper when sessions are on and no bearer token is set", async () => {
    vi.useFakeTimers();
    const sessionStore = new SessionStore({ buildServer: failingBuildServer, logger: noopLogger });
    const { factory } = fakeHttpServer("listening");

    const handle = await startHttp({ ...options, sessionStore }, factory);
    const timersWhileRunning = vi.getTimerCount();
    await handle.close();

    expect(timersWhileRunning).toBe(1);
  });

  it("keeps sweeping idle sessions on every interval in session mode", async () => {
    vi.useFakeTimers();
    const clock = { nowMs: 0 };
    const { sessionStore, openSession } = clockedSessionStore(clock);
    await openSession();
    const { factory } = fakeHttpServer("listening");
    await startHttp({ ...options, sessionStore }, factory);

    clock.nowMs += SESSION_IDLE_EXPIRY_MS + 1;
    await vi.advanceTimersByTimeAsync(SESSION_SWEEP_INTERVAL_MS);
    const sizeAfterFirstSweep = sessionStore.size();
    await openSession();
    clock.nowMs += SESSION_IDLE_EXPIRY_MS + 1;
    await vi.advanceTimersByTimeAsync(SESSION_SWEEP_INTERVAL_MS);

    expect(sizeAfterFirstSweep).toBe(0);
    expect(sessionStore.size()).toBe(0);
  });

  it("logs a routing crash and answers 500 when no headers were sent", async () => {
    const { logger, errors, errorLogged } = recordingLogger();
    const { factory, captured } = fakeHttpServer("listening");
    await startHttp({ ...options, logger }, factory);
    const { response, calls } = hungUpResponse(false);

    captured.listener?.(fakeRequest("GET", "/elsewhere"), response);
    await errorLogged;

    expect(errors).toEqual(["Fatal error routing MCP request"]);
    expect(calls.statuses).toEqual([500]);
  });

  it("logs a routing crash without rewriting a response that already started", async () => {
    const { logger, errors, errorLogged } = recordingLogger();
    const { factory, captured } = fakeHttpServer("listening");
    await startHttp({ ...options, logger }, factory);
    const { response, calls } = hungUpResponse(true);

    captured.listener?.(fakeRequest("GET", "/elsewhere"), response);
    await errorLogged;

    expect(errors).toEqual(["Fatal error routing MCP request"]);
    expect(calls.attempts).toBe(1);
  });

  it("closes underlying http server, session store, and live hub subscriptions via handle.close()", async () => {
    const clock = { nowMs: 0 };
    const { sessionStore, openSession } = clockedSessionStore(clock);
    await openSession();
    const { logger } = recordingLogger();
    let closedServer = false;
    const factory: HttpServerFactory = () => ({
      on() {
        return this;
      },
      listen(_port, _host, onListening) {
        onListening();
        return this;
      },
      close(cb) {
        closedServer = true;
        cb?.();
        return this;
      },
    });

    const handle = await startHttp({ ...options, sessionStore, logger }, factory);
    expect(sessionStore.size()).toBe(1);
    await handle.close();
    expect(sessionStore.size()).toBe(0);
    expect(closedServer).toBe(true);

    const failingFactory: HttpServerFactory = () => ({
      on() {
        return this;
      },
      listen(_port, _host, onListening) {
        onListening();
        return this;
      },
      close(cb) {
        cb?.(new Error("close failed"));
        return this;
      },
    });
    const failingHandle = await startHttp({ ...options, logger }, failingFactory);
    await expect(failingHandle.close()).rejects.toThrow("close failed");

    const { factory: noCloseFactory } = fakeHttpServer("listening");
    const noCloseHandle = await startHttp({ ...options, logger }, noCloseFactory);
    await expect(noCloseHandle.close()).resolves.toBeUndefined();
  });

  it("stops listening and then drops the connections still open so handle.close() can finish", async () => {
    const calls: string[] = [];
    let finishClose: ((error?: Error) => void) | undefined;
    const factory: HttpServerFactory = () => ({
      on() {
        return this;
      },
      listen(_port, _host, onListening) {
        onListening();
        return this;
      },
      close(callback) {
        calls.push("close");
        finishClose = callback;
        return this;
      },
      closeAllConnections() {
        calls.push("closeAllConnections");
        finishClose?.();
      },
    });
    const handle = await startHttp(options, factory);

    await handle.close();

    expect(calls).toEqual(["close", "closeAllConnections"]);
  });
});

describe("routeRequest Host guard and modern/legacy separation", () => {
  it("rejects disallowed Host headers with 403", async () => {
    const request = Object.assign(fakeRequest("POST", "/mcp", "{}"), {
      headers: { host: "evil.example" },
    }) as IncomingMessage;
    const { response, calls } = fakeResponse();

    await routeRequest(request, response, { ...options, allowedHosts: ["localhost"] });

    expect(calls.status).toBe(403);
    expect(JSON.parse(calls.body).error.message).toBe("Invalid Host header");
  });

  it("returns 415 on non-JSON Content-Type in stateless mode and routes modern server/discover in session mode", async () => {
    const { response: nonJsonRes, calls: nonJsonCalls } = fakeResponse();
    const nonJsonReq = Object.assign(fakeRequest("POST", "/mcp", "plain"), {
      headers: { host: "localhost", "content-type": "text/plain" },
    }) as IncomingMessage;
    await routeRequest(nonJsonReq, nonJsonRes, { ...options, buildServer: buildRealServer });
    expect(nonJsonCalls.status).toBe(415);

    const sessionStore = new SessionStore({ buildServer: buildRealServer, logger: noopLogger });
    const sessionOptions = { ...options, buildServer: buildRealServer, sessionStore };
    const modernDiscover = memoryExchange("POST", {
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "server/discover",
        params: {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {},
            "io.modelcontextprotocol/clientInfo": { name: "test-client", version: "1.0.0" },
          },
        },
      },
    });
    modernDiscover.request.headers["mcp-protocol-version"] = "2026-07-28";
    modernDiscover.request.headers["mcp-method"] = "server/discover";
    await routeRequest(modernDiscover.request, modernDiscover.response, sessionOptions);
    await modernDiscover.finished;
    expect(modernDiscover.raw()).toMatch(/^HTTP\/1\.1 200 OK/);
    expect(modernDiscover.raw()).not.toMatch(/mcp-session-id/i);
    expect(sessionStore.size()).toBe(0);
  });
});

interface CapturedLogCall {
  level: string;
  args: unknown[];
}

function capturingLogger() {
  const calls: CapturedLogCall[] = [];
  const captureAt =
    (level: string) =>
    (...args: unknown[]) => {
      calls.push({ level, args });
    };
  const logger = {
    debug: captureAt("debug"),
    info: captureAt("info"),
    warn: captureAt("warn"),
    error: captureAt("error"),
  } as unknown as Logger;
  return { logger, calls };
}

const LIMITED_TOKEN = "expected-token";
const THROTTLED_ADDRESS = "10.0.0.1";
const LIMIT_SUMMARY_MESSAGE = "HTTP authentication failures in the last window";

function limitedOptions(clock: { nowMs: number }) {
  const { logger, calls } = capturingLogger();
  const authFailures = new AuthFailureTracker({ logger, now: () => clock.nowMs });
  const limited: HttpTransportOptions = {
    ...options,
    bearerToken: LIMITED_TOKEN,
    logger,
    authFailures,
  };
  return { limited, calls, authFailures };
}

function requestFromAddress(
  remoteAddress: string | undefined,
  headers: Record<string, string>,
): IncomingMessage {
  return Object.assign(fakeRequest("POST", "/mcp", "{}"), {
    headers,
    socket: { remoteAddress },
  }) as IncomingMessage;
}

async function sendFromAddress(
  routeOptions: HttpTransportOptions,
  remoteAddress: string | undefined,
  headers: Record<string, string>,
) {
  const { response, calls } = fakeResponse();
  await routeRequest(requestFromAddress(remoteAddress, headers), response, routeOptions);
  return calls;
}

async function sendWrongTokens(
  routeOptions: HttpTransportOptions,
  remoteAddress: string | undefined,
  count: number,
): Promise<number[]> {
  const statuses: number[] = [];
  for (let attempt = 0; attempt < count; attempt += 1) {
    const calls = await sendFromAddress(routeOptions, remoteAddress, {
      authorization: "Bearer wrong-token",
    });
    statuses.push(calls.status);
  }
  return statuses;
}

function summaryFields(calls: CapturedLogCall[]): unknown[] {
  return calls.filter((call) => call.args[1] === LIMIT_SUMMARY_MESSAGE).map((call) => call.args[0]);
}

describe("routeRequest failed-authentication limits", () => {
  it("answers the first ten wrong credentials from a source with 401 and the eleventh with 429", async () => {
    const { limited } = limitedOptions({ nowMs: 0 });

    const statuses = await sendWrongTokens(limited, THROTTLED_ADDRESS, 11);

    expect(statuses).toEqual([...Array(10).fill(401), 429]);
  });

  it("answers a throttled source with 429, Retry-After and a JSON-RPC error body", async () => {
    const clock = { nowMs: 0 };
    const { limited } = limitedOptions(clock);
    await sendWrongTokens(limited, THROTTLED_ADDRESS, 10);

    clock.nowMs = 1;
    const calls = await sendFromAddress(limited, THROTTLED_ADDRESS, {
      authorization: "Basic d3Jvbmc=",
    });

    expect(calls.status).toBe(429);
    expect(calls.headers).toEqual({ "content-type": "application/json", "retry-after": "60" });
    expect(JSON.parse(calls.body)).toEqual({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Too many failed authentication attempts; retry later" },
      id: null,
    });
  });

  it("answers a request without credentials with the usual 401 even when its source is throttled", async () => {
    const clock = { nowMs: 0 };
    const { limited, calls: logCalls, authFailures } = limitedOptions(clock);
    await sendWrongTokens(limited, THROTTLED_ADDRESS, 11);

    const calls = await sendFromAddress(limited, THROTTLED_ADDRESS, {});
    clock.nowMs = AUTH_FAILURE_WINDOW_MS;
    authFailures.sweep();

    expect(calls.status).toBe(401);
    expect(calls.headers).toEqual({
      "content-type": "application/json",
      "www-authenticate": "Bearer",
    });
    expect(JSON.parse(calls.body)).toEqual({
      jsonrpc: "2.0",
      error: { code: -32001, message: "Unauthorized: missing or invalid bearer token" },
      id: null,
    });
    expect(summaryFields(logCalls)).toEqual([
      { source: THROTTLED_ADDRESS, missing: 1, invalid: 10, throttled: 1, windowSeconds: 60 },
    ]);
  });

  it("never limits the valid token, even from a throttled source", async () => {
    const clock = { nowMs: 0 };
    const { limited, calls: logCalls, authFailures } = limitedOptions(clock);
    const realOptions = { ...limited, buildServer: buildRealServer };
    await sendWrongTokens(realOptions, undefined, 11);
    const exchange = memoryExchange("POST", { body: initializeRequest });
    exchange.request.headers.authorization = `Bearer ${LIMITED_TOKEN}`;

    await routeRequest(exchange.request, exchange.response, realOptions);
    await exchange.finished;
    const stillThrottled = await sendWrongTokens(realOptions, undefined, 1);
    clock.nowMs = AUTH_FAILURE_WINDOW_MS;
    authFailures.sweep();

    expect(exchange.raw()).toMatch(/^HTTP\/1\.1 200 OK/);
    expect(stillThrottled).toEqual([429]);
    expect(summaryFields(logCalls)).toEqual([
      { source: "unknown", missing: 0, invalid: 10, throttled: 2, windowSeconds: 60 },
    ]);
  });

  it("counts each socket address on its own", async () => {
    const { limited } = limitedOptions({ nowMs: 0 });
    await sendWrongTokens(limited, THROTTLED_ADDRESS, 11);

    const otherAddress = await sendWrongTokens(limited, "10.0.0.2", 1);

    expect(otherAddress).toEqual([401]);
  });

  it("keys on the socket address and ignores a changing X-Forwarded-For header", async () => {
    const { limited } = limitedOptions({ nowMs: 0 });
    const statuses: number[] = [];

    for (let attempt = 0; attempt < 11; attempt += 1) {
      const calls = await sendFromAddress(limited, THROTTLED_ADDRESS, {
        authorization: "Bearer wrong-token",
        "x-forwarded-for": `203.0.113.${attempt}`,
      });
      statuses.push(calls.status);
    }

    expect(statuses).toEqual([...Array(10).fill(401), 429]);
  });

  it("logs the first failure with the socket address, the kind and the raw forwarded-for value", async () => {
    const { limited, calls: logCalls } = limitedOptions({ nowMs: 0 });

    await sendFromAddress(limited, THROTTLED_ADDRESS, {
      authorization: "Bearer wrong-token",
      "x-forwarded-for": "203.0.113.9, 10.0.0.1",
    });

    expect(logCalls).toEqual([
      {
        level: "warn",
        args: [
          {
            source: THROTTLED_ADDRESS,
            kind: "invalid credential",
            unverifiedClientForwardedFor: "203.0.113.9, 10.0.0.1",
          },
          "HTTP authentication failed",
        ],
      },
    ]);
  });

  it("logs a placeholder source for a request without a socket address or headers", async () => {
    const { limited, calls: logCalls } = limitedOptions({ nowMs: 0 });
    const { response, calls } = fakeResponse();

    await routeRequest(fakeRequest("POST", "/mcp", "{}"), response, limited);

    expect(calls.status).toBe(401);
    expect(logCalls.map((call) => call.args[0])).toEqual([
      { source: "unknown", kind: "missing credential" },
    ]);
  });

  it("never logs the presented credential, the configured token or the Authorization header", async () => {
    const clock = { nowMs: 0 };
    const { limited, calls: logCalls, authFailures } = limitedOptions(clock);
    const presented = "presented-secret-credential";

    for (let attempt = 0; attempt < 11; attempt += 1) {
      await sendFromAddress(limited, THROTTLED_ADDRESS, {
        authorization: `Bearer ${presented}`,
        "x-forwarded-for": "203.0.113.9",
      });
    }
    await sendFromAddress(limited, THROTTLED_ADDRESS, { authorization: `Basic ${presented}` });
    await sendFromAddress(limited, THROTTLED_ADDRESS, { authorization: LIMITED_TOKEN });
    await sendFromAddress(limited, "10.0.0.2", { authorization: `Bearer ${presented}` });
    clock.nowMs = AUTH_FAILURE_WINDOW_MS;
    authFailures.sweep();
    const logged = JSON.stringify(logCalls);

    expect(logCalls).toHaveLength(4);
    expect(logged).not.toContain(presented);
    expect(logged).not.toContain(LIMITED_TOKEN);
    expect(logged).not.toMatch(/bearer|basic|authorization/i);
  });

  it("neither limits nor logs anything when no bearer token is configured", async () => {
    const clock = { nowMs: 0 };
    const { limited, calls: logCalls, authFailures } = limitedOptions(clock);
    const unauthenticated = { ...limited, bearerToken: undefined };

    const statuses = await sendWrongTokens(unauthenticated, THROTTLED_ADDRESS, 11);
    clock.nowMs = AUTH_FAILURE_WINDOW_MS;
    authFailures.sweep();

    expect(statuses).not.toContain(401);
    expect(statuses).not.toContain(429);
    expect(logCalls.filter((call) => call.level === "warn")).toEqual([]);
  });
});

describe("startHttp failed-authentication sweeper", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("summarises ended authentication windows on every interval when a bearer token is set", async () => {
    vi.useFakeTimers();
    const clock = { nowMs: 0 };
    const { limited, calls: logCalls, authFailures } = limitedOptions(clock);
    const { factory } = fakeHttpServer("listening");
    await startHttp(limited, factory);

    authFailures.record({ source: THROTTLED_ADDRESS, kind: "invalid" });
    clock.nowMs += AUTH_FAILURE_WINDOW_MS;
    await vi.advanceTimersByTimeAsync(AUTH_FAILURE_SWEEP_INTERVAL_MS);
    const summariesAfterFirstSweep = summaryFields(logCalls).length;
    authFailures.record({ source: THROTTLED_ADDRESS, kind: "missing" });
    clock.nowMs += AUTH_FAILURE_WINDOW_MS;
    await vi.advanceTimersByTimeAsync(AUTH_FAILURE_SWEEP_INTERVAL_MS);

    expect(AUTH_FAILURE_SWEEP_INTERVAL_MS).toBe(60_000);
    expect(summariesAfterFirstSweep).toBe(1);
    expect(summaryFields(logCalls)).toEqual([
      { source: THROTTLED_ADDRESS, missing: 0, invalid: 1, throttled: 0, windowSeconds: 60 },
      { source: THROTTLED_ADDRESS, missing: 1, invalid: 0, throttled: 0, windowSeconds: 60 },
    ]);
  });

  it("does not let the authentication sweeper keep the process alive", async () => {
    const { limited } = limitedOptions({ nowMs: 0 });
    const { factory } = fakeHttpServer("listening");
    const activeTimers = () =>
      process.getActiveResourcesInfo().filter((resource) => resource === "Timeout").length;
    const timersBefore = activeTimers();

    const handle = await startHttp(limited, factory);
    const timersWhileRunning = activeTimers();
    await handle.close();

    expect(timersWhileRunning).toBe(timersBefore);
  });

  it("schedules one sweeper with a bearer token and clears it on close", async () => {
    vi.useFakeTimers();
    const { limited } = limitedOptions({ nowMs: 0 });
    const { factory } = fakeHttpServer("listening");

    const handle = await startHttp(limited, factory);
    const timersWhileRunning = vi.getTimerCount();
    await handle.close();

    expect(timersWhileRunning).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears the authentication sweeper when bind fails", async () => {
    vi.useFakeTimers();
    const { limited } = limitedOptions({ nowMs: 0 });
    const { factory } = fakeHttpServer(new Error("EADDRINUSE"));

    await expect(startHttp(limited, factory)).rejects.toThrow("EADDRINUSE");

    expect(vi.getTimerCount()).toBe(0);
  });

  it("sweeps idle sessions and ended authentication windows on each run and stops on close", async () => {
    vi.useFakeTimers();
    const clock = { nowMs: 0 };
    const { sessionStore, openSession } = clockedSessionStore(clock);
    const { limited, calls: logCalls, authFailures } = limitedOptions(clock);
    await openSession();
    const { factory } = fakeHttpServer("listening");
    const handle = await startHttp({ ...limited, sessionStore }, factory);

    authFailures.record({ source: THROTTLED_ADDRESS, kind: "invalid" });
    clock.nowMs += Math.max(SESSION_IDLE_EXPIRY_MS, AUTH_FAILURE_WINDOW_MS) + 1;
    await vi.advanceTimersByTimeAsync(SESSION_SWEEP_INTERVAL_MS);
    const sessionsAfterSweep = sessionStore.size();
    const summariesAfterSweep = summaryFields(logCalls).length;
    await handle.close();

    expect(sessionsAfterSweep).toBe(0);
    expect(summariesAfterSweep).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears both sweepers when bind fails with sessions and a bearer token set", async () => {
    vi.useFakeTimers();
    const { limited } = limitedOptions({ nowMs: 0 });
    const sessionStore = new SessionStore({ buildServer: failingBuildServer, logger: noopLogger });
    const { factory } = fakeHttpServer(new Error("EADDRINUSE"));

    await expect(startHttp({ ...limited, sessionStore }, factory)).rejects.toThrow("EADDRINUSE");

    expect(vi.getTimerCount()).toBe(0);
  });
});

const TEST_KEEP_ALIVE_MS = 1_000;
const UNREF_PROBE_KEEP_ALIVE_MS = 4_321;
const DEFAULT_KEEP_ALIVE_MS = 25_000;
const SDK_SESSION_KEEP_ALIVE_MS = 15_000;

const modernSlowToolCall = {
  jsonrpc: "2.0",
  id: 7,
  method: "tools/call",
  params: {
    name: SLOW_TOOL_NAME,
    arguments: {},
    _meta: {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientCapabilities": {},
      "io.modelcontextprotocol/clientInfo": { name: "test-client", version: "1.0.0" },
    },
  },
};

const legacySlowToolCall = {
  jsonrpc: "2.0",
  id: 7,
  method: "tools/call",
  params: { name: SLOW_TOOL_NAME, arguments: {} },
};

type SlowToolServer = ReturnType<typeof createSlowToolServer>;
type MemoryExchange = ReturnType<typeof memoryExchange>;

function flushSocketWrites(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function advanceKeepAliveClock(milliseconds: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(milliseconds);
  await flushSocketWrites();
}

function modernSlowToolExchange(): MemoryExchange {
  const exchange = memoryExchange("POST", { body: modernSlowToolCall });
  Object.assign(exchange.request.headers, {
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": "tools/call",
    "mcp-name": SLOW_TOOL_NAME,
  });
  return exchange;
}

async function observeSlowToolCall(input: {
  exchange: MemoryExchange;
  slow: SlowToolServer;
  routeOptions: HttpTransportOptions;
}) {
  const routed = routeRequest(input.exchange.request, input.exchange.response, input.routeOptions);
  await input.slow.started.promise;
  await flushSocketWrites();
  const beforeKeepAlive = input.exchange.raw();
  await advanceKeepAliveClock(TEST_KEEP_ALIVE_MS);
  const whileRunning = input.exchange.raw();
  const timersWhileRunning = vi.getTimerCount();
  input.slow.release.resolve();
  await routed;
  await input.exchange.finished;
  return {
    beforeKeepAlive,
    whileRunning,
    timersWhileRunning,
    complete: input.exchange.raw(),
    timersAfterEnd: vi.getTimerCount(),
  };
}

async function openSlowToolSession(sessionOptions: HttpTransportOptions): Promise<string> {
  const opened = memoryExchange("POST", { body: initializeRequest });
  await routeRequest(opened.request, opened.response, sessionOptions);
  await opened.finished;
  return /mcp-session-id: (\S+)/i.exec(opened.raw())?.[1] ?? "";
}

interface CreatedInterval {
  delay: number | undefined;
  handle: NodeJS.Timeout;
}

function recordCreatedIntervals(): CreatedInterval[] {
  const created: CreatedInterval[] = [];
  const realSetInterval = globalThis.setInterval;
  const recordingSetInterval = (callback: () => void, delay?: number) => {
    const handle = realSetInterval(callback, delay);
    created.push({ delay, handle });
    return handle;
  };
  vi.spyOn(globalThis, "setInterval").mockImplementation(
    recordingSetInterval as typeof setInterval,
  );
  return created;
}

async function probeSlowCallKeepAliveTimer(exchange: MemoryExchange) {
  const created = recordCreatedIntervals();
  const slow = createSlowToolServer();
  const routed = routeRequest(exchange.request, exchange.response, {
    ...options,
    buildServer: slow.build,
    keepAliveMs: UNREF_PROBE_KEEP_ALIVE_MS,
  });
  await slow.started.promise;
  const keepAlive = created.find((entry) => entry.delay === UNREF_PROBE_KEEP_ALIVE_MS);
  const hasRef = keepAlive?.handle.hasRef();
  slow.release.resolve();
  await routed;
  await exchange.finished;
  return { isArmed: keepAlive !== undefined, hasRef };
}

async function disconnectDuringSlowCall(input: {
  exchange: MemoryExchange;
  slow: SlowToolServer;
  routeOptions: HttpTransportOptions;
  keepAliveWaitMs: number;
}) {
  const routed = routeRequest(input.exchange.request, input.exchange.response, input.routeOptions);
  await input.slow.started.promise;
  await advanceKeepAliveClock(input.keepAliveWaitMs);
  const timersBeforeDisconnect = vi.getTimerCount();
  input.exchange.request.socket.destroy();
  await routed;
  await flushSocketWrites();
  const timersAfterDisconnect = vi.getTimerCount();
  input.slow.release.resolve();
  await flushSocketWrites();
  return { timersBeforeDisconnect, timersAfterDisconnect, written: input.exchange.raw() };
}

describe("routeRequest slow tool calls", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("streams a slow 2026-07-28 tools/call as SSE and writes nothing before the first keep-alive", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const slow = createSlowToolServer();
    const exchange = modernSlowToolExchange();

    const observed = await observeSlowToolCall({
      exchange,
      slow,
      routeOptions: { ...options, buildServer: slow.build, keepAliveMs: TEST_KEEP_ALIVE_MS },
    });

    expect(observed.beforeKeepAlive).toBe("");
    expect(observed.whileRunning).toMatch(/^HTTP\/1\.1 200 OK/);
    expect(observed.whileRunning).toMatch(/content-type: text\/event-stream/i);
    expect(observed.whileRunning).toContain(": keepalive\n\n");
    expect(observed.whileRunning).not.toContain(SLOW_TOOL_OUTPUT);
    expect(observed.complete).toContain("event: message");
    expect(observed.complete).toContain(SLOW_TOOL_OUTPUT);
    expect(observed.timersWhileRunning).toBe(1);
    expect(observed.timersAfterEnd).toBe(0);
  });

  it("stops the keep-alive of a slow 2026-07-28 tools/call when the client disconnects", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const slow = createSlowToolServer();
    const exchange = modernSlowToolExchange();

    const observed = await disconnectDuringSlowCall({
      exchange,
      slow,
      routeOptions: { ...options, buildServer: slow.build, keepAliveMs: TEST_KEEP_ALIVE_MS },
      keepAliveWaitMs: TEST_KEEP_ALIVE_MS,
    });

    expect(observed.timersBeforeDisconnect).toBe(1);
    expect(observed.timersAfterDisconnect).toBe(0);
    expect(observed.written).not.toContain(SLOW_TOOL_OUTPUT);
  });

  it("sends the first keep-alive of a slow 2026-07-28 tools/call at 25 seconds by default", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const slow = createSlowToolServer();
    const exchange = modernSlowToolExchange();

    const routed = routeRequest(exchange.request, exchange.response, {
      ...options,
      buildServer: slow.build,
    });
    await slow.started.promise;
    await advanceKeepAliveClock(DEFAULT_KEEP_ALIVE_MS - 1);
    const justBefore = exchange.raw();
    await advanceKeepAliveClock(1);
    const atInterval = exchange.raw();
    slow.release.resolve();
    await routed;

    expect(justBefore).not.toContain(": keepalive");
    expect(atInterval).toContain(": keepalive\n\n");
  });

  it("streams a slow 2025-era stateless tools/call as SSE with the same keep-alive", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const slow = createSlowToolServer();
    const exchange = memoryExchange("POST", { body: legacySlowToolCall });

    const observed = await observeSlowToolCall({
      exchange,
      slow,
      routeOptions: { ...options, buildServer: slow.build, keepAliveMs: TEST_KEEP_ALIVE_MS },
    });

    expect(observed.beforeKeepAlive).toBe("");
    expect(observed.whileRunning).toMatch(/^HTTP\/1\.1 200 OK/);
    expect(observed.whileRunning).toMatch(/content-type: text\/event-stream/i);
    expect(observed.whileRunning).toContain(": keepalive\n\n");
    expect(observed.whileRunning).not.toContain(SLOW_TOOL_OUTPUT);
    expect(observed.complete).toContain("event: message");
    expect(observed.complete).toContain(SLOW_TOOL_OUTPUT);
    expect(observed.timersWhileRunning).toBe(1);
    expect(observed.timersAfterEnd).toBe(0);
  });

  it("flushes a slow session tools/call's SSE headers at once and keeps it alive every 15 seconds", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const slow = createSlowToolServer();
    const sessionStore = new SessionStore({ buildServer: slow.build, logger: noopLogger });
    const sessionOptions = { ...options, sessionStore };
    const sessionId = await openSlowToolSession(sessionOptions);
    const call = memoryExchange("POST", { body: legacySlowToolCall, sessionId });

    const routed = routeRequest(call.request, call.response, sessionOptions);
    await slow.started.promise;
    await flushSocketWrites();
    const beforeKeepAlive = call.raw();
    await advanceKeepAliveClock(SDK_SESSION_KEEP_ALIVE_MS - 1);
    const justBefore = call.raw();
    await advanceKeepAliveClock(1);
    const atInterval = call.raw();
    slow.release.resolve();
    await routed;
    await call.finished;
    await sessionStore.closeAll();

    expect(beforeKeepAlive).toMatch(/^HTTP\/1\.1 200 OK/);
    expect(beforeKeepAlive).toMatch(/content-type: text\/event-stream/i);
    expect(justBefore).not.toContain(": keepalive");
    expect(atInterval).toContain(": keepalive\n\n");
    expect(atInterval).not.toContain(SLOW_TOOL_OUTPUT);
    expect(call.raw()).toContain(SLOW_TOOL_OUTPUT);
  });

  it("stops the keep-alive of a slow 2025-era stateless tools/call when the client disconnects", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const slow = createSlowToolServer();
    const exchange = memoryExchange("POST", { body: legacySlowToolCall });

    const observed = await disconnectDuringSlowCall({
      exchange,
      slow,
      routeOptions: { ...options, buildServer: slow.build, keepAliveMs: TEST_KEEP_ALIVE_MS },
      keepAliveWaitMs: TEST_KEEP_ALIVE_MS,
    });

    expect(observed.timersBeforeDisconnect).toBe(1);
    expect(observed.timersAfterDisconnect).toBe(0);
    expect(observed.written).not.toContain(SLOW_TOOL_OUTPUT);
  });

  it("stops the keep-alive of a slow session tools/call when the client disconnects", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const slow = createSlowToolServer();
    const sessionStore = new SessionStore({ buildServer: slow.build, logger: noopLogger });
    const sessionOptions = { ...options, sessionStore };
    const sessionId = await openSlowToolSession(sessionOptions);
    const exchange = memoryExchange("POST", { body: legacySlowToolCall, sessionId });

    const observed = await disconnectDuringSlowCall({
      exchange,
      slow,
      routeOptions: sessionOptions,
      keepAliveWaitMs: SDK_SESSION_KEEP_ALIVE_MS,
    });
    await sessionStore.closeAll();

    expect(observed.timersBeforeDisconnect).toBe(1);
    expect(observed.timersAfterDisconnect).toBe(0);
    expect(observed.written).not.toContain(SLOW_TOOL_OUTPUT);
  });

  it("unrefs the keep-alive timer of a slow 2026-07-28 tools/call", async () => {
    const exchange = modernSlowToolExchange();

    const keepAlive = await probeSlowCallKeepAliveTimer(exchange);

    expect(keepAlive.isArmed).toBe(true);
    expect(keepAlive.hasRef).toBe(false);
  });

  it("unrefs the keep-alive timer of a slow 2025-era stateless tools/call", async () => {
    const exchange = memoryExchange("POST", { body: legacySlowToolCall });

    const keepAlive = await probeSlowCallKeepAliveTimer(exchange);

    expect(keepAlive.isArmed).toBe(true);
    expect(keepAlive.hasRef).toBe(false);
  });
});

function toolCallBody(method: string) {
  return { jsonrpc: "2.0", id: 1, method, params: { name: "array_status", arguments: {} } };
}

function recordingToolCalls() {
  const tracked: Array<Promise<unknown>> = [];
  const toolCalls: Pick<ToolCallTracker, "track"> = {
    track: <Result>(work: () => Result | Promise<Result>) => {
      const running = Promise.resolve(work());
      tracked.push(running);
      return running;
    },
  };
  return { toolCalls, tracked };
}

function closableResponse(isClosed: boolean) {
  const { response } = fakeResponse();
  const closeListeners: Array<() => void> = [];
  Object.assign(response, {
    closed: isClosed,
    once(event: string, listener: () => void) {
      if (event === "close") {
        closeListeners.push(listener);
      }
      return this;
    },
  });
  const close = () => {
    for (const listener of closeListeners) {
      listener();
    }
  };
  return { response, close };
}

describe("routeRequest tool call counting", () => {
  it("counts a tools/call POST until its response closes", async () => {
    const { toolCalls, tracked } = recordingToolCalls();
    const exchange = closableResponse(false);
    const request = fakeRequest("POST", "/mcp", JSON.stringify(toolCallBody("tools/call")));
    await routeRequest(request, exchange.response, { ...options, toolCalls });
    let isCounted = true;
    const counted = Promise.all(tracked).then(() => {
      isCounted = false;
    });

    await waitSeveralTurns();
    const isCountedBeforeClose = isCounted;
    exchange.close();
    await counted;

    expect(tracked).toHaveLength(1);
    expect(isCountedBeforeClose).toBe(true);
    expect(isCounted).toBe(false);
  });

  it.each([
    { label: "subscriptions/listen", body: JSON.stringify(toolCallBody("subscriptions/listen")) },
    { label: "tools/list", body: JSON.stringify(toolCallBody("tools/list")) },
    { label: "a batch holding a tools/call", body: JSON.stringify([toolCallBody("tools/call")]) },
    { label: "a bare string", body: JSON.stringify("tools/call") },
    { label: "null", body: "null" },
    { label: "an empty body", body: undefined },
  ])("does not count $label", async ({ body }) => {
    const { toolCalls, tracked } = recordingToolCalls();
    const exchange = closableResponse(false);

    await routeRequest(fakeRequest("POST", "/mcp", body), exchange.response, {
      ...options,
      toolCalls,
    });

    expect(tracked).toHaveLength(0);
  });

  it("does not count a tools/call whose response has already closed", async () => {
    const { toolCalls, tracked } = recordingToolCalls();
    const exchange = closableResponse(true);
    const request = fakeRequest("POST", "/mcp", JSON.stringify(toolCallBody("tools/call")));

    await routeRequest(request, exchange.response, { ...options, toolCalls });

    expect(tracked).toHaveLength(0);
  });
});
