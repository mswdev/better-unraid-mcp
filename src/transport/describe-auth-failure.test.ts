import type { IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";
import { describeAuthFailure } from "./describe-auth-failure.js";

describe("describeAuthFailure", () => {
  it("keys the failure on the socket address and keeps the raw forwarded-for value", () => {
    const request = {
      headers: { "x-forwarded-for": "203.0.113.9" },
      socket: { remoteAddress: "192.168.1.20" },
    } as unknown as IncomingMessage;

    const described = describeAuthFailure(request, "invalid");

    expect(described).toEqual({
      source: "192.168.1.20",
      kind: "invalid",
      forwardedFor: "203.0.113.9",
    });
  });

  it("uses a placeholder source when the socket address is unknown", () => {
    const request = { headers: {}, socket: {} } as unknown as IncomingMessage;

    const described = describeAuthFailure(request, "missing");

    expect(described).toEqual({ source: "unknown", kind: "missing" });
  });

  it("uses a placeholder source for a request without socket or headers", () => {
    const request = {} as IncomingMessage;

    const described = describeAuthFailure(request, "missing");

    expect(described).toEqual({ source: "unknown", kind: "missing" });
  });
});
