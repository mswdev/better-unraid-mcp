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
