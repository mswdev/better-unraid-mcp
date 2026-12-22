import { Client } from "@modelcontextprotocol/client";
import {
  type CallToolResult,
  InMemoryTransport,
  type InputRequiredResult,
  isInputRequiredResult,
  McpServer,
} from "@modelcontextprotocol/server";
import type { GraphQLExecutor } from "../../graphql/client.js";
import type { ShellExecutor, ShellResult } from "../../shell/executor.js";

/** The parts of a `registerTool` config that an MCP client sees in `tools/list`. */
export interface CapturedToolConfig {
  title?: string;
  description?: string;
  inputSchema?: unknown;
  outputSchema?: unknown;
}

/**
 * Runs one tool's `register*` function against a fake MCP server and returns
 * the config it passed to `registerTool`, so a test can assert the title,
 * description, or schemas a client will be shown.
 *
 * @param register - Calls a single tool's `register*` function on the given server.
 * @returns The config of the tool that was registered.
 * @throws Error when `register` did not register a tool.
 * @example
 * const config = captureToolConfig((server) => registerArrayStatus(server, executor));
 */
export function captureToolConfig(register: (server: McpServer) => void): CapturedToolConfig {
  let captured: CapturedToolConfig | undefined;
  const fakeServer = {
    registerTool: (_name: string, config: CapturedToolConfig) => {
      captured = config;
    },
  };
  // Only `registerTool` is exercised at registration time; the elicitation
  // channel reads `server.server` lazily, when a tool call needs it.
  register(fakeServer as unknown as McpServer);
  if (!captured) {
    throw new Error("Expected the register function to register a tool");
  }
  return captured;
}

/** What {@link callToolThroughClient} registers and calls. */
export interface ToolCallThroughClient {
  /** Registers the tool under test on the given server. */
  register: (server: McpServer) => void;
  /** The registered tool name to call. */
  name: string;
  /** The tool arguments; defaults to none. */
  arguments?: Record<string, unknown>;
}

/**
 * Calls one tool through a real `McpServer` and `Client` over an in-memory
 * transport. Unlike invoking a handler directly, this runs the SDK's own
 * `outputSchema` validation of `structuredContent`, so a schema that rejects
 * what the handler returns shows up as the error result a live client gets.
 *
 * @param call - The register function, tool name, and arguments.
 * @returns The tool result exactly as the client received it.
 * @example
 * const result = await callToolThroughClient({
 *   register: (server) => registerArrayStatus(server, executor),
 *   name: "array_status",
 * });
 */
