import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";

const BEARER_AUTHORIZATION_PATTERN = /^bearer +(\S.*)$/i;

export type AuthorizationResult =
  | { kind: "authorized" }
  | { kind: "missing" }
  | { kind: "invalid" };

const AUTHORIZED: AuthorizationResult = { kind: "authorized" };
const MISSING: AuthorizationResult = { kind: "missing" };
const INVALID: AuthorizationResult = { kind: "invalid" };

function tokensMatch(provided: string, expected: string): boolean {
  const providedDigest = createHash("sha256").update(provided).digest();
  const expectedDigest = createHash("sha256").update(expected).digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}

export function authorizeRequest(
  request: IncomingMessage,
  expectedToken: string | undefined,
): AuthorizationResult {
  if (expectedToken === undefined) {
    return AUTHORIZED;
  }
  const header = request.headers?.authorization;
  if (header === undefined) {
    return MISSING;
  }
  const provided = BEARER_AUTHORIZATION_PATTERN.exec(header)?.[1];
  if (provided === undefined || !tokensMatch(provided, expectedToken)) {
    return INVALID;
  }
  return AUTHORIZED;
}
