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
import {
  formatResponse,
  type ResponseFormat,
  responseFormatSchema,
  toolError,
} from "../_shared/respond.js";

const TOOL_NAME = "system_power";

type PowerAction = "reboot" | "shutdown";

/**
 * Standard power commands. Unraid's modified rc.6 performs the clean array
 * stop on the way down; /usr/local/sbin/powerdown is a deprecated shim and
 * must not be used.
 */
const POWER_COMMANDS: Record<PowerAction, string> = {
  reboot: "/sbin/reboot",
  shutdown: "/sbin/poweroff",
};

/** The command returns quickly; the clean stop continues after it. */
const COMMAND_TIMEOUT_MS = 15_000;

const inputSchema = z.object({
  response_format: responseFormatSchema,
  action: z
    .enum(["reboot", "shutdown"])
    .describe(
      "`reboot` restarts the server; `shutdown` powers it off until it is turned on physically or by wake-on-LAN.",
    ),
  confirm: confirmSchema,
  acknowledge_risk: z
    .boolean()
    .optional()
    .describe(
      "Set `true` only after the user accepts every share, container, and VM going offline; needed with `confirm` for both actions.",
    ),
});

/** The validated handler arguments. */
interface SystemPowerArgs {
  response_format: ResponseFormat;
  action: PowerAction;
  confirm?: boolean;
  acknowledge_risk?: boolean;
}

/** Refusal copy naming the blast radius and both required flags. */
function refusalMessage(action: PowerAction): string {
  const consequence =
    action === "shutdown"
      ? "power the server off until it is turned back on physically (or via wake-on-LAN)"
      : "take the server down for the duration of the reboot";
  return `Refusing to ${action} the server: this will ${consequence} — every share, container, and VM goes offline. Unraid performs a clean array stop on the way down. Re-call with "confirm": true and "acknowledge_risk": true to proceed. No changes were made.`;
}

/**
 * The executor's exec-phase timeout label — the ONLY error proving the
 * command was actually sent before the channel died.
 */
const EXEC_PHASE_MARKER = "run the command";

/**
 * Maps a thrown SSH error. Only an exec-phase drop (the command was sent,
 * then the channel died — expected while the host goes down) reads as
 * issued; every other failure (connect timeout, DNS, auth) means NOTHING
 * was sent and must surface as a real error, never a false confirmation.
 */
function mapPowerError(args: SystemPowerArgs, message: string): CallToolResult {
  const { action } = args;
  if (message.includes(EXEC_PHASE_MARKER)) {
    const summary = `The ${action} command was issued, then the SSH connection dropped — expected while the server goes down. Verify with connection_doctor once the server should be back.`;
    const detailed = {
      requested: action,
      command: POWER_COMMANDS[action],
      outcome: "issued-unverified",
      sshMessage: message,
    };
    return formatResponse(args.response_format, summary, detailed);
  }
  return toolError(
    `Failed to ${action}: the command was never sent — SSH failed first: ${message}`,
  );
}

/** Reports a power command that exited 0: the host is on its way down. */
function reportInitiated(args: SystemPowerArgs): CallToolResult {
  const label = args.action === "reboot" ? "Reboot" : "Shutdown";
  const summary = `${label} initiated — the server is going down now and this connection will drop. Unraid stops the array cleanly on the way down.`;
  const detailed = {
    requested: args.action,
    command: POWER_COMMANDS[args.action],
    outcome: "initiated",
  };
  return formatResponse(args.response_format, summary, detailed);
}

/** Runs the power command; a non-zero exit means the host refused it. */
async function runPowerCommand(
  shell: ShellExecutor,
  args: SystemPowerArgs,
): Promise<CallToolResult> {
  const result = await shell.execute(POWER_COMMANDS[args.action], COMMAND_TIMEOUT_MS);
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim() || "(no error output)";
    return toolError(`${args.action} failed (exit ${result.exitCode}): ${detail}`);
  }
  return reportInitiated(args);
}

/**
 * Creates the `system_power` handler bound to a shell executor.
 *
 * @param shell - The SSH executor, or `null` when SSH is not configured.
 * @param channel - Optional elicitation channel for interactive confirmation.
 * @returns An MCP handler that reboots or shuts down the host behind the
 *   two-flag gate, honoring `response_format` on its success paths.
 */
export function createSystemPowerHandler(
  shell: ShellExecutor | null,
  channel?: ElicitationChannel | null,
) {
  return async (args: SystemPowerArgs, extra?: unknown): Promise<ConfirmationGateResult> => {
    if (!shell) {
      return sshUnavailableError();
    }
    const refusal = await requireRiskAcknowledgementInteractive({
      flags: args,
      refusalMessage: refusalMessage(args.action),
      channel,
      context: { toolName: TOOL_NAME, args: { ...args }, extra },
    });
    if (refusal) {
      return refusal;
    }
    try {
      return await runPowerCommand(shell, args);
    } catch (error) {
      const message = errorMessage(error);
      return mapPowerError(args, message);
    }
  };
}

/**
 * Registers the destructive `system_power` tool on the server.
 *
 * @param server - The MCP server to register the tool on.
 * @param shell - The SSH executor the tool uses (or `null` when unconfigured).
 * @returns Nothing; registers the tool as a side effect.
 */
export function registerSystemPower(server: McpServer, shell: ShellExecutor | null): void {
  server.registerTool(
    TOOL_NAME,
    {
      title: "Reboot or Shut Down the Server",
      description:
        "⚠ Reboots (`/sbin/reboot`) or shuts down (`/sbin/poweroff`) the entire Unraid server over SSH. Unraid performs a clean array stop on the way down. Every share, Docker container, and VM goes offline; shutdown requires physical/WoL access to power back on. Requires `confirm: true` AND `acknowledge_risk: true`, plus SSH (UNRAID_SSH_* variables). The SSH connection dropping after the command is expected. `response_format: detailed` returns JSON with `requested`, `command` and `outcome` (`initiated`, or `issued-unverified` when the connection dropped mid-command). To take only the array offline, use array_action instead.",
      inputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    createSystemPowerHandler(shell, createElicitationChannel(server)),
  );
}
