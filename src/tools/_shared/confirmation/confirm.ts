import type { CallToolResult, InputRequiredResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import { toolError } from "../respond.js";
import type {
  ElicitationChannel,
  ElicitationPrompt,
  ToolConfirmationContext,
} from "./elicitation.js";

/** Refusal returned when a human explicitly declines an elicitation prompt. */
const DECLINED_MESSAGE = "The user declined the confirmation prompt. No changes were made.";

/** Combined return type of interactive confirmation gates. */
export type ConfirmationGateResult = CallToolResult | InputRequiredResult;

/**
 * The `confirm` input field shared by every gated tool, so an MCP client sees
 * the same explanation of the confirmation gate on all of them.
 *
 * @example
 * const inputSchema = z.object({ id: z.string(), confirm: confirmSchema });
 * @see requireConfirmation
 */
export const confirmSchema = z
  .boolean()
  .optional()
  .describe(
    "Set `true` only after the user approves this specific change; otherwise the tool refuses or prompts them.",
  );

/**
 * Gate for state-changing operations. Returns `null` when the caller explicitly
 * confirmed; otherwise returns an error result and the caller must abort. The
 * copy says "state-changing" rather than "destructive" so it reads correctly for
 * gated-but-restorative actions (e.g. start/unpause) as well as destructive ones.
 *
 * @param confirm - The tool's `confirm` argument.
 * @param actionDescription - Human description of the state-changing action.
 * @returns `null` to proceed, or an error `CallToolResult` to return as-is.
 */
export function requireConfirmation(
  confirm: boolean | undefined,
  actionDescription: string,
): CallToolResult | null {
  if (confirm === true) {
    return null;
  }
  return toolError(
    `Refusing to ${actionDescription}: this is a state-changing action that requires confirmation. Re-call with "confirm": true to proceed. No changes were made.`,
  );
}

/** The two flags a high-risk (tier-2) action demands. */
export interface RiskGateFlags {
  confirm?: boolean;
  acknowledge_risk?: boolean;
}

/**
 * Two-flag gate for high-risk operations (array stop, ungraceful VM kills,
 * raw mutations touching dangerous fields, host power control). Both
 * `confirm` and `acknowledge_risk` must be explicitly true.
 *
 * @param flags - The tool's `confirm` and `acknowledge_risk` arguments.
 * @param refusalMessage - Full refusal copy, naming both flags and ending
 *   with "No changes were made." — each call site owns its blast-radius text.
 * @returns `null` to proceed, or an error `CallToolResult` to return as-is.
 */
export function requireRiskAcknowledgement(
  flags: RiskGateFlags,
  refusalMessage: string,
): CallToolResult | null {
  if (flags.confirm === true && flags.acknowledge_risk === true) {
    return null;
  }
  return toolError(refusalMessage);
}

/** Options for the interactive tier-1 gate. */
export interface InteractiveConfirmationOptions {
  confirm?: boolean;
  actionDescription: string;
  channel?: ElicitationChannel | null;
  context?: ToolConfirmationContext;
}

/** Options for the interactive tier-2 gate. */
export interface InteractiveRiskOptions {
  flags: RiskGateFlags;
  refusalMessage: string;
  channel?: ElicitationChannel | null;
  context?: ToolConfirmationContext;
}

/** Asks the human through the channel; null = proceed, gate result = suspend/refuse, undefined = fall back. */
async function askHuman(
  prompt: ElicitationPrompt,
  channel: ElicitationChannel | null | undefined,
): Promise<ConfirmationGateResult | null | undefined> {
  if (!channel?.isAvailable(prompt.context?.extra)) {
    return undefined;
  }
  const outcome = await channel.confirm(prompt);
  if (outcome === "accepted") {
    return null;
  }
  if (outcome === "declined") {
    return toolError(DECLINED_MESSAGE);
  }
  if (outcome === "unavailable") {
    return undefined;
  }
  return outcome;
}

/**
 * Interactive tier-1 gate: an explicit `confirm: true` argument passes; when
 * the client supports form elicitation the human is prompted via `inputRequired`
 * (or legacy `elicitation/create` shim); otherwise this falls back to
 * `requireConfirmation`'s refusal, byte for byte.
 *
 * @param options - The confirm argument, action copy, channel, and tool context.
 * @returns `null` to proceed, an `InputRequiredResult`, or an error `CallToolResult`.
 */
export async function requireConfirmationInteractive(
  options: InteractiveConfirmationOptions,
): Promise<ConfirmationGateResult | null> {
  if (options.confirm === true) {
    return null;
  }
  const asked = await askHuman(
    {
      message: `Confirm: ${options.actionDescription}? This is a state-changing action.`,
      requireRiskAcknowledgement: false,
      context: options.context,
    },
    options.channel,
  );
  if (asked !== undefined) {
    return asked;
  }
  return requireConfirmation(options.confirm, options.actionDescription);
}

/**
 * Interactive tier-2 gate: both flags as arguments pass; when the client
 * supports form elicitation the human answers a two-checkbox prompt carrying the
 * blast-radius copy; otherwise this falls back to
 * `requireRiskAcknowledgement`'s refusal, byte for byte.
 *
 * @param options - The flags, blast-radius refusal copy, channel, and tool context.
 * @returns `null` to proceed, an `InputRequiredResult`, or an error `CallToolResult`.
 */
export async function requireRiskAcknowledgementInteractive(
  options: InteractiveRiskOptions,
): Promise<ConfirmationGateResult | null> {
  if (options.flags.confirm === true && options.flags.acknowledge_risk === true) {
    return null;
  }
  const asked = await askHuman(
    {
      message: options.refusalMessage,
      requireRiskAcknowledgement: true,
      context: options.context,
    },
    options.channel,
  );
  if (asked !== undefined) {
    return asked;
  }
  return requireRiskAcknowledgement(options.flags, options.refusalMessage);
}
