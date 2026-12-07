import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { GraphQLExecutor } from "../../../graphql/client.js";
import {
  DockerPauseDocument,
  DockerRestartDocument,
  DockerStartDocument,
  DockerStopDocument,
  DockerUnpauseDocument,
} from "../../../types/unraid/graphql.js";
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
  toolText,
} from "../../_shared/respond.js";
import { stripLeadingSlash } from "../_shared.js";

const TOOL_NAME = "docker_container_action";

type ContainerAction = "start" | "stop" | "pause" | "unpause" | "restart";

/** A lifecycle action's resulting container (all five ops return this shape). */
interface ActionResult {
  id: string;
  names: string[];
  state: string;
  status: string;
}

const PAST_TENSE: Record<ContainerAction, string> = {
  start: "Started",
  stop: "Stopped",
  pause: "Paused",
  unpause: "Unpaused",
  restart: "Restarted",
};

const inputSchema = z.object({
  response_format: responseFormatSchema,
  id: z.string().describe("Container id from docker_container_list (preferred over a name)."),
  action: z
    .enum(["start", "stop", "pause", "unpause", "restart"])
    .describe("Run-state change to apply; `unpause` resumes a paused container."),
  confirm: confirmSchema,
});

/** The API quirk fragment: the action ran but the read-back failed. */
const READBACK_QUIRK = "not found after";

/** Dispatches one lifecycle action to its typed mutation Document. */
async function runAction(
  client: GraphQLExecutor,
  action: ContainerAction,
  id: string,
): Promise<ActionResult> {
  switch (action) {
    case "start":
      return (await client.execute(DockerStartDocument, { id })).docker.start;
    case "stop":
      return (await client.execute(DockerStopDocument, { id })).docker.stop;
    case "pause":
      return (await client.execute(DockerPauseDocument, { id })).docker.pause;
    case "unpause":
      return (await client.execute(DockerUnpauseDocument, { id })).docker.unpause;
    case "restart":
      return (await client.execute(DockerRestartDocument, { id })).docker.restart;
  }
}

interface DockerContainerActionInput {
  response_format: ResponseFormat;
  id: string;
  action: ContainerAction;
  confirm?: boolean;
}

/**
 * Creates the `docker_container_action` handler bound to a GraphQL executor.
 *
 * @param client - The GraphQL executor used to run the lifecycle mutation.
 * @param channel - Optional elicitation channel for interactive confirmation.
 * @returns An MCP handler that starts, stops, restarts, pauses, or unpauses a container.
 */
export function createDockerContainerActionHandler(
  client: GraphQLExecutor,
  channel?: ElicitationChannel | null,
) {
  return async (
    args: DockerContainerActionInput,
    extra?: unknown,
  ): Promise<ConfirmationGateResult> => {
    const { response_format, id, action, confirm } = args;
    const refusal = await requireConfirmationInteractive({
      confirm,
      actionDescription: `${action} container ${id}`,
      channel,
      context: { toolName: TOOL_NAME, args: { ...args }, extra },
    });
    if (refusal) {
      return refusal;
    }
    try {
      const container = await runAction(client, action, id);
      const name = stripLeadingSlash(container.names[0], id);
      return formatResponse(response_format, `${PAST_TENSE[action]} container ${name}.`, container);
    } catch (error) {
      const message = errorMessage(error);
      // Live-verified API quirk: the mutation performs the action, then fails
      // its own read-back (especially when addressed by name) and throws
      // "... not found after <action>". Reporting that as a failure invites a
      // pointless retry, so surface it as issued-but-unverified instead.
      if (message.includes(READBACK_QUIRK)) {
        return toolText(
          `Requested ${action} for container ${id}. The API could not read the container back after the action (a known quirk, most common when addressing by name instead of id); the ${action} very likely succeeded. Verify with docker_container_list.`,
        );
      }
      return toolError(`Failed to ${action} container ${id}: ${message}`);
    }
  };
}

/**
 * Registers the destructive `docker_container_action` tool on the server.
 *
 * @param server - The MCP server to register the tool on.
 * @param client - The GraphQL executor the tool uses.
 */
export function registerDockerContainerAction(server: McpServer, client: GraphQLExecutor): void {
  server.registerTool(
    TOOL_NAME,
    {
      title: "Start / Stop / Restart / Pause / Unpause a Docker Container",
      description:
        "Changes a container's run state (start | stop | pause | unpause | restart). restart uses the API's native restart mutation (API 4.37+). Requires `confirm: true`. Pass the container `id` from docker_container_list; names often work but the API's post-action read-back is unreliable with names. stop/pause/restart disrupt a running container; start/unpause are restorative but still gated for consistency. To delete a container use docker_container_remove; to change what starts at boot use docker_autostart_set.",
      inputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    createDockerContainerActionHandler(client, createElicitationChannel(server)),
  );
}
