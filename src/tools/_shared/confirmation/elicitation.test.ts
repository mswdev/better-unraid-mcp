import {
  type CallToolResult,
  CLIENT_CAPABILITIES_META_KEY,
  type InputRequiredResult,
  isInputRequiredResult,
  type McpServer,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { firstText } from "../test-support.js";
import {
  attachRequestStateStore,
  createElicitationChannel,
  ELICITATION_TIMEOUT_MS,
} from "./elicitation.js";
import { RequestStateStore } from "./request-state.js";

function fakeMcpServer(capabilities?: Record<string, unknown>) {
  return {
    server: {
      getClientCapabilities: () => capabilities,
    },
  } as unknown as McpServer;
}

function makeExtra(
  options: {
    metaCapabilities?: unknown;
    inputResponses?: Record<string, unknown>;
    requestStateValue?: unknown;
    method?: string;
  } = {},
): ServerContext {
  const envelope =
    options.metaCapabilities !== undefined
      ? { [CLIENT_CAPABILITIES_META_KEY]: options.metaCapabilities }
      : undefined;
  return {
    mcpReq: {
      method: options.method ?? "tools/call",
      envelope,
      inputResponses: options.inputResponses,
      requestState: () => options.requestStateValue,
    },
  } as unknown as ServerContext;
}

describe("createElicitationChannel availability", () => {
  it("exports a 5-minute interactive elicitation timeout", () => {
    expect(ELICITATION_TIMEOUT_MS).toBe(300_000);
  });

  it("is available when legacy client declares bare or form elicitation", () => {
    expect(createElicitationChannel(fakeMcpServer({ elicitation: {} })).isAvailable()).toBe(true);
    expect(
      createElicitationChannel(fakeMcpServer({ elicitation: { form: {} } })).isAvailable(),
    ).toBe(true);
  });

  it("prefers modern _meta client capabilities over legacy getClientCapabilities", () => {
    const channel = createElicitationChannel(fakeMcpServer({}));

    expect(
      channel.isAvailable(makeExtra({ metaCapabilities: { elicitation: { form: {} } } })),
    ).toBe(true);
    expect(channel.isAvailable(makeExtra({ metaCapabilities: { elicitation: { url: {} } } }))).toBe(
      false,
    );
    expect(channel.isAvailable(makeExtra({ metaCapabilities: { elicitation: "invalid" } }))).toBe(
      false,
    );
    expect(channel.isAvailable(makeExtra({ metaCapabilities: null }))).toBe(false);
  });

  it("is unavailable without elicitation or with URL-only elicitation", () => {
    expect(createElicitationChannel(fakeMcpServer({})).isAvailable()).toBe(false);
    expect(createElicitationChannel(fakeMcpServer(undefined)).isAvailable()).toBe(false);
    expect(
      createElicitationChannel(fakeMcpServer({ elicitation: { url: {} } })).isAvailable(),
    ).toBe(false);
  });
});

describe("createElicitationChannel confirm", () => {
  const toolContext = { toolName: "array_action", args: { action: "stop" } };

  it("returns unavailable when form elicitation is not supported", async () => {
    const channel = createElicitationChannel(fakeMcpServer({}));

    const outcome = await channel.confirm({
      message: "Stop the array?",
      requireRiskAcknowledgement: false,
      context: toolContext,
    });

    expect(outcome).toBe("unavailable");
  });

  it("issues an input_required prompt with a single-use requestState on round 1", async () => {
    const server = fakeMcpServer();
    const store = new RequestStateStore();
    attachRequestStateStore(server, store);
    const channel = createElicitationChannel(server);
    const extra = makeExtra({ metaCapabilities: { elicitation: { form: {} } } });

    const outcome = await channel.confirm({
      message: "Stop the array?",
      requireRiskAcknowledgement: false,
      context: { ...toolContext, extra },
    });

    expect(isInputRequiredResult(outcome)).toBe(true);
    const pending = outcome as InputRequiredResult;
    expect(pending.requestState).toEqual(expect.any(String));
    const embedded = pending.inputRequests?.confirm as {
      method: string;
      params: { message: string; requestedSchema: { required?: string[] } };
    };
    expect(embedded.method).toBe("elicitation/create");
    expect(embedded.params.message).toBe("Stop the array?");
    expect(embedded.params.requestedSchema.required).toEqual(["confirm"]);
  });

  it("builds input_required without explicit context using fallback tool metadata", async () => {
    const server = fakeMcpServer({ elicitation: {} });
    const channel = createElicitationChannel(server);

    const outcome = await channel.confirm({
      message: "Proceed?",
      requireRiskAcknowledgement: true,
    });

    expect(isInputRequiredResult(outcome)).toBe(true);
    const embedded = (outcome as InputRequiredResult).inputRequests?.confirm as {
      params: { requestedSchema: { required?: string[] } };
    };
    expect(embedded.params.requestedSchema.required).toEqual(["confirm", "acknowledge_risk"]);
  });

  it("accepts re-entry with pre-verified requestState matching tool and args", async () => {
    const server = fakeMcpServer({ elicitation: {} });
    const store = new RequestStateStore();
    attachRequestStateStore(server, store);
    const channel = createElicitationChannel(server);
    const round1Extra = makeExtra();

    const round1 = (await channel.confirm({
      message: "Stop?",
      requireRiskAcknowledgement: true,
      context: { ...toolContext, extra: round1Extra },
    })) as InputRequiredResult;
    const verified = await store.verify(round1.requestState as string, round1Extra);

    const round2 = await channel.confirm({
      message: "Stop?",
      requireRiskAcknowledgement: true,
      context: {
        ...toolContext,
        extra: makeExtra({
          inputResponses: {
            confirm: { action: "accept", content: { confirm: true, acknowledge_risk: true } },
          },
          requestStateValue: verified,
        }),
      },
    });

    expect(round2).toBe("accepted");
  });

  it("accepts re-entry with a raw signed requestState string and rejects tampered strings", async () => {
    const server = fakeMcpServer({ elicitation: {} });
    const store = new RequestStateStore();
    attachRequestStateStore(server, store);
    const channel = createElicitationChannel(server);

    const round1 = (await channel.confirm({
      message: "Stop?",
      requireRiskAcknowledgement: false,
    })) as InputRequiredResult;

    const acceptedWithoutContext = await channel.confirm({
      message: "Stop?",
      requireRiskAcknowledgement: false,
      context: {
        toolName: "unknown",
        args: {},
        extra: makeExtra({
          inputResponses: { confirm: { action: "accept", content: { confirm: true } } },
          requestStateValue: round1.requestState,
        }),
      },
    });
    expect(acceptedWithoutContext).toBe("accepted");

    const invalidTokenOutcome = await channel.confirm({
      message: "Stop?",
      requireRiskAcknowledgement: false,
      context: {
        ...toolContext,
        extra: makeExtra({
          inputResponses: { confirm: { action: "accept", content: { confirm: true } } },
          requestStateValue: "v1.invalid.token",
        }),
      },
    });
    expect((invalidTokenOutcome as CallToolResult).isError).toBe(true);
    expect(firstText(invalidTokenOutcome as CallToolResult)).toContain(
      "Confirmation state missing",
    );
  });

  it("rejects missing requestState or wrong-tool/wrong-args replay without proceeding", async () => {
    const server = fakeMcpServer({ elicitation: {} });
    const store = new RequestStateStore();
    attachRequestStateStore(server, store);
    const channel = createElicitationChannel(server);

    const forgedNoState = await channel.confirm({
      message: "Stop?",
      requireRiskAcknowledgement: false,
      context: {
        ...toolContext,
        extra: makeExtra({
          inputResponses: { confirm: { action: "accept", content: { confirm: true } } },
        }),
      },
    });
    expect((forgedNoState as CallToolResult).isError).toBe(true);

    const round1 = (await channel.confirm({
      message: "Stop?",
      requireRiskAcknowledgement: false,
      context: { toolName: "docker_container_action", args: { name: "plex" }, extra: makeExtra() },
    })) as InputRequiredResult;
    const verified = await store.verify(round1.requestState as string, makeExtra());

    const wrongTarget = await channel.confirm({
      message: "Stop?",
      requireRiskAcknowledgement: false,
      context: {
        toolName: "docker_container_action",
        args: { name: "postgres" },
        extra: makeExtra({
          inputResponses: { confirm: { action: "accept", content: { confirm: true } } },
          requestStateValue: verified,
        }),
      },
    });
    expect((wrongTarget as CallToolResult).isError).toBe(true);
  });

  it("declines on decline/cancel, non-elicit kind, or false/incomplete confirmation fields", async () => {
    const channel = createElicitationChannel(fakeMcpServer({ elicitation: {} }));

    for (const inputResponses of [
      { confirm: { action: "decline" } },
      { confirm: { action: "cancel" } },
      { confirm: { roots: [] } },
      { confirm: { action: "accept", content: { confirm: false, acknowledge_risk: true } } },
      { confirm: { action: "accept", content: { confirm: true, acknowledge_risk: false } } },
      { confirm: { action: "accept", content: { wrong: true } } },
    ]) {
      const outcome = await channel.confirm({
        message: "Reboot?",
        requireRiskAcknowledgement: true,
        context: { ...toolContext, extra: makeExtra({ inputResponses }) },
      });
      expect(outcome).toBe("declined");
    }
  });
});
