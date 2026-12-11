import type { ShutdownStep } from "./shutdown-types.js";

export interface ShutdownResources {
  toolCalls: { drain(): Promise<void> };
  transport: { close(): Promise<void> };
  history: { dispose(): void } | null;
  feed: { dispose(): void };
  shell: { close(): void } | null;
}

export function buildShutdownSteps(resources: ShutdownResources): ShutdownStep[] {
  const { toolCalls, transport, history, feed, shell } = resources;
  const steps: ShutdownStep[] = [
    { name: "running tool calls", close: () => toolCalls.drain() },
    { name: "MCP transport", close: () => transport.close() },
  ];
  if (history) {
    steps.push({ name: "metrics history", close: () => history.dispose() });
  }
  steps.push({ name: "live subscriptions", close: () => feed.dispose() });
  if (shell) {
    steps.push({ name: "SSH connection", close: () => shell.close() });
  }
  return steps;
}
