import { McpServer } from "@modelcontextprotocol/server";
import { registerAllPrompts } from "./prompts/registry.js";
import { type LiveResourceHub, registerLiveResources } from "./resources/live-resources.js";
import { registerAllResources } from "./resources/registry.js";
import type { ToolCallTracker } from "./ToolCallTracker.js";
import {
  attachRequestStateStore,
  ELICITATION_TIMEOUT_MS,
} from "./tools/_shared/confirmation/elicitation.js";
import { RequestStateStore } from "./tools/_shared/confirmation/request-state.js";
import { trackToolCalls } from "./tools/_shared/track-tool-calls.js";
import { type RegistryOptions, registerAllTools } from "./tools/registry.js";
import { SERVER_VERSION } from "./version.js";

/** Configuration for building a configured MCP server instance. */
export interface BuildServerOptions extends RegistryOptions {
  /** Shared HMAC + replay-protected confirmation state store. */
  requestStateStore?: RequestStateStore;
  /** Shared ref-counted upstream subscription hub for live resources. */
  liveHub?: LiveResourceHub;
  /** Protocol era negotiated for this instance (`modern` vs `legacy`). */
  era?: "legacy" | "modern";
  /** True on STDIO modern connections where `sendResourceUpdated` bridges to `StdioListenRouter`. */
  forwardModernNotifications?: boolean;
  toolCalls?: ToolCallTracker;
}

/**
 * Builds a fully-configured MCP server bound to its executors: every
 * (permitted) tool, the unraid:// resources, and the guided prompts.
 * Called once per connection (STDIO) and once per request (HTTP modern/stateless).
 *
 * @param options - Executors, read-only flag, and optional shared state/live hubs.
 * @returns A configured McpServer.
 */
export function buildServer(options: BuildServerOptions): McpServer {
  const requestStateStore = options.requestStateStore ?? new RequestStateStore();
  const server = new McpServer(
    { name: "better-unraid-mcp", version: SERVER_VERSION },
    {
      requestState: { verify: requestStateStore.verify },
      inputRequired: { roundTimeoutMs: ELICITATION_TIMEOUT_MS },
    },
  );
  attachRequestStateStore(server, requestStateStore);
  if (options.toolCalls) {
    trackToolCalls(server, options.toolCalls);
  }
  registerAllTools(server, options);
  registerAllResources(server, options);
  registerAllPrompts(server);
  if (options.feed && options.liveStore) {
    registerLiveResources(server, {
      feed: options.feed,
      store: options.liveStore,
      hub: options.liveHub,
      era: options.era,
      forwardModernNotifications: options.forwardModernNotifications,
    });
  }
  return server;
}
