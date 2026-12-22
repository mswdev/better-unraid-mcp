import type { CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import { redactSecrets, stringifyRedacted } from "./redact.js";
import { JSON_INDENT_SPACES, truncateJsonPayload } from "./truncate-output.js";

/** How verbose a tool response should be. */
export type ResponseFormat = "concise" | "detailed";

/**
 * The `response_format` input field shared by every tool that offers both
 * output modes. Defining it once keeps the wording an MCP client sees for this
 * parameter identical across the whole tool list.
 *
 * @example
 * const inputSchema = z.object({ response_format: responseFormatSchema });
 */
export const responseFormatSchema = z
  .enum(["concise", "detailed"])
  .default("concise")
  .describe("`detailed` returns full JSON instead of readable text.");

/**
 * Renders the id marker that ends a concise list line, so a model can pass the
 * id straight to a follow-up tool without asking for `detailed` output. The id
 * is printed in full: a shortened id would not be accepted by those tools.
 *
 * @param id - The Unraid API id (a PrefixedID such as `srv:abc`).
 * @returns The marker text, `[id: <id>]`, with no surrounding whitespace.
 * @example
 * `${name} — ${state} ${formatIdTag(id)}` // "plex — RUNNING [id: srv:abc]"
 */
export function formatIdTag(id: string): string {
  return `[id: ${id}]`;
}

/**
 * Wraps plain text as a successful tool result. Secrets (configured values,
 * credential-shaped key-values, JWTs) are redacted — this is the choke point
 * every tool's text output flows through.
 *
 * @param text - The text content to return.
 * @returns A successful `CallToolResult`.
 */
export function toolText(text: string): CallToolResult {
  return { content: [{ type: "text", text: redactSecrets(text) }] };
}

/**
 * Wraps a value as a successful tool result carrying pretty-printed JSON. This
 * is the choke point every JSON tool output flows through: secrets are
 * redacted value by value before serializing (a text pass over serialized
 * JSON would break escaped quotes and leak the value), and an oversized
 * payload becomes the parseable truncation envelope. The text is NOT passed
 * through `toolText`, whose text pass would break the JSON again.
 *
 * @param value - The payload to render.
 * @returns A successful `CallToolResult` whose text always survives JSON.parse.
 * @see stringifyRedacted
 */
export function toolJson(value: unknown): CallToolResult {
  const text = truncateJsonPayload(stringifyRedacted(value, JSON_INDENT_SPACES));
  return { content: [{ type: "text", text }] };
}

/**
 * Wraps a message as an error tool result (sets `isError`). Secrets are
 * redacted the same way as in `toolText`.
 *
 * @param message - The error message to return to the client.
 * @returns An error `CallToolResult`.
 */
export function toolError(message: string): CallToolResult {
  return { content: [{ type: "text", text: redactSecrets(message) }], isError: true };
}

/**
 * Formats a tool response, returning a human summary for `concise` and
 * pretty-printed JSON for `detailed`.
 *
 * Detailed payloads are capped by a parseable truncation envelope when oversized.
 *
 * @param format - Requested verbosity.
 * @param concise - Pre-built one-line/short human summary.
 * @param detailed - The full structured payload.
 * @returns A successful tool result.
 */
export function formatResponse(
  format: ResponseFormat,
  concise: string,
  detailed: unknown,
): CallToolResult {
  if (format === "detailed") {
    return toolJson(detailed);
  }
  return toolText(concise);
}

/** Redacts structured data value by value, returning a plain JSON copy. */
function redactStructured(structured: object): Record<string, unknown> {
  return JSON.parse(stringifyRedacted(structured)) as Record<string, unknown>;
}

/** What {@link formatStructuredResponse} renders. */
export interface StructuredResponse<Payload extends object> {
  /** Requested verbosity for the text block. */
  format: ResponseFormat;
  /** Pre-built human summary. */
  concise: string;
  /** The machine-readable payload as fetched, before any output shaping. */
  payload: Payload;
  /**
   * Shapes the redacted payload into the tool's declared outputSchema. It runs
   * AFTER redaction, so values it creates (such as BigInt counters turned into
   * decimal strings) never go through literal-secret replacement, just as they
   * did not while they were numbers. Omit it when the payload already matches.
   */
  toOutput?: (redacted: Payload) => Record<string, unknown>;
}

/**
 * Formats a response for tools that declare an `outputSchema`: the machine
 * payload always travels as `structuredContent` (in BOTH modes — the SDK
 * requires it on every non-error result once a schema is declared), while
 * the text block stays the human summary (concise) or pretty JSON (detailed)
 * of that same structured object. Both channels pass through secret redaction.
 *
 * @param response - The format, summary, payload, and optional output shaping.
 * @returns A successful tool result carrying text and structuredContent.
 * @example
 * formatStructuredResponse({ format: "concise", concise: "ok", payload: report });
 */
export function formatStructuredResponse<Payload extends object>(
  response: StructuredResponse<Payload>,
): CallToolResult {
  const redacted = redactStructured(response.payload);
  // Redaction is a JSON round trip that only rewrites string values and keys,
  // so the copy keeps the payload's shape.
  const structured = response.toOutput ? response.toOutput(redacted as Payload) : redacted;
  const text =
    response.format === "detailed"
      ? truncateJsonPayload(JSON.stringify(structured, null, JSON_INDENT_SPACES))
      : redactSecrets(response.concise);
  return { content: [{ type: "text", text }], structuredContent: structured };
}
