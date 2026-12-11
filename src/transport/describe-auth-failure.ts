import type { IncomingMessage } from "node:http";
import type { AuthFailure, AuthFailureKind } from "./auth-failure-types.js";

const UNKNOWN_SOURCE = "unknown";

export function describeAuthFailure(request: IncomingMessage, kind: AuthFailureKind): AuthFailure {
  const forwardedFor = request.headers?.["x-forwarded-for"];
  return {
    source: request.socket?.remoteAddress ?? UNKNOWN_SOURCE,
    kind,
    forwardedFor: typeof forwardedFor === "string" ? forwardedFor : undefined,
  };
}
