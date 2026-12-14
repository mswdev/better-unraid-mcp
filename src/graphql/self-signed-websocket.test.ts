import { EventEmitter } from "node:events";
import https, { type RequestOptions } from "node:https";
import { createClient, GRAPHQL_TRANSPORT_WS_PROTOCOL } from "graphql-ws";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, type ClientOptions as WsClientOptions } from "ws";
import {
  SelfSignedWebSocket,
  selfSignedWebSocketFrom,
  webSocketClassFor,
} from "./self-signed-websocket.js";

interface RecordedConstruction {
  address: string;
  protocols: string | string[] | undefined;
  options: WsClientOptions;
}

function recordingWebSocketBase() {
  const constructions: RecordedConstruction[] = [];
  class RecordingWebSocket {
    constructor(
      address: string,
      protocols: string | string[] | undefined,
      options: WsClientOptions,
    ) {
      constructions.push({ address, protocols, options });
    }
  }
  return { Base: RecordingWebSocket, constructions };
}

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

describe("selfSignedWebSocketFrom", () => {
  it("opens each socket at the given address and subprotocol with certificate verification off", () => {
    const { Base, constructions } = recordingWebSocketBase();
    const SelfSigned = selfSignedWebSocketFrom(Base);

    const socket = new SelfSigned("wss://tower.local/graphql", GRAPHQL_TRANSPORT_WS_PROTOCOL);

    expect(socket).toBeInstanceOf(Base);
    expect(constructions).toEqual([
      {
        address: "wss://tower.local/graphql",
        protocols: GRAPHQL_TRANSPORT_WS_PROTOCOL,
        options: { rejectUnauthorized: false },
      },
    ]);
  });
});

describe("SelfSignedWebSocket", () => {
  afterEach(() => {
    Object.assign(https, { request: realHttpsRequest });
  });

  it("asks ws for a TLS request that skips certificate verification", () => {
    const requests = recordHttpsRequests();

    new SelfSignedWebSocket("wss://tower.local/graphql", GRAPHQL_TRANSPORT_WS_PROTOCOL);

    expect(requests).toEqual([
      expect.objectContaining({ host: "tower.local", rejectUnauthorized: false }),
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

describe("webSocketClassFor", () => {
  it("skips certificate verification when self-signed certificates are allowed", () => {
    expect(webSocketClassFor(true)).toBe(SelfSignedWebSocket);
  });

  it("keeps ws's certificate verification when self-signed certificates are not allowed", () => {
    expect(webSocketClassFor(false)).toBe(WebSocket);
  });
});
