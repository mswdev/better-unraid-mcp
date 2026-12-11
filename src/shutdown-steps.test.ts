import { describe, expect, it } from "vitest";
import { buildShutdownSteps } from "./shutdown-steps.js";
import type { ShutdownStep } from "./shutdown-types.js";

const TRANSPORT_STEP_NAME = "MCP transport";

function recordingResources(closed: string[]) {
  return {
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
  return { transport, history: null, feed: { dispose: () => {} }, shell: null };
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

describe("buildShutdownSteps", () => {
  it("closes the transport, metrics history, live subscriptions and SSH connection in that order", async () => {
    const closed: string[] = [];
    const steps = buildShutdownSteps(recordingResources(closed));

    for (const step of steps) {
      await step.close();
    }

    expect(steps.map((step) => step.name)).toEqual([
      "MCP transport",
      "metrics history",
      "live subscriptions",
      "SSH connection",
    ]);
    expect(closed).toEqual(["transport", "history", "feed", "shell"]);
  });

  it("leaves out metrics history and the SSH connection when they are not configured", () => {
    const resources = { ...recordingResources([]), history: null, shell: null };

    const steps = buildShutdownSteps(resources);

    expect(steps.map((step) => step.name)).toEqual(["MCP transport", "live subscriptions"]);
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
});
