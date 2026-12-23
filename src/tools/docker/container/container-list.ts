import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { GraphQLExecutor } from "../../../graphql/client.js";
import { cacheAgeMs } from "../../../graphql/snapshot-cache.js";
import {
  DockerContainerListDocument,
  type DockerContainerListQuery,
} from "../../../types/unraid/graphql.js";
import { errorMessage } from "../../_shared/errors/error-message.js";
import { DOCKER_UNAVAILABLE, requireService } from "../../_shared/errors/require-service.js";
import {
  formatIdTag,
  formatStructuredResponse,
  type ResponseFormat,
  responseFormatSchema,
  toolError,
} from "../../_shared/respond.js";
import { stripLeadingSlash } from "../_shared.js";

const TOOL_NAME = "docker_container_list";

const inputSchema = z.object({
  response_format: responseFormatSchema,
  name: z
    .string()
    .optional()
    .describe("Case-insensitive substring of the container name; omit to list every container."),
});

const containerSchema = z.object({
  id: z
    .string()
    .describe(
      "Container id; pass it to docker_container_action, docker_container_logs, docker_container_remove, docker_container_update, or docker_autostart_set.",
    ),
  names: z.array(z.string()),
  image: z.string(),
  state: z.string(),
  status: z.string(),
  autoStart: z.boolean(),
  isUpdateAvailable: z.boolean().nullable(),
});

/** Shape of the structuredContent payload. */
const outputSchema = z.object({
  containers: z.array(containerSchema),
  data_age_ms: z.number(),
});

type Containers = NonNullable<DockerContainerListQuery["docker"]>["containers"];

/** Filters containers by a case-insensitive substring of any slash-stripped name. */
function filterByName(containers: Containers, name: string | undefined): Containers {
  if (!name) {
    return containers;
  }
  const needle = name.toLowerCase();
  return containers.filter((container) =>
    container.names.some((raw) => stripLeadingSlash(raw).toLowerCase().includes(needle)),
  );
}

/**
 * One container's line: name, state, image, an update marker, and the id the
 * other docker_container_* tools take, so concise output is enough to act on.
 */
function summarizeContainer(container: Containers[number]): string {
  const name = stripLeadingSlash(container.names[0], "(unnamed)");
  const update = container.isUpdateAvailable ? " — ⬆ update available" : "";
  return `${name} — ${container.state} — ${container.image}${update} ${formatIdTag(container.id)}`;
}

/** One line per container, or a note that there are none. */
function summarize(containers: Containers): string {
  if (containers.length === 0) {
    return "No Docker containers found.";
  }
  return containers.map(summarizeContainer).join("\n");
}

/**
 * Creates the `docker_container_list` handler bound to a GraphQL executor.
 *
 * @param client - The GraphQL executor used to fetch containers.
 * @returns An MCP handler listing Docker containers and their state.
 */
export function createDockerContainerListHandler(client: GraphQLExecutor) {
  return async ({
    response_format,
    name,
  }: {
    response_format: ResponseFormat;
    name?: string;
  }): Promise<CallToolResult> => {
    try {
      const data = await client.execute(DockerContainerListDocument);
      const containers = filterByName(
        requireService(data.docker, DOCKER_UNAVAILABLE).containers,
        name,
      );
      const detailed = { containers, data_age_ms: cacheAgeMs(data) ?? 0 };
      return formatStructuredResponse({
        format: response_format,
        concise: summarize(containers),
        payload: detailed,
      });
    } catch (error) {
      const message = errorMessage(error);
      return toolError(`Failed to fetch Docker containers: ${message}`);
    }
  };
}

/**
 * Registers the read-only `docker_container_list` tool on the server.
 *
 * @param server - The MCP server to register the tool on.
 * @param client - The GraphQL executor the tool uses.
 */
export function registerDockerContainerList(server: McpServer, client: GraphQLExecutor): void {
  server.registerTool(
    TOOL_NAME,
    {
      title: "List Docker Containers",
      description:
        "Read-only. Lists Docker containers with state, image, whether an update is available, and the container `id` that the other docker_container_* tools and docker_autostart_set take (each concise line ends with `[id: …]`). Use `name` to filter by a container-name substring. For live CPU/memory use docker_stats; for a container's output use docker_container_logs.",
      inputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    createDockerContainerListHandler(client),
  );
}
