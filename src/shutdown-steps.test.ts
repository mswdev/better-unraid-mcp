import { describe, expect, it } from "vitest";
import { buildShutdownSteps } from "./shutdown-steps.js";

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
});