export async function callToolThroughClient(call: ToolCallThroughClient): Promise<CallToolResult> {
  const server = new McpServer({ name: "test", version: "1.0.0" });
  call.register(server);
  const client = new Client(
    { name: "test-client", version: "1.0.0" },
    { versionNegotiation: { mode: "auto" } },
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({ name: call.name, arguments: call.arguments ?? {} });
    return result as CallToolResult;
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
}

/**
 * Narrows a handler return value to `CallToolResult`, failing loudly if the tool
 * suspended for interactive input instead.
 *
 * @param result - The tool handler return value.
 * @returns The narrowed `CallToolResult`.
 * @throws Error when the handler returned an `InputRequiredResult`.
 */
export function asToolResult(result: CallToolResult | InputRequiredResult): CallToolResult {
  if (isInputRequiredResult(result)) {
    throw new Error("Expected CallToolResult, got InputRequiredResult");
  }
  return result;
}

/**
 * Returns the text of the first content block, asserting it is a text block.
 *
 * @param result - The tool result to read.
 * @returns The text of the first content block.
 * @throws Error when the first content block is missing or not text.
 */
export function firstText(result: CallToolResult | InputRequiredResult): string {
  const block = asToolResult(result).content[0];
  if (block?.type !== "text") {
    throw new Error("Expected a text content block");
  }
  return block.text;
}

/** A single recorded `execute` invocation. */
export interface RecordedCall {
  document: unknown;
  variables: unknown;
}

/**
 * Builds a fake executor that records every `execute` call and returns a canned
 * result. Use it to assert a confirm-gate short-circuited (no calls) or that a
 * tool dispatched the expected typed Document. Add a `satisfies <Operation>Query`/
 * `<Operation>Mutation` clause to the fixture literal at the call site so codegen
 * drift (a renamed selection field or dropped enum member) breaks the build —
 * that check happens at the call site and is independent of this signature.
 *
 * @param result - The value every `execute` call resolves to.
 * @returns The fake executor and the array of recorded calls.
 */
export function recordingExecutor(result: unknown): {
  executor: GraphQLExecutor;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const executor: GraphQLExecutor = {
    execute: async (document, variables) => {
      calls.push({ document, variables });
      return result as never;
    },
  };
  return { executor, calls };
}

/**
 * Builds a fake executor whose `execute` always throws an `Error`. Use it to
 * cover a handler's catch branch (the error path through the executor seam).
 *
 * @param message - The error message the thrown `Error` carries.
 * @returns A fake executor that rejects every call with an `Error`.
 */
export function throwingExecutor(message: string): GraphQLExecutor {
  return {
    execute: async () => {
      throw new Error(message);
    },
  };
}

/**
 * Builds a fake executor that returns canned results in call order (one per
 * `execute` call) and records every call. A result that is an `Error` is thrown
 * instead of returned, so a multi-call handler can be exercised through both the
 * read and the mutate call (e.g. read succeeds, then the mutation throws).
 *
 * @param results - Canned results (or `Error`s to throw), consumed in order.
 * @returns The fake executor and the array of recorded calls.
 */
export function sequencedExecutor(results: unknown[]): {
  executor: GraphQLExecutor;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  let index = 0;
  const executor: GraphQLExecutor = {
    execute: async (document, variables) => {
      calls.push({ document, variables });
      const result = results[index];
      index += 1;
      if (result instanceof Error) {
        throw result;
      }
      return result as never;
    },
  };
  return { executor, calls };
}

/** A single recorded `execute` invocation on a fake shell executor. */
export interface RecordedShellCall {
  command: string;
  timeoutMs: number;
}

/**
 * Builds a fake shell executor that records every call and returns a canned
 * result. Use it to assert the exact command a tool built (quoting included)
 * and that gates short-circuit before any command runs.
 *
 * @param result - The `ShellResult` every `execute` call resolves to.
 * @returns The fake executor and the array of recorded calls.
 */
export function recordingShell(result: ShellResult): {
  shell: ShellExecutor;
  calls: RecordedShellCall[];
} {
  const calls: RecordedShellCall[] = [];
  const shell: ShellExecutor = {
    execute: async (command, timeoutMs) => {
      calls.push({ command, timeoutMs });
      return result;
    },
  };
  return { shell, calls };
}

/**
 * Builds a fake shell executor whose `execute` always throws an `Error`. Use
 * it to cover a handler's catch branch (connection/auth/timeout failures).
 *
 * @param message - The error message the thrown `Error` carries.
 * @returns A fake executor that rejects every call.
 */
export function throwingShell(message: string): ShellExecutor {
  return {
    execute: async () => {
      throw new Error(message);
    },
  };
}

/**
 * Builds a fake shell executor that returns (or throws) each result in
 * order — for tools that run several commands (probe, then work).
 *
 * @param results - One entry per expected `execute` call; an `Error` throws.
 * @returns The fake executor and the array of recorded calls.
 */
export function sequencedShell(results: Array<ShellResult | Error>): {
  shell: ShellExecutor;
  calls: RecordedShellCall[];
} {
  const calls: RecordedShellCall[] = [];
  let index = 0;
  const shell: ShellExecutor = {
    execute: async (command, timeoutMs) => {
      calls.push({ command, timeoutMs });
      const result = results[index];
      index += 1;
      if (result instanceof Error) {
        throw result;
      }
      return result;
    },
  };
  return { shell, calls };
}
