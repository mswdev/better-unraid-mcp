import type { Logger } from "pino";

export type AuthFailureKind = "missing" | "invalid";

export interface AuthFailure {
  source: string;
  kind: AuthFailureKind;
  forwardedFor?: string;
}

export type AuthFailureVerdict =
  | { isThrottled: false }
  | { isThrottled: true; retryAfterSeconds: number };

export interface AuthFailureTrackerOptions {
  logger: Logger;
  now: () => number;
}
