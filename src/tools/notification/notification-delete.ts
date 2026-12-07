import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { GraphQLExecutor } from "../../graphql/client.js";
import {
  DeleteArchivedNotificationsDocument,
  DeleteNotificationDocument,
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
import {
  formatResponse,
  type ResponseFormat,
  responseFormatSchema,
  toolError,
} from "../_shared/respond.js";
import { type Overview, TYPE_TO_API, type TypeInput } from "./_shared.js";

const TOOL_NAME = "notification_delete";

type Scope = "one" | "all_archived";

const inputSchema = z.object({
  response_format: responseFormatSchema,
  scope: z
    .enum(["one", "all_archived"])
    .describe(
      "`one` deletes a single notification (needs `id` and `type`); `all_archived` deletes every archived notification.",
    ),
  id: z
    .string()
    .optional()
    .describe(
      "Notification id from notification_list. Required for `scope: one`; rejected with `all_archived`.",
    ),
  type: z
    .enum(["unread", "archive"])
    .optional()
    .describe(
      "Bucket the notification was listed under. Required for `scope: one`; rejected with `all_archived`.",
    ),
  confirm: confirmSchema,
});

interface DeleteArgs {
  response_format: ResponseFormat;
  scope: Scope;
  id?: string;
  type?: TypeInput;
  confirm?: boolean;
}

/** Validates scope arguments: `one` needs id+type; `all_archived` takes neither. */
function validateScope(args: DeleteArgs): string | null {
  if (args.scope === "one" && (!args.id || !args.type)) {
    return "`scope: one` requires both `id` and `type`. No changes were made.";
  }
  if (args.scope === "all_archived" && (args.id || args.type)) {
    return "`scope: all_archived` takes no `id`/`type`. No changes were made.";
  }
  return null;
}

/** Runs the scoped delete and returns the resulting (race-free) overview. */
async function runDelete(client: GraphQLExecutor, args: DeleteArgs): Promise<Overview> {
  if (args.scope === "all_archived") {
    return (await client.execute(DeleteArchivedNotificationsDocument)).deleteArchivedNotifications;
  }
  // validateScope guarantees id+type are present here.
  const id = args.id as string;
  const type = TYPE_TO_API[args.type as TypeInput];
  return (await client.execute(DeleteNotificationDocument, { id, type })).deleteNotification;
}

/** Builds the resulting-counts summary (deletes are race-free, so counts are reportable). */
function summarize(scope: Scope, overview: Overview): string {
  const tally = `now ${overview.unread.total} unread / ${overview.archive.total} archived`;
  const what = scope === "all_archived" ? "all archived notifications" : "1 notification";
  return `Deleted ${what}; ${tally}.`;
}

/**
 * Creates the `notification_delete` handler bound to a GraphQL executor.
 *
 * @param client - The GraphQL executor used to delete notifications.
 * @returns An MCP handler that permanently deletes notifications behind a confirm gate.
 */
export function createNotificationDeleteHandler(
  client: GraphQLExecutor,
  channel?: ElicitationChannel | null,
) {
  return async (args: DeleteArgs, extra?: unknown): Promise<ConfirmationGateResult> => {
    const refusal = await requireConfirmationInteractive({
      confirm: args.confirm,
      actionDescription: `delete notifications (${args.scope})`,
      channel,
      context: { toolName: TOOL_NAME, args: { ...args }, extra },
    });
    if (refusal) {
      return refusal;
    }
    const invalid = validateScope(args);
    if (invalid) {
      return toolError(invalid);
    }
    try {
      const overview = await runDelete(client, args);
      return formatResponse(args.response_format, summarize(args.scope, overview), { overview });
    } catch (error) {
      const message = errorMessage(error);
      return toolError(`Failed to delete notifications: ${message}`);
    }
  };
}

/**
 * Registers the destructive `notification_delete` tool.
 *
 * @param server - The MCP server to register the tool on.
 * @param client - The GraphQL executor the tool uses.
 */
export function registerNotificationDelete(server: McpServer, client: GraphQLExecutor): void {
  server.registerTool(
    TOOL_NAME,
    {
      title: "Delete Notifications",
      description:
        "⚠ Permanently deletes notifications (irreversible): one by id, or every archived one. Requires `confirm: true`. Reports the resulting counts. To hide notifications without losing them use notification_archive instead.",
      inputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    createNotificationDeleteHandler(client, createElicitationChannel(server)),
  );
}
