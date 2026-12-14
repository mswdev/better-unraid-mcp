import { McpServer } from "@modelcontextprotocol/server";

export const SLOW_TOOL_NAME = "slow_tool";
export const SLOW_TOOL_OUTPUT = "slow tool finished";

export function createDeferred() {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

export function createSlowToolServer() {
  const started = createDeferred();
  const release = createDeferred();
  const build = () => {
    const server = new McpServer({ name: "slow-server", version: "1.0.0" });
    server.registerTool(SLOW_TOOL_NAME, { description: "Waits for the test." }, async () => {
      started.resolve();
      await release.promise;
      return { content: [{ type: "text" as const, text: SLOW_TOOL_OUTPUT }] };
    });
    return server;
  };
  return { build, started, release };
}

export const HELD_TOOL_NAME = "held_tool";

export function createHeldTool(resultText: string) {
  const started = createDeferred();
  const release = createDeferred();
  const register = (server: McpServer) => {
    server.registerTool(HELD_TOOL_NAME, { description: "Waits for the test." }, async () => {
      started.resolve();
      await release.promise;
      return { content: [{ type: "text" as const, text: resultText }] };
    });
  };
  return { started, release, register };
}

const PENDING_CHECK_TURNS = 3;

export async function waitSeveralTurns(): Promise<void> {
  for (let turn = 0; turn < PENDING_CHECK_TURNS; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

export function watchSettled(promise: Promise<unknown>) {
  let isSettled = false;
  const settled = promise.then(() => {
    isSettled = true;
  });
  return { settled, isSettled: () => isSettled };
}
