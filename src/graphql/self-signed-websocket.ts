import { WebSocket, type ClientOptions as WsClientOptions } from "ws";

const SKIP_CERTIFICATE_VERIFICATION: WsClientOptions = { rejectUnauthorized: false };

export type WebSocketBase = new (
  address: string,
  protocols: string | string[] | undefined,
  options: WsClientOptions,
) => object;

export function selfSignedWebSocketFrom(Base: WebSocketBase) {
  return class SelfSignedWebSocket extends Base {
    constructor(address: string, protocols?: string | string[]) {
      super(address, protocols, SKIP_CERTIFICATE_VERIFICATION);
    }
  };
}

export const SelfSignedWebSocket = selfSignedWebSocketFrom(WebSocket);

export function webSocketClassFor(allowSelfSigned: boolean): WebSocketBase {
  if (!allowSelfSigned) {
    return WebSocket;
  }
  return SelfSignedWebSocket;
}
