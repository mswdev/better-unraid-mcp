import type { IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";
import { authorizeRequest } from "./authorization.js";

const EXPECTED_TOKEN = "expected-token";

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
    const request = requestWithHeaders({ authorization: "Bearer expected-token" });

    const result = authorizeRequest(request, EXPECTED_TOKEN);

    expect(result).toEqual({ kind: "authorized" });
  });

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

  it.each(["Bearer wrong-token", "Basic expected-token", "Bearer", "", "expected-token"])(
    "reports an invalid credential for the Authorization header %j",
    (authorization) => {
      const request = requestWithHeaders({ authorization });

      const result = authorizeRequest(request, EXPECTED_TOKEN);

      expect(result).toEqual({ kind: "invalid" });
    },
  );
});
