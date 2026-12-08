import type { ServerContext } from "@modelcontextprotocol/server";
import { createRequestStateCodec } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { computeArgsDigest, RequestStateStore } from "./request-state.js";

const TEST_KEY = "0123456789abcdef0123456789abcdef";

function makeContext(overrides: { method?: string; clientId?: string } = {}): ServerContext {
  return {
    mcpReq: { method: overrides.method ?? "tools/call" },
    ...(overrides.clientId !== undefined
      ? { http: { authInfo: { clientId: overrides.clientId } } }
      : {}),
  } as unknown as ServerContext;
}

describe("computeArgsDigest", () => {
  it("ignores confirm and acknowledge_risk flags and object key order", () => {
    const first = computeArgsDigest({
      b: 2,
      a: { nested: [1, { x: true, y: undefined }] },
      confirm: false,
      extra: undefined,
    });
    const second = computeArgsDigest({
      a: { nested: [1, { x: true }] },
      b: 2,
      confirm: true,
      acknowledge_risk: true,
    });

    expect(first).toBe(second);
  });

  it("changes when target arguments change", () => {
    const first = computeArgsDigest({ id: "plex", action: "stop" });
    const second = computeArgsDigest({ id: "sonarr", action: "stop" });

    expect(first).not.toBe(second);
  });
});

describe("RequestStateStore", () => {
  it("mints and verifies a single-use token bound to tool, args, and context", async () => {
    const store = new RequestStateStore({ key: TEST_KEY });
    const ctx = makeContext({ clientId: "client-a" });
    const args = { name: "plex", confirm: false };

    const token = await store.mint({ toolName: "docker_container_action", args, ctx });
    const payload = await store.verify(token, ctx);

    expect(
      store.isMatchingPayload(payload, {
        toolName: "docker_container_action",
        args: { name: "plex" },
      }),
    ).toBe(true);
    expect(
      store.isMatchingPayload(payload, {
        toolName: "docker_container_remove",
        args: { name: "plex" },
      }),
    ).toBe(false);
    expect(
      store.isMatchingPayload(payload, {
        toolName: "docker_container_action",
        args: { name: "other" },
      }),
    ).toBe(false);
    expect(store.isMatchingPayload(null, { toolName: "docker_container_action", args })).toBe(
      false,
    );
  });

  it("supports minting without an explicit ctx", async () => {
    const store = new RequestStateStore();
    const token = await store.mint({ toolName: "array_action", args: { action: "stop" } });

    const payload = await store.verify(token, makeContext());
    expect(payload.toolName).toBe("array_action");
  });

  it("rejects replay of an already verified token and prunes only expired nonces", async () => {
    let clock = 1_000_000;
    const store = new RequestStateStore({ key: TEST_KEY, ttlSeconds: 10, now: () => clock });
    const ctx = makeContext();

    const firstToken = await store.mint({
      toolName: "docker_container_action",
      args: { name: "plex" },
      ctx,
    });
    await expect(store.verify(firstToken, ctx)).resolves.toMatchObject({
      toolName: "docker_container_action",
    });
    await expect(store.verify(firstToken, ctx)).rejects.toThrow("replayed");

    clock += 5_000;
    const midToken = await store.mint({
      toolName: "docker_container_action",
      args: { name: "sonarr" },
      ctx,
    });
    await expect(store.verify(midToken, ctx)).resolves.toMatchObject({
      toolName: "docker_container_action",
    });

    clock += 6_000;
    const thirdToken = await store.mint({
      toolName: "docker_container_action",
      args: { name: "plex" },
      ctx,
    });
    await expect(store.verify(thirdToken, ctx)).resolves.toMatchObject({
      toolName: "docker_container_action",
    });
    await expect(store.verify(midToken, ctx)).rejects.toThrow("replayed");
  });

  it("rejects expired tokens according to store clock", async () => {
    let clock = 1_000_000;
    const store = new RequestStateStore({ key: TEST_KEY, ttlSeconds: 5, now: () => clock });
    const ctx = makeContext();
    const token = await store.mint({ toolName: "system_power", args: { action: "reboot" }, ctx });

    clock += 5_000;
    await expect(store.verify(token, ctx)).rejects.toThrow("expired");
  });

  it("rejects tampered tokens, context mismatches, and malformed payloads", async () => {
    const store = new RequestStateStore({ key: TEST_KEY });
    const ctxA = makeContext({ clientId: "client-a" });
    const ctxB = makeContext({ clientId: "client-b" });
    const token = await store.mint({
      toolName: "system_power",
      args: { action: "reboot" },
      ctx: ctxA,
    });

    const macIndex = token.lastIndexOf(".") + 1;
    const replacement = token[macIndex] === "A" ? "B" : "A";
    const tamperedToken = `${token.slice(0, macIndex)}${replacement}${token.slice(macIndex + 1)}`;

    await expect(store.verify(tamperedToken, ctxA)).rejects.toThrow("mac");
    await expect(store.verify(token, ctxB)).rejects.toThrow("bind");
    await expect(store.verify(token, {} as ServerContext)).rejects.toThrow("bind");

    const rawCodec = createRequestStateCodec<Record<string, unknown>>({
      key: TEST_KEY,
      bind: () => "tools/call\0client-a",
    });
    const malformedPayloadToken = await rawCodec.mint({ unexpected: true }, ctxA);
    await expect(store.verify(malformedPayloadToken, ctxA)).rejects.toThrow("malformed");
  });
});
