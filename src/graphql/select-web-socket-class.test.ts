import { describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { SelfSignedWebSocket } from "./SelfSignedWebSocket.js";
import { selectWebSocketClass } from "./select-web-socket-class.js";

describe("selectWebSocketClass", () => {
  it("skips certificate verification when self-signed certificates are allowed", () => {
    expect(selectWebSocketClass(true)).toBe(SelfSignedWebSocket);
  });

  it("keeps ws's certificate verification when self-signed certificates are not allowed", () => {
    expect(selectWebSocketClass(false)).toBe(WebSocket);
  });
});
