import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { GraphQLExecutor } from "../../../graphql/client.js";
import { DockerRemoveContainerDocument } from "../../../types/unraid/graphql.js";
import {
  type ConfirmationGateResult,
  confirmSchema,
  requireConfirmationInteractive,
} from "../../_shared/confirmation/confirm.js";
import {
  createElicitationChannel,
  type ElicitationChannel,
} from "../../_shared/confirmation/elicitation.js";
import { errorMessage } from "../../_shared/errors/error-message.js";
import {
  formatResponse,
  type ResponseFormat,
  responseFormatSchema,
  toolError,
} from "../../_shared/respond.js";

const TOOL_NAME = "docker_container_remove";

const inputSchema = z.object({
  response_format: responseFormatSchema,
  id: z.string().describe("Container id from docker_container_list."),
  with_image: z
    .boolean()
    .optional()
    .describe("`true` also attempts to delete the container's image (best-effort)."),
  confirm: confirmSchema,
});

/** Builds the concise summary for a remove result. */
function summarize(id: string, removed: boolean, withImage: boolean | undefined): string {
  if (!removed) {
    return `Container ${id} was not removed (API returned false).`;
  }
  const note = withImage ? " Image removal attempted (best-effort)." : "";
  return `Removed container ${id}.${note}`;
}

interface DockerContainerRemoveInput {
  response_format: ResponseFormat;
  id: string;
  with_image?: boolean;
  confirm?: boolean;
}

/**
 * Creates the `docker_container_remove` handler bound to a GraphQL executor.
 *
 * @param client - The GraphQL executor used to run the remove mutation.
 * @param channel - Optional elicitation channel for interactive confirmation.
 * @returns An MCP handler that permanently removes a container.
 */
export function createDockerContainerRemoveHandler(
  client: GraphQLExecutor,
  channel?: ElicitationChannel | null,
) {
  return async (
    args: DockerContainerRemoveInput,
    extra?: unknown,
  ): Promise<ConfirmationGateResult> => {
    const { response_format, id, with_image, confirm } = args;
    const refusal = await requireConfirmationInteractive({
      confirm,
      actionDescription: `remove container ${id}`,
      channel,
      context: { toolName: TOOL_NAME, args: { ...args }, extra },
    });
    if (refusal) {
      return refusal;
    }
    try {
      const data = await client.execute(DockerRemoveContainerDocument, {
        id,
        withImage: with_image,
      });
      const removed = data.docker.removeContainer;
      return formatResponse(response_format, summarize(id, removed, with_image), { removed });
    } catch (error) {
      const message = errorMessage(error);
      return toolError(`Failed to remove container ${id}: ${message}`);
    }
  };
}

/**
 * Registers the destructive `docker_container_remove` tool on the server.
 *
 * @param server - The MCP server to register the tool on.
 * @param client - The GraphQL executor the tool uses.
 */
export function registerDockerContainerRemove(server: McpServer, client: GraphQLExecutor): void {
  server.registerTool(
    TOOL_NAME,
    {
      title: "Remove Docker Container",
      description:
        "Permanently deletes a container; force-kills it if running (no graceful stop); irreversible. `with_image` also attempts to delete the image (best-effort — may report success without deleting a shared/in-use image). Requires `confirm: true`. Needs Unraid OS 7.3+. To stop a container and keep it, use docker_container_action instead.",
      inputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    createDockerContainerRemoveHandler(client, createElicitationChannel(server)),
  );
}
