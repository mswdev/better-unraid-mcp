import type { IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";
import { authorizeRequest } from "./authorization.js";

const EXPECTED_TOKEN = "Mixed-Case-Token-0123456789abcdefXYZ";

function requestWithHeaders(headers: Record<string, string>): IncomingMessage {
  return { headers } as unknown as IncomingMessage;
}

describe("authorizeRequest", () => {
  it("authorizes every request when no bearer token is configured", () => {
    const request = requestWithHeaders({ authorization: "Bearer anything" });

    const result = authorizeRequest(request, undefined);

    expect(result).toEqual({ kind: "authorized" });
  });

  it("authorizes the configured bearer token", () => {
    const request = requestWithHeaders({ authorization: `Bearer ${EXPECTED_TOKEN}` });

    const result = authorizeRequest(request, EXPECTED_TOKEN);

    expect(result).toEqual({ kind: "authorized" });
  });

  it.each([`bearer ${EXPECTED_TOKEN}`, `BEARER ${EXPECTED_TOKEN}`])(
    "authorizes the configured token whatever the letter case of the scheme: %j",
    (authorization) => {
      const request = requestWithHeaders({ authorization });

      const result = authorizeRequest(request, EXPECTED_TOKEN);

      expect(result).toEqual({ kind: "authorized" });
    },
  );

  it("reports a missing credential when there is no Authorization header", () => {
    const request = requestWithHeaders({});

    const result = authorizeRequest(request, EXPECTED_TOKEN);

    expect(result).toEqual({ kind: "missing" });
  });

  it("reports a missing credential when the request carries no headers at all", () => {
    const request = {} as IncomingMessage;

    const result = authorizeRequest(request, EXPECTED_TOKEN);

    expect(result).toEqual({ kind: "missing" });
  });

  it.each([
    "Bearer wrong-token",
    `Basic ${EXPECTED_TOKEN}`,
    "Bearer",
    "",
    EXPECTED_TOKEN,
    `Bearer ${EXPECTED_TOKEN.toLowerCase()}`,
    `Bearer ${EXPECTED_TOKEN.toUpperCase()}`,
  ])("reports an invalid credential for the Authorization header %j", (authorization) => {
    const request = requestWithHeaders({ authorization });

    const result = authorizeRequest(request, EXPECTED_TOKEN);

    expect(result).toEqual({ kind: "invalid" });
  });
});
