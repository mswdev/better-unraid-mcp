import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { GraphQLExecutor } from "../../graphql/client.js";
import {
  type DockerAutostartEntryInput,
  DockerAutostartStateDocument,
  type DockerAutostartStateQuery,
  DockerSetAutostartDocument,
} from "../../types/unraid/graphql.js";
import {
  type ConfirmationGateResult,
  confirmSchema,
  requireConfirmationInteractive,
} from "../_shared/confirmation/confirm.js";
import {
  createElicitationChannel,
  type ElicitationChannel,
} from "../_shared/confirmation/elicitation.js";
import { errorMessage } from "../_shared/errors/error-message.js";
import { DOCKER_UNAVAILABLE, requireService } from "../_shared/errors/require-service.js";
import {
  formatResponse,
  type ResponseFormat,
  responseFormatSchema,
  toolError,
} from "../_shared/respond.js";
import { stripLeadingSlash } from "./_shared.js";

const TOOL_NAME = "docker_autostart_set";

type Containers = NonNullable<DockerAutostartStateQuery["docker"]>["containers"];
type Container = Containers[number];

const changeSchema = z.object({
  id: z.string().describe("Container id from docker_container_list; names are rejected."),
  auto_start: z.boolean().describe("Whether the container starts at boot."),
  wait: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe("Seconds to wait after starting this container; omit to keep its current wait."),
});

type Change = z.infer<typeof changeSchema>;

/** A merged autostart entry plus its current order, used only for sorting. */
interface MergedEntry {
  id: string;
  autoStart: boolean;
  wait: number | undefined;
  order: number | null;
}

const inputSchema = z.object({
  response_format: responseFormatSchema,
  changes: z
    .array(changeSchema)
    .nonempty()
    .describe("Containers whose autostart setting to change; unlisted containers keep theirs."),
  persist: z
    .boolean()
    .default(false)
    .describe(
      "`true` also writes the WebGUI's saved prefs, which irreversibly reorders the Docker-page container list; leave it false unless that is wanted.",
    ),
  confirm: confirmSchema,
});

/** Rejects duplicate ids and ids absent from the live container set. */
function validateChanges(changes: Change[], containers: Containers): string | null {
  const ids = changes.map((change) => change.id);
  const duplicates = [...new Set(ids.filter((id, index) => ids.indexOf(id) !== index))];
  if (duplicates.length > 0) {
    return `Duplicate container id(s) in changes: ${duplicates.join(", ")}. No changes were made.`;
  }
  const known = new Set(containers.map((container) => container.id));
  const unknown = ids.filter((id) => !known.has(id));
  if (unknown.length > 0) {
    return `Unknown container id(s): ${unknown.join(", ")}. No changes were made.`;
  }
  return null;
}

/** Merges a container's current autostart with its requested change, if any. */
function mergeEntry(container: Container, change: Change | undefined): MergedEntry {
  return {
    id: container.id,
    autoStart: change ? change.auto_start : container.autoStart,
    wait: change?.wait ?? container.autoStartWait ?? undefined,
    order: container.autoStartOrder ?? null,
  };
}

/**
 * Orders entries by autostart position ascending, with unordered (null) ones
 * last and stable among themselves (two nulls compare equal). Exported so the
 * tiebreak contract can be asserted directly.
 *
 * @param a - The left entry (only its `order` is read).
 * @param b - The right entry (only its `order` is read).
 * @returns Negative if `a` sorts first, positive if `b` sorts first, 0 if equal.
 */
export function compareByOrder(a: { order: number | null }, b: { order: number | null }): number {
  if (a.order === null) {
    return b.order === null ? 0 : 1;
  }
  if (b.order === null) {
    return -1;
  }
  return a.order - b.order;
}

/** Builds the full, order-preserving autostart snapshot to resubmit. */
function buildEntries(containers: Containers, changes: Change[]): DockerAutostartEntryInput[] {
  const changeById = new Map(changes.map((change) => [change.id, change]));
  return containers
    .map((container) => mergeEntry(container, changeById.get(container.id)))
    .sort(compareByOrder)
    .map((entry) => ({ id: entry.id, autoStart: entry.autoStart, wait: entry.wait }));
}

/** Describes one requested change for the concise summary. */
function describeChange(change: Change, name: string): string {
  const state = change.auto_start ? "ON" : "OFF";
  const wait = change.auto_start && change.wait ? ` (wait ${change.wait}s)` : "";
  return `${name} ${state}${wait}`;
}

