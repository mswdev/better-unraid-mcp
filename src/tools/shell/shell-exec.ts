import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { ShellExecutor, ShellResult } from "../../shell/executor.js";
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
import { progressContextFrom, startProgressHeartbeat } from "../_shared/progress.js";
import { sshUnavailableError } from "../_shared/require-shell.js";
import {
  formatResponse,
  type ResponseFormat,
  responseFormatSchema,
  toolError,
} from "../_shared/respond.js";
import {
  fitTailsToOutputCap,
  MAX_OUTPUT_CHARS,
  truncateStreams,
} from "../_shared/truncate-output.js";

const TOOL_NAME = "shell_exec";
const DEFAULT_TIMEOUT_SECONDS = 30;
const MAX_TIMEOUT_SECONDS = 120;
const MS_PER_SECOND = 1000;

const inputSchema = z.object({
  response_format: responseFormatSchema,
  command: z
    .string()
    .min(1)
    .describe(
      "Command line run by the host's shell as the SSH user; pipes work, e.g. `dmesg | tail -n 50`.",
    ),
  timeout_seconds: z
    .number()
    .int()
    .positive()
    .max(MAX_TIMEOUT_SECONDS)
    .default(DEFAULT_TIMEOUT_SECONDS)
    .describe(
      "Seconds to wait for the command; on timeout the call fails but the remote process may keep running.",
    ),
  confirm: confirmSchema,
});

/** The validated handler input (timeout always present via the zod default). */
interface ShellExecInput {
  response_format: ResponseFormat;
  command: string;
  timeout_seconds: number;
  confirm?: boolean;
}

/** Renders exit code plus whichever output streams are non-empty, sharing one output cap. */
function summarize(result: ShellResult): string {
  const parts = [`Exit code ${result.exitCode}.`];
  const { stdout, stderr } = truncateStreams(result.stdout, result.stderr);
  if (stdout.trim()) {
    parts.push("--- stdout ---", stdout);
  }
  if (stderr.trim()) {
    parts.push("--- stderr ---", stderr);
  }
  if (!stdout.trim() && !stderr.trim()) {
    parts.push("(no output)");
  }
  return parts.join("\n");
}

/** The detailed payload: both streams keep their newest output when the JSON would overflow. */
function detailedPayload(input: ShellExecInput, result: ShellResult): Record<string, unknown> {
  return fitTailsToOutputCap({
    fixed: { command: input.command, exit_code: result.exitCode },
    tails: { stdout: result.stdout, stderr: result.stderr },
  });
}

/**
 * Creates the `shell_exec` handler bound to a shell executor. A non-zero exit
 * code is reported faithfully as a normal result (diagnostic commands like
 * grep use non-zero exits meaningfully); only transport failures error.
 *
 * @param shell - The SSH executor, or `null` when SSH is not configured.
 * @returns An MCP handler that runs one confirmed command on the host.
 * @example
 * const handler = createShellExecHandler(shell);
 * await handler({ response_format: "concise", command: "dmesg | tail -n 50", timeout_seconds: 30, confirm: true });
 */
export function createShellExecHandler(
  shell: ShellExecutor | null,
  channel?: ElicitationChannel | null,
) {
  return async (input: ShellExecInput, extra?: unknown): Promise<ConfirmationGateResult> => {
    if (!shell) {
      return sshUnavailableError();
    }
    const refusal = await requireConfirmationInteractive({
      confirm: input.confirm,
      actionDescription: `run a shell command on the Unraid host as the SSH user: ${input.command}`,
      channel,
      context: { toolName: TOOL_NAME, args: { ...input }, extra },
    });
    if (refusal) {
      return refusal;
    }
    const stopHeartbeat = startProgressHeartbeat(progressContextFrom(extra), {
      message: `Still running: ${input.command}`,
    });
    try {
      const result = await shell.execute(input.command, input.timeout_seconds * MS_PER_SECOND);
      return formatResponse(
        input.response_format,
        summarize(result),
        detailedPayload(input, result),
      );
    } catch (error) {
      const message = errorMessage(error);
      return toolError(`Failed to run command over SSH: ${message}`);
    } finally {
      stopHeartbeat();
    }
  };
}

/**
 * Registers the confirm-gated `shell_exec` tool on the server.
 *
 * @param server - The MCP server to register the tool on.
 * @param shell - The SSH executor the tool uses (or `null` when unconfigured).
 * @returns Nothing; registers the tool as a side effect.
 */
export function registerShellExec(server: McpServer, shell: ShellExecutor | null): void {
  server.registerTool(
    TOOL_NAME,
    {
      title: "Run Shell Command",
      description: `⚠ Runs an arbitrary shell command on the Unraid host over SSH as the SSH user (typically root, i.e. full control of the server). Requires \`confirm: true\` on every call; without it the tool refuses and nothing runs. Prefer a dedicated tool when one covers the task, and use file_read for plain file reads (it is ungated). Non-zero exit codes are reported as results, not errors; output beyond ${MAX_OUTPUT_CHARS} characters is cut from the start, so the newest lines of stdout and stderr are kept (detailed JSON then reports \`truncated\` and the characters dropped). Requires SSH to be configured (UNRAID_SSH_* environment variables).`,
      inputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    createShellExecHandler(shell, createElicitationChannel(server)),
  );
}
