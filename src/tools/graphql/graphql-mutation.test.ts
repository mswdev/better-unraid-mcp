import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import type { GraphQLExecutor } from "../../graphql/client.js";
import {
  attachRequestStateStore,
  type ElicitationChannel,
  type ElicitationOutcome,
  type ElicitationPrompt,
} from "../_shared/confirmation/elicitation.js";
import { RequestStateStore } from "../_shared/confirmation/request-state.js";
import { firstText, recordingExecutor, throwingExecutor } from "../_shared/test-support.js";
import { createGraphqlMutationHandler, registerGraphqlMutation } from "./graphql-mutation.js";

const ARCHIVE_ALL = "mutation { archiveAll { unread { total } } }";
const STOP_ARRAY = "mutation { array { setState(input: { desiredState: STOP }) { state } } }";
const FRAGMENT_MUTATION =
  "mutation { ...ArchivePart } fragment ArchivePart on Mutation { archiveAll { unread { total } } }";

/** Channel fake answering every prompt with one scripted outcome and recording each prompt. */
function recordingChannel(outcome: ElicitationOutcome) {
  const prompts: ElicitationPrompt[] = [];
  const channel: ElicitationChannel = {
    isAvailable: () => true,
    confirm: async (prompt) => {
      prompts.push(prompt);
      return outcome;
    },
  };
  return { channel, prompts };
}

/** Connects a real McpServer + Client over InMemoryTransport so elicitation drives the live gate. */
async function callViaRealClient(options: {
  executor: GraphQLExecutor;
  mutation: string;
  answer: Record<string, string | number | boolean | string[]>;
}) {
  const store = new RequestStateStore();
  const server = new McpServer(
    { name: "test", version: "1.0.0" },
    { requestState: { verify: store.verify } },
  );
  attachRequestStateStore(server, store);
  registerGraphqlMutation(server, options.executor);

  const requiredFields: string[][] = [];
  const client = new Client(
    { name: "test-client", version: "1.0.0" },
    { capabilities: { elicitation: { form: {} } }, versionNegotiation: { mode: "auto" } },
  );
  client.setRequestHandler("elicitation/create", (req) => {
    const params = req.params as { requestedSchema?: { required?: string[] } };
    requiredFields.push(params.requestedSchema?.required ?? []);
    return { action: "accept", content: options.answer };
  });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: "graphql_mutation",
      arguments: { mutation: options.mutation },
    });
    return { result, requiredFields };
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
}

