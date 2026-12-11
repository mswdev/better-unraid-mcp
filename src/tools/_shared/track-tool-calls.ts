import type { McpServer, RegisteredTool } from "@modelcontextprotocol/server";
import type { ToolCallTracker } from "../../ToolCallTracker.js";
import { toolError } from "./respond.js";

const SHUTTING_DOWN_MESSAGE =
  "Better Unraid MCP is shutting down and is not starting new tool calls; try again once it is running";

type ToolHandler = (...handlerArguments: unknown[]) => unknown;

type RegisterTool = (name: string, config: unknown, handler: ToolHandler) => RegisteredTool;

function trackHandler(handler: ToolHandler, tracker: ToolCallTracker): ToolHandler {
  return (...handlerArguments) => {
    if (!tracker.isAcceptingCalls) {
      return toolError(SHUTTING_DOWN_MESSAGE);
    }
    return tracker.track(async () => handler(...handlerArguments));
  };
}

export function trackToolCalls(server: McpServer, tracker: ToolCallTracker): void {
  const registerTool = server.registerTool.bind(server) as RegisterTool;
  const registerTrackedTool: RegisterTool = (name, config, handler) =>
    registerTool(name, config, trackHandler(handler, tracker));
  server.registerTool = registerTrackedTool as McpServer["registerTool"];
}
