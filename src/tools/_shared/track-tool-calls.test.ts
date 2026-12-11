import { Client } from "@modelcontextprotocol/client";
import { type CallToolResult, InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ToolCallTracker } from "../../ToolCallTracker.js";
import { trackToolCalls } from "./track-tool-calls.js";

const SLOW_TOOL_NAME = "slow_tool";
const ECHO_TOOL_NAME = "echo_tool";
const SHUTTING_DOWN_TEXT =
  "Better Unraid MCP is shutting down and is not starting new tool calls; try again once it is running";

function deferred() {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

const PENDING_CHECK_TURNS = 3;

async function waitSeveralTurns(): Promise<void> {
  for (let turn = 0; turn < PENDING_CHECK_TURNS; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function trackedServer(tracker: ToolCallTracker) {
  const started = deferred();
  const release = deferred();
  const handlerRuns: string[] = [];
  const server = new McpServer({ name: "tracked-server", version: "1.0.0" });
  trackToolCalls(server, tracker);
  server.registerTool(SLOW_TOOL_NAME, { description: "Waits for the test." }, async () => {
    handlerRuns.push(SLOW_TOOL_NAME);
    started.resolve();
    await release.promise;
    return { content: [{ type: "text", text: "slow tool finished" }] };
  });
  server.registerTool(
    ECHO_TOOL_NAME,
    { description: "Echoes its input.", inputSchema: z.object({ word: z.string() }) },
    async ({ word }, context) => {
      handlerRuns.push(ECHO_TOOL_NAME);
      return {
        content: [{ type: "text", text: word }],
        structuredContent: { hasContext: context !== undefined },
      };
    },
  );
  return { server, started, release, handlerRuns };
}

async function connectedClient(server: McpServer): Promise<Client> {
  const [clientEnd, serverEnd] = InMemoryTransport.createLinkedPair();
  await server.connect(serverEnd);
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await client.connect(clientEnd);
  return client;
}

function settleWatch(promise: Promise<unknown>) {
  let isSettled = false;
  const watched = promise.then(() => {
    isSettled = true;
  });
  return { watched, isSettled: () => isSettled };
}

describe("trackToolCalls", () => {
  it("keeps draining while a tool call runs and finishes once the call has returned", async () => {
    const tracker = new ToolCallTracker();
    const tracked = trackedServer(tracker);
    const client = await connectedClient(tracked.server);
    const call = client.callTool({ name: SLOW_TOOL_NAME, arguments: {} });
    await tracked.started.promise;

    const drain = settleWatch(tracker.drain());
    await waitSeveralTurns();
    const isDrainedWhileRunning = drain.isSettled();
    tracked.release.resolve();
    const result = await call;
    await drain.watched;

    expect(isDrainedWhileRunning).toBe(false);
    expect(result.content).toEqual([{ type: "text", text: "slow tool finished" }]);
    await client.close();
  });

  it("answers a call made while draining with a tool error and never runs its handler", async () => {
    const tracker = new ToolCallTracker();
    const tracked = trackedServer(tracker);
    const client = await connectedClient(tracked.server);
    await tracker.drain();

    const result = (await client.callTool({
      name: ECHO_TOOL_NAME,
      arguments: { word: "hello" },
    })) as CallToolResult;

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: "text", text: SHUTTING_DOWN_TEXT }]);
    expect(tracked.handlerRuns).toEqual([]);
    await client.close();
  });

  it("passes the arguments, the request context and the result through unchanged", async () => {
    const tracker = new ToolCallTracker();
    const tracked = trackedServer(tracker);
    const client = await connectedClient(tracked.server);

    const result = await client.callTool({ name: ECHO_TOOL_NAME, arguments: { word: "hello" } });

    expect(result.content).toEqual([{ type: "text", text: "hello" }]);
    expect(result.structuredContent).toEqual({ hasContext: true });
    expect(tracked.handlerRuns).toEqual([ECHO_TOOL_NAME]);
    await client.close();
  });
});