/** Returns a lookup from container id to its slash-stripped display name (the id when unnamed). */
function buildNameLookup(containers: Containers): (id: string) => string {
  const containerById = new Map(containers.map((container) => [container.id, container]));
  return (id) => stripLeadingSlash(containerById.get(id)?.names[0], id);
}

/** Resolves each requested change to a detailed record for the detailed payload. */
function detailChanges(
  changes: Change[],
  containers: Containers,
): { id: string; name: string; autoStart: boolean; wait: number | null }[] {
  const nameOf = buildNameLookup(containers);
  return changes.map((change) => ({
    id: change.id,
    name: nameOf(change.id),
    autoStart: change.auto_start,
    wait: change.wait ?? null,
  }));
}

/** Inputs for the concise summary (a parameter object to stay within the 3-param limit). */
interface SummaryOptions {
  ok: boolean;
  changes: Change[];
  containers: Containers;
  persist: boolean;
}

/** Builds the concise summary, reporting a false (no-op) write rather than asserting success. */
function summarize({ ok, changes, containers, persist }: SummaryOptions): string {
  if (!ok) {
    return "Autostart not updated (the API returned false); no boot-time change took effect.";
  }
  const nameOf = buildNameLookup(containers);
  const parts = changes.map((change) => describeChange(change, nameOf(change.id)));
  const target = persist ? "autostart file + WebGUI prefs" : "autostart file only";
  return `Autostart updated: ${parts.join(", ")} — ${target}; effective next array/Docker start.`;
}

interface AutostartSetArgs {
  response_format: ResponseFormat;
  changes: Change[];
  persist: boolean;
  confirm?: boolean;
}

function describeAutostartAction(changes: Change[], persist: boolean): string {
  const targets = changes.map((c) => `${c.id}=${c.auto_start ? "on" : "off"}`).join(", ");
  return `change Docker autostart (${targets}${persist ? ", persist" : ""})`;
}

async function applyAutostartChanges(client: GraphQLExecutor, args: AutostartSetArgs) {
  const { response_format, changes, persist } = args;
  const state = await client.execute(DockerAutostartStateDocument);
  const docker = requireService(state.docker, DOCKER_UNAVAILABLE);
  const validationError = validateChanges(changes, docker.containers);
  if (validationError) {
    return toolError(validationError);
  }
  const entries = buildEntries(docker.containers, changes);
  const result = await client.execute(DockerSetAutostartDocument, { entries, persist });
  const ok = result.docker.updateAutostartConfiguration;
  const detailed = { ok, persisted: persist, changes: detailChanges(changes, docker.containers) };
  const concise = summarize({ ok, changes, containers: docker.containers, persist });
  return formatResponse(response_format, concise, detailed);
}

/**
 * Creates the `docker_autostart_set` handler bound to a GraphQL executor.
 *
 * @param client - The GraphQL executor used to read containers and write autostart.
 * @param channel - Optional elicitation channel for interactive confirmation.
 * @returns An MCP handler that merge-safely sets container autostart on boot.
 */
export function createDockerAutostartSetHandler(
  client: GraphQLExecutor,
  channel?: ElicitationChannel | null,
) {
  return async (args: AutostartSetArgs, extra?: unknown): Promise<ConfirmationGateResult> => {
    const refusal = await requireConfirmationInteractive({
      confirm: args.confirm,
      actionDescription: describeAutostartAction(args.changes, args.persist),
      channel,
      context: { toolName: TOOL_NAME, args: { ...args }, extra },
    });
    if (refusal) {
      return refusal;
    }
    try {
      return await applyAutostartChanges(client, args);
    } catch (error) {
      return toolError(`Failed to update Docker autostart: ${errorMessage(error)}`);
    }
  };
}

/**
 * Registers the destructive `docker_autostart_set` tool on the server.
 *
 * @param server - The MCP server to register the tool on.
 * @param client - The GraphQL executor the tool uses.
 */
export function registerDockerAutostartSet(server: McpServer, client: GraphQLExecutor): void {
  server.registerTool(
    TOOL_NAME,
    {
      title: "Set Docker Container Autostart",
      description:
        "Sets which containers auto-start on boot. Merge-safe: reads the current autostart config, applies your changes, and resubmits the complete set (sorted to preserve boot order) so unlisted containers are untouched. Boot-time only — does not start/stop running containers now (use docker_container_action for that); takes effect on the next array/Docker start. Requires `confirm: true`. Needs Unraid OS 7.3+ (ENABLE_NEXT_DOCKER_RELEASE).",
      inputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    createDockerAutostartSetHandler(client, createElicitationChannel(server)),
  );
}
