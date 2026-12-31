import type { TypedDocumentNode } from "@graphql-typed-document-node/core";
import { parse } from "graphql";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ParityHistoryDocument } from "../types/unraid/graphql.js";
import { UnraidClient } from "./client.js";
import { UnraidApiError } from "./errors.js";
import type { TokenBucket } from "./rate-limit.js";

const PingDoc = parse("query Ping { online }") as unknown as TypedDocumentNode<
  { online: boolean },
  never
>;

const ArchiveDoc = parse(
  "mutation Archive { archiveAll { total } }",
) as unknown as TypedDocumentNode<{ archiveAll: { total: number } }, never>;

const serverError = { ok: false, status: 500, statusText: "Server Error" } as Response;

const okOnline = {
  ok: true,
  status: 200,
  statusText: "OK",
  json: async () => ({ data: { online: true } }),
} as unknown as Response;

function clientWith(body: unknown) {
  return new UnraidClient({
    endpoint: "http://x/graphql",
    apiKey: "k",
    allowSelfSigned: false,
    fetchImpl: async () =>
      ({ ok: true, status: 200, statusText: "OK", json: async () => body }) as Response,
  });
}

describe("UnraidClient.execute", () => {
  it("returns data when the response has no errors", async () => {
    const data = await clientWith({ data: { online: true } }).execute(PingDoc);

    expect(data.online).toBe(true);
  });

  it("throws UnraidApiError when the response contains GraphQL errors", async () => {
    const client = clientWith({ errors: [{ message: "forbidden" }] });

    await expect(client.execute(PingDoc)).rejects.toThrow(UnraidApiError);
  });

  it("throws UnraidApiError when the response data is null", async () => {
    const client = clientWith({ data: null });

    await expect(client.execute(PingDoc)).rejects.toThrow(/no data/);
  });
});

describe("UnraidClient parity history field errors", () => {
  const message = "Int cannot represent non-integer value: NaN";
  const path = ["parityHistory", 1, "errors"];
  const missingCount = { message, path };
  const data = { parityHistory: [{ errors: 0 }, { errors: null }, { errors: null }] };

  it("keeps all checks when only nullable error counts failed to serialize", async () => {
    const errors = [missingCount, { message, path: ["parityHistory", 2, "errors"] }];
    const client = clientWith({ data, errors });

    await expect(client.execute(ParityHistoryDocument)).resolves.toEqual(data);
  });

  it("still rejects a response that also contains a permission failure", async () => {
    const errors = [missingCount, { message: "forbidden", path }];
    const client = clientWith({ data, errors });

    await expect(client.execute(ParityHistoryDocument)).rejects.toThrow("forbidden");
  });

  it("never applies the exception to other documents", async () => {
    const client = clientWith({ data, errors: [missingCount] });

    await expect(client.execute(PingDoc)).rejects.toThrow(UnraidApiError);
  });

  it.each([
    { errorPath: undefined },
    { errorPath: ["parityHistory", 1, "errors", "nested"] },
    { errorPath: ["anotherField", 1, "errors"] },
    { errorPath: ["parityHistory", 1, "duration"] },
    { errorPath: ["parityHistory", "1", "errors"] },
    { errorPath: ["parityHistory", 1.5, "errors"] },
    { errorPath: ["parityHistory", 8, "errors"] },
    { errorPath: ["parityHistory", 0, "errors"] },
  ])("rejects an unmatched path $errorPath", async ({ errorPath }) => {
    const client = clientWith({ data, errors: [{ message, path: errorPath }] });

    await expect(client.execute(ParityHistoryDocument)).rejects.toThrow(UnraidApiError);
  });

  it.each([null, {}, { parityHistory: null }])(
    "requires returned history data (%j)",
    async (payload) => {
      const client = clientWith({ data: payload, errors: [missingCount] });

      await expect(client.execute(ParityHistoryDocument)).rejects.toThrow(UnraidApiError);
    },
  );
});

