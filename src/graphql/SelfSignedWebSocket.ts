import { WebSocket, type ClientOptions as WsClientOptions } from "ws";

const SKIP_CERTIFICATE_VERIFICATION: WsClientOptions = { rejectUnauthorized: false };

export class SelfSignedWebSocket extends WebSocket {
  constructor(address: string, protocols?: string | string[]) {
    super(address, protocols, SKIP_CERTIFICATE_VERIFICATION);
  }
}
