import type { IncomingMessage, ServerResponse } from "node:http";
import type { McpServer } from "@modelcontextprotocol/server";
import type { Logger } from "pino";
import { describe, expect, it } from "vitest";
import {
  isInitializeRequest,
  SESSION_IDLE_EXPIRY_MS,
  SessionStore,
  type TransportLike,
} from "./http-sessions.js";

const noopLogger = { error() {}, info() {}, warn() {} } as unknown as Logger;

function fakeRequest(method: string, sessionId?: string): IncomingMessage {
  return {
    method,
    url: "/mcp",
    headers: sessionId ? { "mcp-session-id": sessionId } : {},
  } as unknown as IncomingMessage;
}

function fakeResponse() {
  const calls = { status: 0, body: "" };
  const closeListeners: Array<() => void> = [];
  const response = {
    headersSent: false,
    writeHead(status: number) {
      calls.status = status;
      return this;
    },
    end(body?: string) {
      if (body) {
        calls.body = body;
      }
    },
    on(event: string, listener: () => void) {
      if (event === "close") {
        closeListeners.push(listener);
      }
      return this;
    },
  };
  const closeStream = () => {
    for (const listener of closeListeners) {
      listener();
    }
  };
  return { response: response as unknown as ServerResponse, calls, closeStream };
}

const fakeServer = () =>
  ({ connect: async () => {}, close: async () => {} }) as unknown as McpServer;

/** Transport factory that self-assigns ids and records handled requests. */
function fakeTransportFactory() {
  const handled: unknown[] = [];
  const closed: string[] = [];
  let counter = 0;
  const factory = (onInitialized: (id: string) => void): TransportLike => {
    counter += 1;
    const id = `session-${counter}`;
    let initialized = false;
    return {
      handleRequest: async (_request, _response, body) => {
        handled.push(body);
        if (!initialized) {
          initialized = true;
          onInitialized(id);
        }
      },
      close: async () => {
        closed.push(id);
      },
    };
  };
  return { factory, handled, closed };
}

function storeWith(now: () => number) {
  const transports = fakeTransportFactory();
  const store = new SessionStore({
    buildServer: fakeServer,
    logger: noopLogger,
    now,
    buildTransport: transports.factory,
  });
  return { store, transports };
}

const initializeBody = { jsonrpc: "2.0", id: 1, method: "initialize", params: {} };

describe("isInitializeRequest", () => {
  it("recognizes a single initialize request", () => {
    expect(isInitializeRequest(initializeBody)).toBe(true);
  });

  it("recognizes a batch containing initialize", () => {
    expect(isInitializeRequest([{ method: "ping" }, initializeBody])).toBe(true);
  });

  it("rejects other methods and non-objects", () => {
    expect(isInitializeRequest({ method: "tools/list" })).toBe(false);
    expect(isInitializeRequest("nope")).toBe(false);
  });
});

describe("SessionStore", () => {
  it("creates a session for an initialize request", async () => {
    const { store } = storeWith(() => 0);
    const { response } = fakeResponse();

    await store.handle(fakeRequest("POST"), response, initializeBody);

    expect(store.size()).toBe(1);
  });

  it("rejects a non-initialize request without a session id", async () => {
    const { store } = storeWith(() => 0);
    const { response, calls } = fakeResponse();

    await store.handle(fakeRequest("POST"), response, { method: "tools/list" });

    expect(calls.status).toBe(400);
    expect(calls.body).toContain("Missing mcp-session-id");
    expect(store.size()).toBe(0);
  });

  it("returns 404 for an unknown session id", async () => {
    const { store } = storeWith(() => 0);
    const { response, calls } = fakeResponse();

    await store.handle(fakeRequest("POST", "ghost"), response, { method: "tools/list" });

    expect(calls.status).toBe(404);
    expect(calls.body).toContain("Session not found");
  });

  it("routes follow-up requests to the session transport", async () => {
    const { store, transports } = storeWith(() => 0);

    await store.handle(fakeRequest("POST"), fakeResponse().response, initializeBody);
    await store.handle(fakeRequest("POST", "session-1"), fakeResponse().response, {
      method: "tools/list",
    });

    expect(transports.handled).toHaveLength(2);
    expect(transports.handled[1]).toEqual({ method: "tools/list" });
  });

  it("tears the session down on DELETE", async () => {
    const { store, transports } = storeWith(() => 0);

    await store.handle(fakeRequest("POST"), fakeResponse().response, initializeBody);
    await store.handle(fakeRequest("DELETE", "session-1"), fakeResponse().response, undefined);

    expect(store.size()).toBe(0);
    expect(transports.closed).toEqual(["session-1"]);
  });

  it("sweeps sessions idle past the expiry window", async () => {
    let nowMs = 0;
    const { store, transports } = storeWith(() => nowMs);

    await store.handle(fakeRequest("POST"), fakeResponse().response, initializeBody);
    nowMs = SESSION_IDLE_EXPIRY_MS + 1;
    store.sweep();
    await Promise.resolve();

    expect(store.size()).toBe(0);
    expect(transports.closed).toEqual(["session-1"]);
  });

  it("keeps recently-touched sessions through a sweep", async () => {
    let nowMs = 0;
    const { store } = storeWith(() => nowMs);

    await store.handle(fakeRequest("POST"), fakeResponse().response, initializeBody);
    nowMs = SESSION_IDLE_EXPIRY_MS - 1_000;
    await store.handle(fakeRequest("POST", "session-1"), fakeResponse().response, {
      method: "tools/list",
    });
    nowMs += 2_000;
    store.sweep();

    expect(store.size()).toBe(1);
  });
});

