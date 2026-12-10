import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { answerHealthCheck, HEALTH_CHECK_PATH } from "./health-check.js";

function requestWithMethod(method: string | undefined): IncomingMessage {
  return { method, url: HEALTH_CHECK_PATH } as unknown as IncomingMessage;
}

function recordingResponse() {
  const calls: {
    status: number;
    headers: Record<string, unknown>;
    endedWith: unknown[];
  } = { status: 0, headers: {}, endedWith: [] };
  const response = {
    writeHead(status: number, headers: Record<string, unknown> = {}) {
      calls.status = status;
      calls.headers = headers;
      return this;
    },
    end(...args: unknown[]) {
      calls.endedWith = args;
    },
  };
  return { response: response as unknown as ServerResponse, calls };
}

describe("answerHealthCheck", () => {
  it("answers GET with an ok status as uncached JSON", () => {
    const { response, calls } = recordingResponse();

    answerHealthCheck(requestWithMethod("GET"), response);

    expect(calls.status).toBe(200);
    expect(calls.headers["content-type"]).toBe("application/json");
    expect(calls.headers["cache-control"]).toBe("no-store");
    expect(Object.keys(calls.headers).sort()).toEqual([
      "cache-control",
      "content-length",
      "content-type",
    ]);
    expect(calls.endedWith).toHaveLength(1);
    expect(JSON.parse(String(calls.endedWith[0]))).toEqual({ status: "ok" });
  });

  it("states the byte length of the GET body", () => {
    const { response, calls } = recordingResponse();

    answerHealthCheck(requestWithMethod("GET"), response);

    expect(calls.headers["content-length"]).toBe(Buffer.byteLength(String(calls.endedWith[0])));
  });

  it("answers HEAD with the GET headers and no body", () => {
    const get = recordingResponse();
    const head = recordingResponse();

    answerHealthCheck(requestWithMethod("GET"), get.response);
    answerHealthCheck(requestWithMethod("HEAD"), head.response);

    expect(head.calls.status).toBe(200);
    expect(head.calls.headers).toEqual(get.calls.headers);
    expect(head.calls.endedWith).toEqual([]);
  });

  it.each(["POST", "PUT", "DELETE", "OPTIONS", "PATCH", undefined])(
    "answers %s with 405, an Allow header for GET and HEAD, and no body",
    (method) => {
      const { response, calls } = recordingResponse();

      answerHealthCheck(requestWithMethod(method), response);

      expect(calls.status).toBe(405);
      expect(calls.headers).toEqual({ allow: "GET, HEAD" });
      expect(calls.endedWith).toEqual([]);
    },
  );
});
