import { describe, expect, it } from "vitest";
import { buildShutdownSteps } from "./shutdown-steps.js";
import type { ShutdownStep } from "./shutdown-types.js";
import { ToolCallTracker } from "./ToolCallTracker.js";

const TRANSPORT_STEP_NAME = "MCP transport";
const PENDING_CHECK_TURNS = 3;

function recordingResources(closed: string[]) {
  return {
    toolCalls: {
      drain: async () => {
        closed.push("tool calls");
      },
    },
    transport: {
      close: async () => {
        closed.push("transport");
      },
    },
    history: { dispose: () => void closed.push("history") },
    feed: { dispose: () => void closed.push("feed") },
    shell: { close: () => void closed.push("shell") },
  };
}

function transportOnlyResources(transport: { close(): Promise<void> }) {
  return {
    toolCalls: { drain: async () => {} },
    transport,
    history: null,
    feed: { dispose: () => {} },
    shell: null,
  };
}

function stepNamed(steps: readonly ShutdownStep[], name: string): ShutdownStep {
  const step = steps.find((candidate) => candidate.name === name);
  if (!step) {
    throw new Error(`No shutdown step is named ${name}`);
  }
  return step;
}

function deferred() {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function nextMacrotask(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function waitSeveralTurns(): Promise<void> {
  for (let turn = 0; turn < PENDING_CHECK_TURNS; turn += 1) {
    await nextMacrotask();
  }
}

async function closeInOrder(steps: readonly ShutdownStep[]): Promise<void> {
  for (const step of steps) {
    await step.close();
  }
}

describe("buildShutdownSteps", () => {
  it("drains running tool calls, then closes the transport, metrics history, live subscriptions and SSH connection", async () => {
    const closed: string[] = [];
    const steps = buildShutdownSteps(recordingResources(closed));

    await closeInOrder(steps);

    expect(steps.map((step) => step.name)).toEqual([
      "running tool calls",
      "MCP transport",
      "metrics history",
      "live subscriptions",
      "SSH connection",
    ]);
    expect(closed).toEqual(["tool calls", "transport", "history", "feed", "shell"]);
  });

  it("leaves out metrics history and the SSH connection when they are not configured", () => {
    const resources = { ...recordingResources([]), history: null, shell: null };

    const steps = buildShutdownSteps(resources);

    expect(steps.map((step) => step.name)).toEqual([
      "running tool calls",
      "MCP transport",
      "live subscriptions",
    ]);
  });

  it("passes on the error when the transport fails to close", async () => {
    const failure = new Error("transport refused to close");
    const steps = buildShutdownSteps(
      transportOnlyResources({ close: () => Promise.reject(failure) }),
    );
    const step = stepNamed(steps, TRANSPORT_STEP_NAME);

    const closing = step.close();

    await expect(closing).rejects.toBe(failure);
  });

  it("finishes the transport step only once the transport has finished closing", async () => {
    const transportClosed = deferred();
    const steps = buildShutdownSteps(
      transportOnlyResources({ close: () => transportClosed.promise }),
    );
    const step = stepNamed(steps, TRANSPORT_STEP_NAME);
    let hasFinished = false;

    const closing = Promise.resolve(step.close()).then(() => {
      hasFinished = true;
    });
    await nextMacrotask();
    const hasFinishedBeforeTransport = hasFinished;
    transportClosed.resolve();
    await closing;

    expect(hasFinishedBeforeTransport).toBe(false);
    expect(hasFinished).toBe(true);
  });

  it("closes nothing else until a running tool call has finished", async () => {
    const toolCalls = new ToolCallTracker();
    const call = deferred();
    const running = toolCalls.track(() => call.promise);
    const closed: string[] = [];
    const steps = buildShutdownSteps({ ...recordingResources(closed), toolCalls });

    const closing = closeInOrder(steps);
    await waitSeveralTurns();
    const closedWhileRunning = [...closed];
    call.resolve();
    await running;
    await closing;

    expect(closedWhileRunning).toEqual([]);
    expect(closed).toEqual(["transport", "history", "feed", "shell"]);
  });
});
