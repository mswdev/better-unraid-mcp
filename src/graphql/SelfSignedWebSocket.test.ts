import { EventEmitter } from "node:events";
import https, { type RequestOptions } from "node:https";
import { createClient, GRAPHQL_TRANSPORT_WS_PROTOCOL } from "graphql-ws";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { SelfSignedWebSocket } from "./SelfSignedWebSocket.js";

class UnsentHttpsRequest extends EventEmitter {
  end(): void {}
}

const realHttpsRequest = https.request;

function recordHttpsRequests(): RequestOptions[] {
  const requests: RequestOptions[] = [];
  const recordingRequest = (options: RequestOptions) => {
    requests.push(options);
    return new UnsentHttpsRequest();
  };
  Object.assign(https, { request: recordingRequest });
  return requests;
}

describe("SelfSignedWebSocket", () => {
  afterEach(() => {
    Object.assign(https, { request: realHttpsRequest });
  });

  it("asks ws for a TLS request at the given address and subprotocol that skips certificate verification", () => {
    const requests = recordHttpsRequests();

    new SelfSignedWebSocket("wss://tower.local/graphql", GRAPHQL_TRANSPORT_WS_PROTOCOL);

    expect(requests).toEqual([
      expect.objectContaining({
        host: "tower.local",
        rejectUnauthorized: false,
        headers: expect.objectContaining({
          "Sec-WebSocket-Protocol": GRAPHQL_TRANSPORT_WS_PROTOCOL,
        }),
      }),
    ]);
  });

  it("extends the ws WebSocket", () => {
    expect(SelfSignedWebSocket.prototype).toBeInstanceOf(WebSocket);
  });

  it("passes graphql-ws's check for a WebSocket implementation", async () => {
    const clientOptions = {
      url: "wss://tower.local/graphql",
      webSocketImpl: SelfSignedWebSocket,
      lazy: true,
    };

    const client = createClient(clientOptions);

    await expect(client.dispose()).resolves.toBeUndefined();
  });
});