describe("graphql_mutation", () => {
  it("refuses without confirm and never calls the API", async () => {
    const { executor, calls } = recordingExecutor({});
    const handler = createGraphqlMutationHandler(executor);

    const result = await handler({ mutation: ARCHIVE_ALL });

    expect(result.isError).toBe(true);
    expect(firstText(result)).toContain('"confirm": true');
    expect(calls).toHaveLength(0);
  });

  it("runs a confirmed mutation and returns the raw JSON data", async () => {
    const { executor, calls } = recordingExecutor({ archiveAll: { unread: { total: 3 } } });
    const handler = createGraphqlMutationHandler(executor);

    const result = await handler({ mutation: ARCHIVE_ALL, confirm: true });

    expect(result.isError).toBeUndefined();
    expect(JSON.parse(firstText(result))).toEqual({ archiveAll: { unread: { total: 3 } } });
    expect(calls).toHaveLength(1);
  });

  it("passes variables through to the executor", async () => {
    const { executor, calls } = recordingExecutor({ ok: true });
    const handler = createGraphqlMutationHandler(executor);

    await handler({
      mutation:
        "mutation Remove($id: PrefixedID!, $type: NotificationType!) { deleteNotification(id: $id, type: $type) { unread { total } } }",
      variables: { id: "abc", type: "UNREAD" },
      confirm: true,
    });

    expect(calls[0]?.variables).toEqual({ id: "abc", type: "UNREAD" });
  });

  it("rejects a query operation and points at graphql_query", async () => {
    const { executor, calls } = recordingExecutor({});
    const handler = createGraphqlMutationHandler(executor);

    const result = await handler({ mutation: "query { online }", confirm: true });

    expect(result.isError).toBe(true);
    expect(firstText(result)).toContain("graphql_query");
    expect(calls).toHaveLength(0);
  });

  it("reports a syntax error readably without calling the API", async () => {
    const { executor, calls } = recordingExecutor({});
    const handler = createGraphqlMutationHandler(executor);

    const result = await handler({ mutation: "mutation {", confirm: true });

    expect(result.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("maps executor failures to a tool error", async () => {
    const handler = createGraphqlMutationHandler(throwingExecutor("FORBIDDEN"));

    const result = await handler({ mutation: ARCHIVE_ALL, confirm: true });

    expect(result.isError).toBe(true);
    expect(firstText(result)).toContain("FORBIDDEN");
  });
});

describe("graphql_mutation risk gate", () => {
  it("refuses a dangerous mutation without acknowledge_risk and never calls the API", async () => {
    const { executor, calls } = recordingExecutor({});
    const handler = createGraphqlMutationHandler(executor);

    const result = await handler({ mutation: STOP_ARRAY, confirm: true });

    expect(result.isError).toBe(true);
    expect(firstText(result)).toContain('"acknowledge_risk": true');
    expect(firstText(result)).toContain("setState");
    expect(calls).toHaveLength(0);
  });

  it("runs a dangerous mutation when both flags are set", async () => {
    const { executor, calls } = recordingExecutor({ array: { setState: { state: "STOPPED" } } });
    const handler = createGraphqlMutationHandler(executor);

    const result = await handler({ mutation: STOP_ARRAY, confirm: true, acknowledge_risk: true });

    expect(result.isError).toBeUndefined();
    expect(calls).toHaveLength(1);
  });

  it("does not demand acknowledge_risk for benign mutations", async () => {
    const { executor, calls } = recordingExecutor({ archiveAll: { total: 1 } });
    const handler = createGraphqlMutationHandler(executor);

    const result = await handler({ mutation: ARCHIVE_ALL, confirm: true });

    expect(result.isError).toBeUndefined();
    expect(calls).toHaveLength(1);
  });

  it("validates a dry_run without requiring confirm and sends nothing", async () => {
    const { executor, calls } = recordingExecutor({});
    const handler = createGraphqlMutationHandler(executor);

    const result = await handler({ mutation: ARCHIVE_ALL, dry_run: true });

    expect(result.isError).toBeUndefined();
    expect(firstText(result)).toContain("not sent");
    expect(calls).toHaveLength(0);
  });

  it("reports schema validation errors before the confirm gate and sends nothing", async () => {
    const { executor, calls } = recordingExecutor({});
    const handler = createGraphqlMutationHandler(executor);

    const result = await handler({
      mutation: "mutation { archiveEverything { total } }",
      confirm: true,
    });

    expect(result.isError).toBe(true);
    expect(firstText(result)).toContain("validation failed");
    expect(calls).toHaveLength(0);
  });
});

describe("graphql_mutation elicitation", () => {
  it("asks once, with both checkboxes, before running a risky mutation", async () => {
    const { executor, calls } = recordingExecutor({ array: { setState: { state: "STOPPED" } } });
    const { channel, prompts } = recordingChannel("accepted");
    const handler = createGraphqlMutationHandler(executor, channel);

    const result = await handler({ mutation: STOP_ARRAY });

    expect(result.isError).toBeUndefined();
    expect(prompts).toHaveLength(1);
    expect(prompts[0].requireRiskAcknowledgement).toBe(true);
    expect(prompts[0].message).toContain("setState");
    expect(calls).toHaveLength(1);
  });

  it("runs a risky mutation after one prompt with both boxes ticked", async () => {
    const { executor, calls } = recordingExecutor({ array: { setState: { state: "STOPPED" } } });

    const { result, requiredFields } = await callViaRealClient({
      executor,
      mutation: STOP_ARRAY,
      answer: { confirm: true, acknowledge_risk: true },
    });

    expect(result.isError).toBeUndefined();
    expect(requiredFields).toEqual([["confirm", "acknowledge_risk"]]);
    expect(calls).toHaveLength(1);
  });

  it("requires both boxes: a risky prompt answered with confirm alone sends nothing", async () => {
    const { executor, calls } = recordingExecutor({});

    const { result, requiredFields } = await callViaRealClient({
      executor,
      mutation: STOP_ARRAY,
      answer: { confirm: true },
    });

    expect(result.isError).toBe(true);
    expect(firstText(result as never)).toContain("declined");
    expect(requiredFields).toHaveLength(1);
    expect(calls).toHaveLength(0);
  });

  it("changes nothing when the human declines the risky prompt", async () => {
    const { executor, calls } = recordingExecutor({});
    const { channel, prompts } = recordingChannel("declined");
    const handler = createGraphqlMutationHandler(executor, channel);

    const result = await handler({ mutation: STOP_ARRAY, confirm: true });

    expect(result.isError).toBe(true);
    expect(firstText(result)).toBe(
      "The user declined the confirmation prompt. No changes were made.",
    );
    expect(prompts).toHaveLength(1);
    expect(calls).toHaveLength(0);
  });

  it("keeps the one-checkbox prompt for a benign mutation and falls back when root fields use fragments", async () => {
    const { executor, calls } = recordingExecutor({ archiveAll: { unread: { total: 0 } } });
    const { channel, prompts } = recordingChannel("accepted");
    const handler = createGraphqlMutationHandler(executor, channel);

    const result = await handler({ mutation: ARCHIVE_ALL });
    const fragmentResult = await handler({ mutation: FRAGMENT_MUTATION });

    expect(result.isError).toBeUndefined();
    expect(fragmentResult.isError).toBeUndefined();
    expect(prompts).toHaveLength(2);
    expect(prompts[0].requireRiskAcknowledgement).toBe(false);
    expect(prompts[0].message).toContain("archiveAll");
    expect(prompts[1].message).toContain("raw GraphQL mutation against the Unraid API");
    expect(calls).toHaveLength(2);
  });

  it("falls back to the combined risk refusal when the prompt cannot be shown", async () => {
    const { executor, calls } = recordingExecutor({});
    const { channel } = recordingChannel("unavailable");
    const handler = createGraphqlMutationHandler(executor, channel);

    const result = await handler({ mutation: STOP_ARRAY });

    expect(result.isError).toBe(true);
    expect(firstText(result)).toBe(
      'Refusing to run this mutation: it selects setState, which can stop the array, hard-kill a VM, or rewrite the system shutdown configuration. Re-call with both "confirm": true and "acknowledge_risk": true to proceed. No changes were made.',
    );
    expect(calls).toHaveLength(0);
  });
});

describe("graphql_mutation failure messages", () => {
  it("prefixes executor failures with the tool context", async () => {
    const handler = createGraphqlMutationHandler(throwingExecutor("socket hang up"));

    const result = await handler({ mutation: ARCHIVE_ALL, confirm: true });

    expect(result.isError).toBe(true);
    expect(firstText(result)).toBe("GraphQL mutation failed: socket hang up");
  });
});
