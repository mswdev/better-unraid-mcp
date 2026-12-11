import type { IncomingMessage } from "node:http";
import type { Logger } from "pino";

export const AUTH_FAILURE_WINDOW_MS = 60_000;
export const AUTH_FAILURE_SWEEP_INTERVAL_MS = 60_000;
export const MAX_INVALID_CREDENTIALS_PER_WINDOW = 10;
export const MAX_TRACKED_SOURCES = 1024;
export const MAX_LOGGED_FORWARDED_FOR_LENGTH = 256;

const UNKNOWN_SOURCE = "unknown";
const MS_PER_SECOND = 1000;
const MIN_RETRY_AFTER_SECONDS = 1;
const FIRST_FAILURE_MESSAGE = "HTTP authentication failed";
const SUMMARY_MESSAGE = "HTTP authentication failures in the last window";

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

interface FailureWindow {
  source: string;
  startedAt: number;
  missing: number;
  invalid: number;
  throttled: number;
}

const NOT_THROTTLED: AuthFailureVerdict = { isThrottled: false };

export function describeAuthFailure(request: IncomingMessage, kind: AuthFailureKind): AuthFailure {
  const forwardedFor = request.headers?.["x-forwarded-for"];
  return {
    source: request.socket?.remoteAddress ?? UNKNOWN_SOURCE,
    kind,
    forwardedFor: typeof forwardedFor === "string" ? forwardedFor : undefined,
  };
}

function pickEarlierStarted(first: FailureWindow, second: FailureWindow): FailureWindow {
  return second.startedAt < first.startedAt ? second : first;
}

export class AuthFailureTracker {
  private readonly windows = new Map<string, FailureWindow>();

  constructor(private readonly options: AuthFailureTrackerOptions) {}

  record(failure: AuthFailure): AuthFailureVerdict {
    const window = this.getCurrentWindowFor(failure);
    if (failure.kind === "missing") {
      window.missing += 1;
      return NOT_THROTTLED;
    }
    if (window.invalid < MAX_INVALID_CREDENTIALS_PER_WINDOW) {
      window.invalid += 1;
      return NOT_THROTTLED;
    }
    window.throttled += 1;
    return { isThrottled: true, retryAfterSeconds: this.countSecondsLeftIn(window) };
  }

  sweep(): void {
    for (const window of this.windows.values()) {
      if (this.hasEnded(window)) {
        this.close(window);
      }
    }
  }

  private getCurrentWindowFor(failure: AuthFailure): FailureWindow {
    const existing = this.windows.get(failure.source);
    if (existing && !this.hasEnded(existing)) {
      return existing;
    }
    if (existing) {
      this.close(existing);
    }
    return this.open(failure);
  }

  private open(failure: AuthFailure): FailureWindow {
    if (this.windows.size >= MAX_TRACKED_SOURCES) {
      this.close(this.findEarliestStartedWindow());
    }
    const window: FailureWindow = {
      source: failure.source,
      startedAt: this.options.now(),
      missing: 0,
      invalid: 0,
      throttled: 0,
    };
    this.windows.set(failure.source, window);
    this.logFirstFailure(failure);
    return window;
  }

  private close(window: FailureWindow): void {
    this.windows.delete(window.source);
    const { source, missing, invalid, throttled } = window;
    this.options.logger.warn(
      {
        source,
        missing,
        invalid,
        throttled,
        windowSeconds: AUTH_FAILURE_WINDOW_MS / MS_PER_SECOND,
      },
      SUMMARY_MESSAGE,
    );
  }

  private logFirstFailure(failure: AuthFailure): void {
    this.options.logger.warn(
      {
        source: failure.source,
        kind: `${failure.kind} credential`,
        unverifiedClientForwardedFor: failure.forwardedFor?.slice(
          0,
          MAX_LOGGED_FORWARDED_FOR_LENGTH,
        ),
      },
      FIRST_FAILURE_MESSAGE,
    );
  }

  private findEarliestStartedWindow(): FailureWindow {
    return [...this.windows.values()].reduce(pickEarlierStarted);
  }

  private hasEnded(window: FailureWindow): boolean {
    return this.options.now() - window.startedAt >= AUTH_FAILURE_WINDOW_MS;
  }

  private countSecondsLeftIn(window: FailureWindow): number {
    const remainingMs = window.startedAt + AUTH_FAILURE_WINDOW_MS - this.options.now();
    return Math.max(MIN_RETRY_AFTER_SECONDS, Math.ceil(remainingMs / MS_PER_SECOND));
  }
}
