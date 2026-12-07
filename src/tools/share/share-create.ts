import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { ShellExecutor } from "../../shell/executor.js";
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
import { sshUnavailableError } from "../_shared/require-shell.js";
import { toolError } from "../_shared/respond.js";
import { MAX_SHARE_NAME_LENGTH, validateNewShareName } from "../_shared/share-name/share-name.js";
import type { ShareSettings } from "./_shared.js";
import { applyAndVerify, checkAgainstHost, readHostContext, readShareCfg } from "./write-flow.js";

const TOOL_NAME = "share_create";
/** Longest share comment this tool accepts. */
const MAX_COMMENT_LENGTH = 200;

/** Shared by create and edit: the settings subset plus the gate flags. */
export const shareSettingsSchema = {
  comment: z
    .string()
    .max(MAX_COMMENT_LENGTH)
    .optional()
    .describe("Free-text comment stored on the share (Unraid's `shareComment` setting)."),
  allocator: z
    .enum(["highwater", "fillup", "mostfree"])
    .optional()
    .describe(
      "Where new files land: `highwater` fills the lowest-numbered disk down to a stepped free-space mark, `fillup` fills it to its minimum free space, `mostfree` picks the emptiest disk.",
    ),
  useCache: z
    .enum(["no", "yes", "only", "prefer"])
    .optional()
    .describe(
      "`no` writes straight to the array; `yes` writes to the pool and the mover moves files to the array; `prefer` keeps files on the pool; `only` uses the pool alone.",
    ),
  cachePool: z
    .string()
    .min(1)
    .optional()
    .describe("Name of an existing cache pool; an unknown name is refused with the valid pools."),
  smbExport: z
    .enum(["-", "e", "eh"])
    .optional()
    .describe("SMB export: `-` = not exported, `e` = exported, `eh` = exported but hidden."),
  smbSecurity: z
    .enum(["public", "secure", "private"])
    .optional()
    .describe("SMB security mode controlling who can reach the share (`shareSecurity`)."),
  confirm: confirmSchema,
  acknowledge_risk: z
    .boolean()
    .optional()
    .describe(
      "Set `true` only after the user accepts the risk; needed with `confirm` on every call.",
    ),
};

const inputSchema = z.object({
  name: z
    .string()
    .min(1)
    .describe(
      `Name for the new share: letters, digits, dot, underscore, hyphen (no spaces); at most ${MAX_SHARE_NAME_LENGTH} characters; no leading dot or hyphen.`,
    ),
  ...shareSettingsSchema,
});

/** The validated handler input. */
export interface ShareWriteArgs extends ShareSettings {
  name: string;
  confirm?: boolean;
  acknowledge_risk?: boolean;
}

/** Strips the non-setting fields so only share settings reach the form builders. */
export function settingsOf(args: ShareWriteArgs): ShareSettings {
  const { comment, allocator, useCache, cachePool, smbExport, smbSecurity } = args;
  return { comment, allocator, useCache, cachePool, smbExport, smbSecurity };
}

async function runCreate(shell: ShellExecutor, args: ShareWriteArgs): Promise<CallToolResult> {
  if ((await readShareCfg(shell, args.name)) !== null) {
    return toolError(
      `Share "${args.name}" already exists — use share_edit to change it. No changes were made.`,
    );
  }
  const changes = settingsOf(args);
  const hostFailure = checkAgainstHost(args.name, changes, await readHostContext(shell));
  if (hostFailure) {
    return hostFailure;
  }
  return applyAndVerify(shell, {
    name: args.name,
    nameOrig: "",
    current: {},
    changes,
    command: "Add Share",
  });
}

/**
 * Creates the `share_create` handler bound to a shell executor.
 *
 * @param shell - The SSH executor, or null when SSH is not configured.
 * @param channel - Optional elicitation channel for interactive confirmation.
 * @returns An MCP handler that creates a user share through emhttpd.
 */
export function createShareCreateHandler(
  shell: ShellExecutor | null,
  channel?: ElicitationChannel | null,
) {
  return async (args: ShareWriteArgs, extra?: unknown): Promise<ConfirmationGateResult> => {
    if (!shell) {
      return sshUnavailableError();
    }
    const invalidName = validateNewShareName(args.name);
    if (invalidName) {
      return toolError(`${invalidName} No changes were made.`);
    }
    const refusal = await requireRiskAcknowledgementInteractive({
      flags: args,
      refusalMessage: `Refusing to create share "${args.name}": this adds a user share (and its directory under /mnt/user) exactly as the web UI would. Re-call with "confirm": true and "acknowledge_risk": true to proceed. No changes were made.`,
      channel,
      context: { toolName: TOOL_NAME, args: { ...args }, extra },
    });
    if (refusal) {
      return refusal;
    }
    try {
      return await runCreate(shell, args);
    } catch (error) {
      const message = errorMessage(error);
      return toolError(`Failed to create share over SSH: ${message}`);
    }
  };
}

/**
 * Registers the destructive `share_create` tool on the server.
 *
 * @param server - The MCP server to register the tool on.
 * @param shell - The SSH executor, or null when SSH is not configured.
 * @returns Nothing; registers the tool as a side effect.
 */
export function registerShareCreate(server: McpServer, shell: ShellExecutor | null): void {
  server.registerTool(
    TOOL_NAME,
    {
      title: "Create User Share",
      description:
        "⚠ Creates a user share (and its /mnt/user/<name> directory) through emhttpd (the same form the web UI submits, via emcmd over SSH) and verifies it by re-reading /boot/config/shares/<name>.cfg. Refuses a name that already exists (use share_edit to change an existing share) and reserved, disk, and pool names. Omitted settings default to highwater allocation and useCache `no`; SMB settings are submitted only when smbExport or smbSecurity is passed. Requires `confirm: true` AND `acknowledge_risk: true`, plus SSH. The GraphQL API has no share mutations.",
      inputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    createShareCreateHandler(shell, createElicitationChannel(server)),
  );
}
