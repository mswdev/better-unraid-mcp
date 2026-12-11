import { createServer, type Server as HttpServer } from "node:http";
import { McpServer } from "@modelcontextprotocol/server";
import type { Logger } from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  GracefulShutdown,
  SHUTDOWN_SIGNALS,
  SHUTDOWN_TIMEOUT_MS,
  type ShutdownSignal,
  type ShutdownStep,
  type StartTimer,
  startNodeTimer,
} from "./graceful-shutdown.js";
import { AuthFailureTracker } from "./transport/AuthFailureTracker.js";
import { startHttp } from "./transport/http.js";

const FIVE_SECONDS_MS = 5_000;
const STREAM_KEEP_ALIVE_MS = 5;
const SLOW_TOOL_NAME = "slow_tool";

function deferred() {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function fakeSignals() {
  const listeners = new Map<ShutdownSignal, Set<() => void>>();
  return {
    on(signal: ShutdownSignal, listener: () => void) {
      const registered = listeners.get(signal) ?? new Set();
      registered.add(listener);
      listeners.set(signal, registered);
    },
    off(signal: ShutdownSignal, listener: () => void) {
      listeners.get(signal)?.delete(listener);
    },
    send(signal: ShutdownSignal) {
      for (const listener of [...(listeners.get(signal) ?? [])]) {
        listener();
      }
    },
    listenerCount(): number {
      return [...listeners.values()].reduce((total, registered) => total + registered.size, 0);
    },
  };
}

interface FakeTimer {
  callback: () => void;
  delayMs: number;
  isCancelled: boolean;
}

function fakeTimers() {
  const timers: FakeTimer[] = [];
  const startTimer: StartTimer = (callback, delayMs) => {
    const timer = { callback, delayMs, isCancelled: false };
    timers.push(timer);
    return () => {
      timer.isCancelled = true;
    };
  };
  return { startTimer, timers };
}

function recordingLogger(events: string[]): Logger {
  return {
    info: (message: string) => events.push(`info: ${message}`),
    warn: (message: string) => events.push(`warn: ${message}`),
    error: (details: { err: Error }, message: string) =>
      events.push(`error: ${message}: ${details.err.message}`),
  } as unknown as Logger;
}

function installShutdown(events: string[], steps: ShutdownStep[]) {
  const signals = fakeSignals();
  const timers = fakeTimers();
  const firstExit = deferred();
  const exitCodes: number[] = [];
  const exit = (code: number) => {
    events.push(`exit ${code}`);
    exitCodes.push(code);
    firstExit.resolve();
  };
  new GracefulShutdown({
    signals,
    exit,
    startTimer: timers.startTimer,
    steps,
    logger: recordingLogger(events),
  }).install();
  return { signals, timers, exitCodes, exited: firstExit.promise };
}

function closingStep(name: string, events: string[]): ShutdownStep {
  return { name, close: () => void events.push(`close ${name}`) };
}

function rejectingStep(name: string, events: string[]): ShutdownStep {
  return {
    name,
    close: async () => {
      events.push(`close ${name}`);
      throw new Error(`${name} refused to close`);
    },
  };
}

function pendingStep(name: string, events: string[]) {
  const closing = deferred();
  const step: ShutdownStep = {
    name,
    close: () => {
      events.push(`close ${name}`);
      return closing.promise;
    },
  };
  return { step, finish: closing.resolve };
}

describe("GracefulShutdown", () => {
  it.each(SHUTDOWN_SIGNALS)(
    "on %s logs once, closes every step in order, then exits 0",
    async (signal) => {
      const events: string[] = [];
      const shutdown = installShutdown(events, [
        closingStep("transport", events),
        closingStep("live subscriptions", events),
      ]);

      shutdown.signals.send(signal);
      await shutdown.exited;

      expect(events).toEqual([
        `info: Received ${signal}; shutting down`,
        "close transport",
        "close live subscriptions",
        "exit 0",
      ]);
    },
  );

  it("listens for SIGTERM and SIGINT only once installed", () => {
    const signals = fakeSignals();
    const shutdown = new GracefulShutdown({
      signals,
      exit: () => {},
      startTimer: fakeTimers().startTimer,
      steps: [],
      logger: recordingLogger([]),
    });
    const countBeforeInstall = signals.listenerCount();

    shutdown.install();

    expect(countBeforeInstall).toBe(0);
    expect(signals.listenerCount()).toBe(SHUTDOWN_SIGNALS.length);
    expect(SHUTDOWN_SIGNALS).toEqual(["SIGTERM", "SIGINT"]);
  });

  it("logs a step that fails to close, still closes the rest, and exits 1", async () => {
    const events: string[] = [];
    const shutdown = installShutdown(events, [
      rejectingStep("transport", events),
      closingStep("live subscriptions", events),
    ]);

    shutdown.signals.send("SIGTERM");
    await shutdown.exited;

    expect(events).toEqual([
      "info: Received SIGTERM; shutting down",
      "close transport",
      "error: Failed to close the transport during shutdown: transport refused to close",
      "close live subscriptions",
      "exit 1",
    ]);
  });

  it("warns and exits 1 when closing has not finished within five seconds", () => {
    const events: string[] = [];
    const { step } = pendingStep("transport", events);
    const shutdown = installShutdown(events, [step]);

    shutdown.signals.send("SIGTERM");
    shutdown.timers.timers[0].callback();

    expect(SHUTDOWN_TIMEOUT_MS).toBe(FIVE_SECONDS_MS);
    expect(shutdown.timers.timers.map((timer) => timer.delayMs)).toEqual([SHUTDOWN_TIMEOUT_MS]);
    expect(events).toEqual([
      "info: Received SIGTERM; shutting down",
      "close transport",
      `warn: Shutdown did not finish within ${SHUTDOWN_TIMEOUT_MS} ms; exiting`,
      "exit 1",
    ]);
  });

  it("exits 1 at once on a second signal while shutting down", () => {
    const events: string[] = [];
    const { step } = pendingStep("transport", events);
    const shutdown = installShutdown(events, [step]);

    shutdown.signals.send("SIGTERM");
    shutdown.signals.send("SIGINT");

    expect(events).toEqual([
      "info: Received SIGTERM; shutting down",
      "close transport",
      "warn: Received SIGINT while shutting down; exiting now",
      "exit 1",
    ]);
  });

  it("exits only once when closing finishes after a forced exit", async () => {
    const events: string[] = [];
    const { step, finish } = pendingStep("transport", events);
    const shutdown = installShutdown(events, [step]);
    shutdown.signals.send("SIGTERM");
    shutdown.signals.send("SIGTERM");

    finish();
    await vi.waitFor(() => expect(shutdown.timers.timers[0].isCancelled).toBe(true));

    expect(shutdown.exitCodes).toEqual([1]);
  });

  it("leaves no signal listener or timer behind after a normal shutdown", async () => {
    const events: string[] = [];
    const shutdown = installShutdown(events, [closingStep("transport", events)]);

    shutdown.signals.send("SIGTERM");
    await shutdown.exited;

    expect(shutdown.signals.listenerCount()).toBe(0);
    expect(shutdown.timers.timers.map((timer) => timer.isCancelled)).toEqual([true]);
  });
});

describe("startNodeTimer", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("calls back once the delay has passed", () => {
    vi.useFakeTimers();
    const callback = vi.fn();
    startNodeTimer(callback, SHUTDOWN_TIMEOUT_MS);

    vi.advanceTimersByTime(SHUTDOWN_TIMEOUT_MS - 1);
    const callsBeforeDelay = callback.mock.calls.length;
    vi.advanceTimersByTime(1);

    expect(callsBeforeDelay).toBe(0);
    expect(callback).toHaveBeenCalledTimes(1);
  });

  it("never calls back once cancelled", () => {
    vi.useFakeTimers();
    const callback = vi.fn();
    const cancel = startNodeTimer(callback, SHUTDOWN_TIMEOUT_MS);

    cancel();
    vi.advanceTimersByTime(SHUTDOWN_TIMEOUT_MS);

    expect(callback).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});

const noopLogger = { info() {}, warn() {}, error() {} } as unknown as Logger;

function slowToolServer() {
  const started = deferred();
  const build = () => {
    const server = new McpServer({ name: "slow-server", version: "1.0.0" });
    server.registerTool(SLOW_TOOL_NAME, { description: "Never finishes." }, async () => {
      started.resolve();
      await new Promise<void>(() => {});
      return { content: [] };
    });
    return server;
  };
  return { build, started: started.promise };
}

async function startSlowHttpServer() {
  const slow = slowToolServer();
  let nodeServer: HttpServer | undefined;
  const handle = await startHttp(
    {
      buildServer: slow.build,
      port: 0,
      host: "127.0.0.1",
      keepAliveMs: STREAM_KEEP_ALIVE_MS,
      authFailures: new AuthFailureTracker({ logger: noopLogger, now: Date.now }),
      logger: noopLogger,
    },
    (listener) => {
      nodeServer = createServer(listener);
      return nodeServer;
    },
  );
  const address = nodeServer?.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return { handle, nodeServer, slow, url: `http://127.0.0.1:${port}/mcp` };
}

function postSlowToolCall(url: string): Promise<Response> {
  return fetch(url, {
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

describe("GracefulShutdown with the real HTTP transport", () => {
  it("finishes while a streamed tool call response is still open on a real socket", async () => {
    const server = await startSlowHttpServer();
    const events: string[] = [];
    const shutdown = installShutdown(events, [
      { name: "MCP transport", close: () => server.handle.close() },
    ]);
    const response = await postSlowToolCall(server.url);
    await server.slow.started;

    shutdown.signals.send("SIGTERM");
    await shutdown.exited;

    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(events).toEqual(["info: Received SIGTERM; shutting down", "exit 0"]);
    expect(server.nodeServer?.listening).toBe(false);
    await expect(response.text()).rejects.toThrow();
  });
});
