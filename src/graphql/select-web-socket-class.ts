import { WebSocket } from "ws";
import { SelfSignedWebSocket } from "./SelfSignedWebSocket.js";

export function selectWebSocketClass(
  allowSelfSigned: boolean,
): typeof WebSocket | typeof SelfSignedWebSocket {
  if (!allowSelfSigned) {
    return WebSocket;
  }
  return SelfSignedWebSocket;
}
