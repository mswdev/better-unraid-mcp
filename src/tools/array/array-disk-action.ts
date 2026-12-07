import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { GraphQLExecutor } from "../../graphql/client.js";
import {
  ArrayDiskAddDocument,
  ArrayDiskClearStatsDocument,
  ArrayDiskMountDocument,
  ArrayDiskUnmountDocument,
  ArrayStateProbeDocument,
} from "../../types/unraid/graphql.js";
import {
  type ConfirmationGateResult,
  confirmSchema,
  requireRiskAcknowledgementInteractive,
} from "../_shared/confirmation/confirm.js";
import {
  createElicitationChannel,
  type ElicitationChannel,
} from "../_shared/confirmation/elicitation.js";
import { errorMessage } from "../_shared/errors/error-message.js";
import {
  formatResponse,
  type ResponseFormat,
  responseFormatSchema,
  toolError,
} from "../_shared/respond.js";

const TOOL_NAME = "array_disk_action";

type DiskAction = "add" | "mount" | "unmount" | "clear_statistics";

/** Actions that reconfigure array membership — they demand a STOPPED array. */
const NEEDS_STOPPED_ARRAY = new Set<DiskAction>(["add"]);

/** Actions on a live disk — they demand a STARTED array. */
const NEEDS_STARTED_ARRAY = new Set<DiskAction>(["mount", "unmount", "clear_statistics"]);

/** Actions that accept the optional `slot` argument. */
const SLOT_ACTIONS = new Set<DiskAction>(["add"]);

/**
 * `removeDiskFromArray` was retired by the Unraid API (unraid/api#2068,
 * shipped in 4.37) — older clients may still send it, so it gets a clear
 * refusal rather than a schema error.
 */
const RETIRED_REMOVE_ACTION = "remove";

const RETIRED_REMOVE_MESSAGE =
  'Action "remove" was retired by the Unraid API (4.37+): remove a disk from the array in the web UI (Main → array devices, with the array stopped). No changes were made.';

const inputSchema = z.object({
  response_format: responseFormatSchema,
  action: z
    .enum(["add", "mount", "unmount", "clear_statistics"])
    .describe(
      "`add` puts a disk in the array (array must be STOPPED); `mount`, `unmount`, and `clear_statistics` need a STARTED array.",
    ),
  id: z
    .string()
    .min(1)
    .describe(
      "Unraid API id, sent unchanged. For `mount`, `unmount` and `clear_statistics`, use the disk's `id` from array_status (`response_format: detailed`). For `add`, confirm the exact disk with the user first.",
    ),
  slot: z
    .number()
    .int()
    .optional()
    .describe("Array slot number to put the disk in; optional, and only accepted with `add`."),
  confirm: confirmSchema,
  acknowledge_risk: z
    .boolean()
    .optional()
    .describe(
      "Set `true` only after the user accepts the risk; needed with `confirm` for every action.",
    ),
});

/** The validated handler arguments. */
interface ArrayDiskActionArgs {
  response_format: ResponseFormat;
  action: DiskAction;
  id: string;
  slot?: number;
  confirm?: boolean;
  acknowledge_risk?: boolean;
}

/** Blast-radius refusal copy per action family. */
function refusalMessage(args: ArrayDiskActionArgs): string {
  const consequence = NEEDS_STOPPED_ARRAY.has(args.action)
    ? "changes which disks are part of the protected array — a wrong disk here risks data loss"
    : "changes a live array disk's mount/statistics state";
  return `Refusing to ${args.action} disk ${args.id}: this ${consequence}. Re-call with "confirm": true and "acknowledge_risk": true to proceed. No changes were made.`;
}

/** Verifies the array is in the state this action demands. */
async function statePrecondition(
  client: GraphQLExecutor,
  action: DiskAction,
): Promise<CallToolResult | null> {
  const data = await client.execute(ArrayStateProbeDocument);
  const state = data.array.state;
  if (NEEDS_STOPPED_ARRAY.has(action) && state !== "STOPPED") {
    return toolError(
      `Cannot ${action} a disk while the array state is ${state}: Unraid requires a STOPPED array for membership changes. Stop it first with array_action (this takes shares, containers, and VMs offline). No changes were made.`,
    );
  }
  if (NEEDS_STARTED_ARRAY.has(action) && state !== "STARTED") {
    return toolError(
      `Cannot ${action} disk while the array state is ${state}: this action needs a STARTED array. Start it with array_action. No changes were made.`,
    );
  }
  return null;
}

