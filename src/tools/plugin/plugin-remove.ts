import type { McpServer } from "@modelcontextprotocol/server";
import type { GraphQLExecutor } from "../../graphql/client.js";
import { PluginRemoveDocument } from "../../types/unraid/graphql.js";
import {
  type ConfirmationGateResult,
  requireConfirmationInteractive,
} from "../_shared/confirmation/confirm.js";
import {
  createElicitationChannel,
  type ElicitationChannel,
} from "../_shared/confirmation/elicitation.js";
import { errorMessage } from "../_shared/errors/error-message.js";
import { formatResponse, toolError } from "../_shared/respond.js";
import {
  buildInvalidNameError,
  buildRestartReport,
  firstInvalidName,
  type PluginNamesInput,
  pluginNamesSchema,
} from "./_shared.js";

const TOOL_NAME = "plugin_remove";
/** Bundled plugins are a config-only path; this tool only does real uninstalls. */
const BUNDLED = false;
/** Apply immediately: the resolver restarts the API to unload the plugin(s). */
const RESTART = true;

/**
 * Creates the `plugin_remove` handler bound to a GraphQL executor. Validates each
 * name against the registry-name allowlist, then gates on `confirm`, then uninstalls.
 *
 * @param client - The GraphQL executor used to run the mutation.
 * @returns An MCP handler that uninstalls api (npm) plugins behind the confirm gate.
 * @example
 * const handler = createPluginRemoveHandler(client);
 * await handler({ response_format: "concise", names: ["unraid-api-plugin-x"], confirm: true });
 */
export function createPluginRemoveHandler(
  client: GraphQLExecutor,
  channel?: ElicitationChannel | null,
) {
  return async (input: PluginNamesInput, extra?: unknown): Promise<ConfirmationGateResult> => {
    const invalid = firstInvalidName(input.names);
    if (invalid !== null) {
      return toolError(buildInvalidNameError("remove", invalid));
    }
    const refusal = await requireConfirmationInteractive({
      confirm: input.confirm,
      actionDescription: `remove plugin(s) ${input.names.join(", ")}`,
      channel,
      context: { toolName: TOOL_NAME, args: { ...input }, extra },
    });
    if (refusal) {
      return refusal;
    }
    try {
      const data = await client.execute(PluginRemoveDocument, {
        input: { names: input.names, bundled: BUNDLED, restart: RESTART },
      });
      const summary = buildRestartReport("remove", input.names, data.removePlugin);
      return formatResponse(input.response_format, summary, data);
    } catch (error) {
      const message = errorMessage(error);
      return toolError(`Failed to remove plugin(s) ${input.names.join(", ")}: ${message}`);
    }
  };
}

/**
 * Registers the confirm-gated `plugin_remove` tool on the server.
 *
 * @param server - The MCP server to register the tool on.
 * @param client - The GraphQL executor the tool uses.
 * @returns Nothing; registers the tool as a side effect.
 */
export function registerPluginRemove(server: McpServer, client: GraphQLExecutor): void {
  server.registerTool(
    TOOL_NAME,
    {
      title: "Remove API Plugins",
      description:
        "⚠ Uninstalls one or more Unraid API plugins by npm package name (`names`, as shown by plugin_list) and RESTARTS the Unraid API to unload them — your connection will drop briefly. Only plugins currently in the API config are affected (unknown names are a no-op); it does not uninstall OS `.plg` plugins (the `installedUnraidPlugins` entries in plugin_list). `names` must be bare or scoped package names. Requires `confirm: true` and a key with CONFIG write permission (DELETE_ANY). Reports submission; verify with plugin_list after the API reconnects.",
      inputSchema: pluginNamesSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    createPluginRemoveHandler(client, createElicitationChannel(server)),
  );
}
