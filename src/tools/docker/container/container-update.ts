import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { GraphQLExecutor } from "../../../graphql/client.js";
import {
  DockerUpdateAllDocument,
  DockerUpdateContainersDocument,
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
import { progressContextFrom, sendProgress } from "../../_shared/progress.js";
import {
  formatResponse,
  type ResponseFormat,
  responseFormatSchema,
  toolError,
} from "../../_shared/respond.js";
import { stripLeadingSlash } from "../_shared.js";

const TOOL_NAME = "docker_container_update";

/** A container as returned by either update mutation (shared fields). */
interface UpdatedContainer {
  names: string[];
}

/** The resolved, mutually-exclusive update target, or a validation error. */
type Target = { error: string } | { mode: "all" } | { mode: "ids"; ids: string[] };

const inputSchema = z.object({
  response_format: responseFormatSchema,
  ids: z
    .array(z.string())
    .nonempty()
    .optional()
    .describe("Container ids from docker_container_list to update; cannot be combined with `all`."),
  all: z
    .boolean()
    .optional()
    .describe(
      "`true` updates every container with a known available update; cannot be combined with `ids`.",
    ),
  confirm: confirmSchema,
});

/**
 * Resolves the mutually-exclusive target from the `ids`/`all` arguments. The
 * narrowed `ids` is carried on the result so the caller never re-checks it.
 *
 * @param ids - Explicit container ids, when provided.
 * @param all - Whether to update every container with an available update.
 * @returns A validation error, or the chosen update mode (with `ids` when applicable).
 */
function resolveTarget(ids: string[] | undefined, all: boolean | undefined): Target {
  if (ids !== undefined && ids.length > 0) {
    if (all === true) {
      return { error: "Provide either `ids` or `all`, not both." };
    }
    return { mode: "ids", ids };
  }
  if (all !== true) {
    return { error: "Provide `ids` (one or more) or `all: true`." };
  }
  return { mode: "all" };
}

/**
 * Dispatches the resolved target to its typed mutation Document.
 *
 * @param client - The GraphQL executor used to run the update mutation.
 * @param target - The resolved update mode (`ids` carries its container ids).
 * @returns The containers reported by the chosen mutation.
 */
async function runUpdate(
  client: GraphQLExecutor,
  target: { mode: "all" } | { mode: "ids"; ids: string[] },
): Promise<UpdatedContainer[]> {
  if (target.mode === "all") {
    return (await client.execute(DockerUpdateAllDocument)).docker.updateAllContainers;
  }
  return (await client.execute(DockerUpdateContainersDocument, { ids: target.ids })).docker
    .updateContainers;
}

/** Summarizes the update result; empty is a success, not a failure. */
function summarize(containers: UpdatedContainer[]): string {
  if (containers.length === 0) {
    return "No containers had an available update.";
  }
  const names = containers.map((container) => stripLeadingSlash(container.names[0], "(unnamed)"));
  // "requested", not "Updated": updating an orphaned (no-template) container is
  // a silent no-op — the API returns it unchanged, so we must not over-claim.
  return `Update requested for ${containers.length} container(s): ${names.join(", ")}.`;
}

function describeUpdateAction(ids?: string[], all?: boolean): string {
  if (ids && ids.length > 0) {
    return `update Docker container(s) ${ids.join(", ")}`;
  }
  return all ? "update all updatable Docker containers" : "update Docker container(s)";
}

interface DockerUpdateInput {
  response_format: ResponseFormat;
  ids?: string[];
  all?: boolean;
  confirm?: boolean;
}

async function executeContainerUpdate(
  client: GraphQLExecutor,
  target: { mode: "all" } | { mode: "ids"; ids: string[] },
  extra: unknown,
): Promise<UpdatedContainer[]> {
  const progress = progressContextFrom(extra);
  const label = "ids" in target ? `${target.ids.length} container(s)` : "all updatable containers";
  await sendProgress(progress, { progress: 0, total: 1, message: `Updating ${label}...` });
  const containers = await runUpdate(client, target);
  await sendProgress(progress, { progress: 1, total: 1, message: "Update finished." });
  return containers;
}

/**
 * Creates the `docker_container_update` handler bound to a GraphQL executor.
 *
 * @param client - The GraphQL executor used to run the update mutation.
 * @param channel - Optional elicitation channel for interactive confirmation.
 * @returns An MCP handler that pulls latest images and recreates containers.
 */
export function createDockerContainerUpdateHandler(
  client: GraphQLExecutor,
  channel?: ElicitationChannel | null,
) {
  return async (input: DockerUpdateInput, extra?: unknown): Promise<ConfirmationGateResult> => {
    const refusal = await requireConfirmationInteractive({
      confirm: input.confirm,
      actionDescription: describeUpdateAction(input.ids, input.all),
      channel,
      context: { toolName: TOOL_NAME, args: { ...input }, extra },
    });
    if (refusal) {
      return refusal;
    }
    const target = resolveTarget(input.ids, input.all);
    if ("error" in target) {
      return toolError(target.error);
    }
    try {
      const containers = await executeContainerUpdate(client, target, extra);
      return formatResponse(input.response_format, summarize(containers), containers);
    } catch (error) {
      const message = errorMessage(error);
      return toolError(`Failed to update Docker container(s): ${message}`);
    }
  };
}

/**
 * Registers the destructive `docker_container_update` tool on the server.
 *
 * @param server - The MCP server to register the tool on.
 * @param client - The GraphQL executor the tool uses.
 */
export function registerDockerContainerUpdate(server: McpServer, client: GraphQLExecutor): void {
  server.registerTool(
    TOOL_NAME,
    {
      title: "Update Docker Container(s)",
      description:
        "Pulls the latest image(s) and recreates container(s). `ids` updates those containers (force-pull regardless of update-available); `all` updates every container with a known-available update (returns none if the cache is cold — not an error). Updating an orphaned container with no template is a silent no-op. Requires `confirm: true`. Needs Unraid OS 7.3+. docker_container_list shows which containers have an update available.",
      inputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    createDockerContainerUpdateHandler(client, createElicitationChannel(server)),
  );
}
