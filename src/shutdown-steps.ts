import type { ShutdownStep } from "./graceful-shutdown.js";

export interface ShutdownResources {
  transport: { close(): Promise<void> };
  history: { dispose(): void } | null;
  feed: { dispose(): void };
  shell: { close(): void } | null;
}

export function buildShutdownSteps(resources: ShutdownResources): ShutdownStep[] {
  const { transport, history, feed, shell } = resources;
  const steps: ShutdownStep[] = [{ name: "MCP transport", close: () => transport.close() }];
  if (history) {
    steps.push({ name: "metrics history", close: () => history.dispose() });
  }
  steps.push({ name: "live subscriptions", close: () => feed.dispose() });
  if (shell) {
    steps.push({ name: "SSH connection", close: () => shell.close() });
  }
  return steps;
}
