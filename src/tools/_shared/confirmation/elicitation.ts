import {
  acceptedContent,
  type CallToolResult,
  CLIENT_CAPABILITIES_META_KEY,
  type InputRequiredResult,
  inputRequired,
  inputResponse,
  type McpServer,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { toolError } from "../respond.js";
import { type ConfirmedRequestStatePayload, RequestStateStore } from "./request-state.js";

/**
 * How long the human gets to answer a confirmation prompt. Deliberately far
 * above the SDK's 60 s default — people read blast-radius warnings slowly.
 */
export const ELICITATION_TIMEOUT_MS = 300_000;

const CONFIRM_INPUT_KEY = "confirm";
const INVALID_STATE_MESSAGE =
  "Confirmation state missing or mismatched for this action. Re-call to restart confirmation. No changes were made.";

const serverRequestStateStores = new WeakMap<McpServer, RequestStateStore>();

/** Identifies the originating tool call so state binds to tool + target args. */
export interface ToolConfirmationContext {
  toolName: string;
  args: Record<string, unknown>;
  extra?: unknown;
}

/** What a gate asks the human. */
export interface ElicitationPrompt {
  message: string;
  requireRiskAcknowledgement: boolean;
  context?: ToolConfirmationContext;
}

/** The human's answer, an `input_required` suspension, or an explicit error refusal. */
export type ElicitationOutcome =
  | "accepted"
  | "declined"
  | "unavailable"
  | InputRequiredResult
  | CallToolResult;

/** Seam the gates use to ask the human interactively; faked in tests. */
export interface ElicitationChannel {
  isAvailable(extra?: unknown): boolean;
  confirm(prompt: ElicitationPrompt): Promise<ElicitationOutcome>;
}

/**
 * Associates a shared {@link RequestStateStore} with an {@link McpServer} instance.
 *
 * @param server - The MCP server instance whose interactive confirmations use `store`.
 * @param store - Shared HMAC/nonce store backing `ServerOptions.requestState.verify`.
 * @returns Nothing; records the association in a weak map.
 */
export function attachRequestStateStore(server: McpServer, store: RequestStateStore): void {
  serverRequestStateStores.set(server, store);
}

function getOrCreateStore(server: McpServer): RequestStateStore {
  const existing = serverRequestStateStores.get(server);
  if (existing !== undefined) {
    return existing;
  }
  const created = new RequestStateStore();
  serverRequestStateStores.set(server, created);
  return created;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asServerContext(extra?: unknown): ServerContext | undefined {
  return isPlainRecord(extra) ? (extra as unknown as ServerContext) : undefined;
}

function supportsFormElicitation(capabilities: unknown): boolean {
  if (!isPlainRecord(capabilities)) {
    return false;
  }
  const elicitation = capabilities.elicitation;
  if (!isPlainRecord(elicitation)) {
    return false;
  }
  return elicitation.form !== undefined || elicitation.url === undefined;
}

function resolveCapabilities(server: McpServer, extra?: unknown): unknown {
  const ctx = asServerContext(extra);
  const envelope = ctx?.mcpReq?.envelope as Record<string, unknown> | undefined;
  const metaCapabilities = envelope?.[CLIENT_CAPABILITIES_META_KEY];
  if (metaCapabilities !== undefined) {
    return metaCapabilities;
  }
  return server.server.getClientCapabilities?.();
}

function confirmationSchema(requireRisk: boolean) {
  const confirm = z.boolean().describe("Set to true to proceed with this action.");
  if (!requireRisk) {
    return z.object({ confirm });
  }
  return z.object({
    confirm,
    acknowledge_risk: z.boolean().describe("Set to true to acknowledge the risk described above."),
  });
}

function allConfirmed(content: Record<string, unknown>, requireRisk: boolean): boolean {
  if (content.confirm !== true) {
    return false;
  }
  return !requireRisk || content.acknowledge_risk === true;
}

async function resolveVerifiedState(
  store: RequestStateStore,
  ctx: ServerContext,
): Promise<ConfirmedRequestStatePayload | null> {
  const raw = ctx.mcpReq?.requestState?.();
  if (raw === undefined) {
    return null;
  }
  if (typeof raw !== "string") {
    return raw as ConfirmedRequestStatePayload;
  }
  try {
    return await store.verify(raw, ctx);
  } catch {
    return null;
  }
}

async function buildInputRequiredPrompt(
  store: RequestStateStore,
  prompt: ElicitationPrompt,
  ctx: ServerContext | undefined,
): Promise<InputRequiredResult> {
  const state = await store.mint({
    toolName: prompt.context?.toolName ?? "unknown",
    args: prompt.context?.args ?? {},
    ctx,
  });
  return inputRequired({
    inputRequests: {
      [CONFIRM_INPUT_KEY]: inputRequired.elicit({
        message: prompt.message,
        requestedSchema: confirmationSchema(prompt.requireRiskAcknowledgement),
      }),
    },
    requestState: state,
  });
}

async function handleConfirmationResponse(
  store: RequestStateStore,
  prompt: ElicitationPrompt,
  ctx: ServerContext,
): Promise<ElicitationOutcome> {
  const view = inputResponse(ctx.mcpReq.inputResponses, CONFIRM_INPUT_KEY);
  if (view.kind !== "elicit" || view.action !== "accept") {
    return "declined";
  }
  const schema = confirmationSchema(prompt.requireRiskAcknowledgement);
  const content = acceptedContent(ctx.mcpReq.inputResponses, CONFIRM_INPUT_KEY, schema);
  if (!content || !allConfirmed(content, prompt.requireRiskAcknowledgement)) {
    return "declined";
  }
  const verifiedState = await resolveVerifiedState(store, ctx);
  const { toolName, args } = prompt.context as ToolConfirmationContext;
  return store.isMatchingPayload(verifiedState, { toolName, args })
    ? "accepted"
    : toolError(INVALID_STATE_MESSAGE);
}

/**
 * Builds the elicitation channel bound to an MCP server. Availability follows
 * the connected client's form-elicitation capability (both 2026-07-28 per-request
 * `_meta` capabilities and legacy `initialize` capabilities), returning an
 * `input_required` prompt with a signed single-use `requestState` that the SDK
 * handles natively on 2026-07-28 and shims automatically on 2025-11-25.
 *
 * @param server - The McpServer whose client connection is asked.
 * @returns A channel the interactive gates can query.
 */
export function createElicitationChannel(server: McpServer): ElicitationChannel {
  const isAvailable = (extra?: unknown) =>
    supportsFormElicitation(resolveCapabilities(server, extra));

  return {
    isAvailable,
    confirm: async (prompt) => {
      const ctx = asServerContext(prompt.context?.extra);
      if (!isAvailable(ctx)) {
        return "unavailable";
      }
      const store = getOrCreateStore(server);
      const view = ctx?.mcpReq ? inputResponse(ctx.mcpReq.inputResponses, CONFIRM_INPUT_KEY) : null;
      if (!ctx || !view || view.kind === "missing") {
        return buildInputRequiredPrompt(store, prompt, ctx);
      }
      return handleConfirmationResponse(store, prompt, ctx);
    },
  };
}