/** Dispatches one disk action to its typed mutation document. */
async function runDiskAction(client: GraphQLExecutor, args: ArrayDiskActionArgs): Promise<void> {
  const membershipInput = { input: { id: args.id, slot: args.slot } };
  switch (args.action) {
    case "add":
      await client.execute(ArrayDiskAddDocument, membershipInput);
      return;
    case "mount":
      await client.execute(ArrayDiskMountDocument, { id: args.id });
      return;
    case "unmount":
      await client.execute(ArrayDiskUnmountDocument, { id: args.id });
      return;
    case "clear_statistics":
      await client.execute(ArrayDiskClearStatsDocument, { id: args.id });
      return;
  }
}

/** Success copy: requested, never done (mutations return pre-mutation snapshots). */
function successSummary(args: ArrayDiskActionArgs): string {
  return `Disk ${args.action} requested for ${args.id}. The API returns a pre-mutation snapshot, so verify the result with array_status and disk_list.`;
}

/**
 * Creates the `array_disk_action` handler bound to a GraphQL executor.
 *
 * @param client - The GraphQL executor used for the probe and mutation.
 * @param channel - Optional elicitation channel for interactive confirmation.
 * @returns An MCP handler for array disk membership and mount operations.
 */
export function createArrayDiskActionHandler(
  client: GraphQLExecutor,
  channel?: ElicitationChannel | null,
) {
  return async (args: ArrayDiskActionArgs, extra?: unknown): Promise<ConfirmationGateResult> => {
    if (String(args.action) === RETIRED_REMOVE_ACTION) {
      return toolError(RETIRED_REMOVE_MESSAGE);
    }
    if (args.slot !== undefined && !SLOT_ACTIONS.has(args.action)) {
      return toolError('`slot` is only valid with action "add". No changes were made.');
    }
    const refusal = await requireRiskAcknowledgementInteractive({
      flags: args,
      refusalMessage: refusalMessage(args),
      channel,
      context: { toolName: TOOL_NAME, args: { ...args }, extra },
    });
    if (refusal) {
      return refusal;
    }
    try {
      const preconditionFailure = await statePrecondition(client, args.action);
      if (preconditionFailure) {
        return preconditionFailure;
      }
      await runDiskAction(client, args);
      const detailed = { action: args.action, id: args.id, slot: args.slot, requested: true };
      return formatResponse(args.response_format, successSummary(args), detailed);
    } catch (error) {
      const message = errorMessage(error);
      return toolError(`Failed to ${args.action} disk ${args.id}: ${message}`);
    }
  };
}

/**
 * Registers the destructive `array_disk_action` tool on the server.
 *
 * @param server - The MCP server to register the tool on.
 * @param client - The GraphQL executor the tool uses.
 * @returns Nothing; registers the tool as a side effect.
 */
export function registerArrayDiskAction(server: McpServer, client: GraphQLExecutor): void {
  server.registerTool(
    TOOL_NAME,
    {
      title: "Array Disk Operations",
      description:
        "⚠ Array disk operations: add a disk to the protected array (requires a STOPPED array — checked first), mount/unmount an array disk, or clear a disk's error statistics (require a STARTED array). Removing a disk is no longer offered by the Unraid API (4.37+) — use the web UI. A wrong disk id on add risks data loss. Requires `confirm: true` AND `acknowledge_risk: true`. For mount, unmount, and clear_statistics, `id` is the disk row's `id` from array_status with `response_format: detailed` (its `disks`, `parities`, and `caches` rows). The API does not document which id `add` expects, so confirm the exact disk with the user first. Results are requested, not confirmed — verify with array_status/disk_list.",
      inputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    createArrayDiskActionHandler(client, createElicitationChannel(server)),
  );
}