describe("SessionStore hardening", () => {
  it("keeps a session with an open SSE stream through the sweep, expiring after close", async () => {
    let nowMs = 0;
    const { store } = storeWith(() => nowMs);

    await store.handle(fakeRequest("POST"), fakeResponse().response, initializeBody);
    const stream = fakeResponse();
    await store.handle(fakeRequest("GET", "session-1"), stream.response, undefined);
    nowMs = SESSION_IDLE_EXPIRY_MS * 3;
    store.sweep();

    expect(store.size()).toBe(1);

    stream.closeStream();
    nowMs += SESSION_IDLE_EXPIRY_MS + 1_000;
    store.sweep();
    await Promise.resolve();

    expect(store.size()).toBe(0);
  });

  it("closes the server/transport pair when initialization never completes", async () => {
    const handled: unknown[] = [];
    const closed: string[] = [];
    let counter = 0;
    const factory = (_onInitialized: (id: string) => void): TransportLike => {
      counter += 1;
      const id = `dead-${counter}`;
      return {
        handleRequest: async (_request, _response, body) => {
          handled.push(body);
          // never calls onInitialized: initialization failed
        },
        close: async () => {
          closed.push(id);
        },
      };
    };
    const store = new SessionStore({
      buildServer: fakeServer,
      logger: noopLogger,
      now: () => 0,
      buildTransport: factory,
    });

    await store.handle(fakeRequest("POST"), fakeResponse().response, initializeBody);

    expect(store.size()).toBe(0);
    expect(closed).toEqual(["dead-1"]);
  });

  it("closes the server/transport pair even when handleRequest throws before initialization", async () => {
    const closed: string[] = [];
    const store = new SessionStore({
      buildServer: fakeServer,
      logger: noopLogger,
      now: () => 0,
      buildTransport: () => ({
        handleRequest: async () => {
          throw new Error("boom during initialize");
        },
        close: async () => {
          closed.push("pair");
        },
      }),
    });

    await expect(
      store.handle(fakeRequest("POST"), fakeResponse().response, initializeBody),
    ).rejects.toThrow("boom during initialize");

    expect(store.size()).toBe(0);
    expect(closed).toEqual(["pair"]);
  });
});

describe("SessionStore failure handling", () => {
  it("only ends a response whose headers were already sent", async () => {
    const { store } = storeWith(() => 0);
    const calls = { wroteHead: false, ended: false };
    const response = {
      headersSent: true,
      writeHead() {
        calls.wroteHead = true;
        return this;
      },
      end() {
        calls.ended = true;
      },
    } as unknown as ServerResponse;

    await store.handle(fakeRequest("POST"), response, { method: "tools/list" });

    expect(calls).toEqual({ wroteHead: false, ended: true });
  });

  it("logs, rather than throws, when closing a session fails", async () => {
    const warnings: string[] = [];
    const logger = {
      info() {},
      warn: (_details: unknown, message: string) => warnings.push(message),
    } as unknown as Logger;
    const store = new SessionStore({
      buildServer: fakeServer,
      logger,
      now: () => 0,
      buildTransport: (onInitialized) => ({
        handleRequest: async () => onInitialized("session-9"),
        close: async () => {
          throw new Error("already closed");
        },
      }),
    });
    await store.handle(fakeRequest("POST"), fakeResponse().response, initializeBody);

    await store.handle(fakeRequest("DELETE", "session-9"), fakeResponse().response, undefined);

    expect(store.size()).toBe(0);
    expect(warnings).toEqual(["Failed to close MCP session session-9"]);
  });

  it("closes a session exactly once when two DELETEs race", async () => {
    const { store, transports } = storeWith(() => 0);
    await store.handle(fakeRequest("POST"), fakeResponse().response, initializeBody);

    await Promise.all([
      store.handle(fakeRequest("DELETE", "session-1"), fakeResponse().response, undefined),
      store.handle(fakeRequest("DELETE", "session-1"), fakeResponse().response, undefined),
    ]);

    expect(store.size()).toBe(0);
    expect(transports.closed).toEqual(["session-1"]);
  });
});