describe("UnraidClient rate limiting and retry", () => {
  it("retries once after HTTP 429 and succeeds", async () => {
    const responses = [
      { ok: false, status: 429, statusText: "Too Many Requests" } as Response,
      {
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => ({ data: { online: true } }),
      } as unknown as Response,
    ];
    const client = new UnraidClient({
      endpoint: "http://x/graphql",
      apiKey: "k",
      allowSelfSigned: false,
      fetchImpl: async () => responses.shift() as Response,
      sleep: async () => {},
    });

    const data = await client.execute(PingDoc);

    expect(data).toEqual({ online: true });
  });

  it("retries a query after a 500 and succeeds", async () => {
    const responses = [serverError, okOnline];
    const client = new UnraidClient({
      endpoint: "http://x/graphql",
      apiKey: "k",
      allowSelfSigned: false,
      fetchImpl: async () => responses.shift() as Response,
      sleep: async () => {},
    });

    const data = await client.execute(PingDoc);

    expect(data).toEqual({ online: true });
  });

  it("does not retry a mutation after a 500", async () => {
    let callCount = 0;
    const client = new UnraidClient({
      endpoint: "http://x/graphql",
      apiKey: "k",
      allowSelfSigned: false,
      fetchImpl: async () => {
        callCount += 1;
        return serverError;
      },
      sleep: async () => {},
    });

    await expect(client.execute(ArchiveDoc)).rejects.toThrow(/HTTP 500/);
    expect(callCount).toBe(1);
  });

  it("does not retry a query on a GraphQL-level error", async () => {
    let callCount = 0;
    const client = new UnraidClient({
      endpoint: "http://x/graphql",
      apiKey: "k",
      allowSelfSigned: false,
      fetchImpl: async () => {
        callCount += 1;
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          json: async () => ({ errors: [{ message: "forbidden" }] }),
        } as unknown as Response;
      },
      sleep: async () => {},
    });

    await expect(client.execute(PingDoc)).rejects.toThrow(/forbidden/);
    expect(callCount).toBe(1);
  });

  it("bounds query retries at three total attempts", async () => {
    let callCount = 0;
    const client = new UnraidClient({
      endpoint: "http://x/graphql",
      apiKey: "k",
      allowSelfSigned: false,
      fetchImpl: async () => {
        callCount += 1;
        return serverError;
      },
      sleep: async () => {},
    });

    await expect(client.execute(PingDoc)).rejects.toThrow(/HTTP 500/);
    expect(callCount).toBe(3);
  });

  it("acquires a rate-limit token before each request", async () => {
    let acquires = 0;
    const fakeLimiter = {
      acquire: async () => {
        acquires += 1;
      },
    } as unknown as TokenBucket;
    const client = new UnraidClient({
      endpoint: "http://x/graphql",
      apiKey: "k",
      allowSelfSigned: false,
      fetchImpl: async () =>
        ({
          ok: true,
          status: 200,
          statusText: "OK",
          json: async () => ({ data: {} }),
        }) as unknown as Response,
      rateLimiter: fakeLimiter,
    });

    await client.execute(PingDoc);

    expect(acquires).toBe(1);
  });
});

describe("UnraidClient transport failures", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("retries a query after a transport error and succeeds", async () => {
    let callCount = 0;
    const client = new UnraidClient({
      endpoint: "http://x/graphql",
      apiKey: "k",
      allowSelfSigned: false,
      fetchImpl: async () => {
        callCount += 1;
        if (callCount === 1) {
          throw new Error("ECONNRESET");
        }
        return okOnline;
      },
      sleep: async () => {},
    });

    const data = await client.execute(PingDoc);

    expect(data).toEqual({ online: true });
    expect(callCount).toBe(2);
  });

  it("does not retry a query when the transport rejects with a non-Error value", async () => {
    let callCount = 0;
    const client = new UnraidClient({
      endpoint: "http://x/graphql",
      apiKey: "k",
      allowSelfSigned: false,
      fetchImpl: () => {
        callCount += 1;
        return Promise.reject("opaque failure");
      },
      sleep: async () => {},
    });

    await expect(client.execute(PingDoc)).rejects.toBe("opaque failure");
    expect(callCount).toBe(1);
  });

  it("waits the fixed 429 delay on the default sleep when none is injected", async () => {
    const tooManyRequestsDelayMs = 1_000;
    vi.useFakeTimers();
    const responses = [
      { ok: false, status: 429, statusText: "Too Many Requests" } as Response,
      okOnline,
    ];
    const client = new UnraidClient({
      endpoint: "http://x/graphql",
      apiKey: "k",
      allowSelfSigned: false,
      fetchImpl: async () => responses.shift() as Response,
    });

    const pending = client.execute(PingDoc);
    await vi.advanceTimersByTimeAsync(tooManyRequestsDelayMs - 1);
    const remainingBeforeDelay = responses.length;
    await vi.advanceTimersByTimeAsync(1);

    expect(remainingBeforeDelay).toBe(1);
    await expect(pending).resolves.toEqual({ online: true });
  });
});
