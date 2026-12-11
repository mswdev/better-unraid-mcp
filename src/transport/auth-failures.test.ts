import type { IncomingMessage } from "node:http";
import type { Logger } from "pino";
import { describe, expect, it } from "vitest";
import {
  AUTH_FAILURE_WINDOW_MS,
  type AuthFailure,
  type AuthFailureKind,
  AuthFailureTracker,
  type AuthFailureVerdict,
  describeAuthFailure,
  MAX_INVALID_CREDENTIALS_PER_WINDOW,
  MAX_LOGGED_FORWARDED_FOR_LENGTH,
  MAX_TRACKED_SOURCES,
} from "./auth-failures.js";

const FIRST_FAILURE_MESSAGE = "HTTP authentication failed";
const SUMMARY_MESSAGE = "HTTP authentication failures in the last window";
const SOURCE = "10.0.0.1";
const OTHER_SOURCE = "10.0.0.2";

interface LogLine {
  level: string;
  fields: unknown;
  message: unknown;
}

function recordingLogger() {
  const lines: LogLine[] = [];
  const recordAt = (level: string) => (fields: unknown, message?: unknown) => {
    lines.push({ level, fields, message });
  };
  const logger = {
    debug: recordAt("debug"),
    info: recordAt("info"),
    warn: recordAt("warn"),
    error: recordAt("error"),
  } as unknown as Logger;
  return { logger, lines };
}

function trackerOnClock(clock: { nowMs: number }) {
  const { logger, lines } = recordingLogger();
  const tracker = new AuthFailureTracker({ logger, now: () => clock.nowMs });
  return { tracker, lines };
}

function failure(kind: AuthFailureKind, source = SOURCE): AuthFailure {
  return { source, kind };
}

function recordRepeatedly(
  tracker: AuthFailureTracker,
  attempt: AuthFailure,
  times: number,
): AuthFailureVerdict[] {
  return Array.from({ length: times }, () => tracker.record(attempt));
}

function summaries(lines: LogLine[]): LogLine[] {
  return lines.filter((line) => line.message === SUMMARY_MESSAGE);
}

function firstFailures(lines: LogLine[]): LogLine[] {
  return lines.filter((line) => line.message === FIRST_FAILURE_MESSAGE);
}

describe("AuthFailureTracker record", () => {
  it("answers the first ten invalid credentials from a source without throttling", () => {
    const { tracker } = trackerOnClock({ nowMs: 0 });

    const verdicts = recordRepeatedly(
      tracker,
      failure("invalid"),
      MAX_INVALID_CREDENTIALS_PER_WINDOW,
    );

    expect(MAX_INVALID_CREDENTIALS_PER_WINDOW).toBe(10);
    expect(verdicts).toEqual(Array(10).fill({ isThrottled: false }));
  });

  it("throttles the eleventh invalid credential until the window ends", () => {
    const clock = { nowMs: 0 };
    const { tracker } = trackerOnClock(clock);
    recordRepeatedly(tracker, failure("invalid"), MAX_INVALID_CREDENTIALS_PER_WINDOW);

    clock.nowMs = 1;
    const verdict = tracker.record(failure("invalid"));

    expect(verdict).toEqual({ isThrottled: true, retryAfterSeconds: 60 });
  });

  it("rounds Retry-After up to whole seconds", () => {
    const clock = { nowMs: 0 };
    const { tracker } = trackerOnClock(clock);
    recordRepeatedly(tracker, failure("invalid"), MAX_INVALID_CREDENTIALS_PER_WINDOW);

    clock.nowMs = 30_900;
    const verdict = tracker.record(failure("invalid"));

    expect(verdict).toEqual({ isThrottled: true, retryAfterSeconds: 30 });
  });

  it("asks for at least one second just before the window ends", () => {
    const clock = { nowMs: 0 };
    const { tracker } = trackerOnClock(clock);
    recordRepeatedly(tracker, failure("invalid"), MAX_INVALID_CREDENTIALS_PER_WINDOW);

    clock.nowMs = AUTH_FAILURE_WINDOW_MS - 1;
    const verdict = tracker.record(failure("invalid"));

    expect(verdict).toEqual({ isThrottled: true, retryAfterSeconds: 1 });
  });

  it("still asks for one second when the clock reaches the window end while answering", () => {
    const clock = { nowMs: 0, tickMs: 0 };
    const tickingNow = () => {
      const reading = clock.nowMs;
      clock.nowMs += clock.tickMs;
      return reading;
    };
    const tracker = new AuthFailureTracker({ logger: recordingLogger().logger, now: tickingNow });
    recordRepeatedly(tracker, failure("invalid"), MAX_INVALID_CREDENTIALS_PER_WINDOW);

    clock.nowMs = AUTH_FAILURE_WINDOW_MS - 1;
    clock.tickMs = 1;
    const verdict = tracker.record(failure("invalid"));

    expect(verdict).toEqual({ isThrottled: true, retryAfterSeconds: 1 });
  });

  it("starts a fresh window once sixty seconds have passed", () => {
    const clock = { nowMs: 0 };
    const { tracker } = trackerOnClock(clock);
    recordRepeatedly(tracker, failure("invalid"), MAX_INVALID_CREDENTIALS_PER_WINDOW + 1);

    clock.nowMs = AUTH_FAILURE_WINDOW_MS;
    const verdicts = recordRepeatedly(
      tracker,
      failure("invalid"),
      MAX_INVALID_CREDENTIALS_PER_WINDOW + 1,
    );

    expect(AUTH_FAILURE_WINDOW_MS).toBe(60_000);
    expect(verdicts.slice(0, 10)).toEqual(Array(10).fill({ isThrottled: false }));
    expect(verdicts[10]).toEqual({ isThrottled: true, retryAfterSeconds: 60 });
  });

  it("never throttles a missing credential, even from a throttled source", () => {
    const { tracker } = trackerOnClock({ nowMs: 0 });
    recordRepeatedly(tracker, failure("invalid"), MAX_INVALID_CREDENTIALS_PER_WINDOW + 1);

    const verdicts = recordRepeatedly(tracker, failure("missing"), 3);

    expect(verdicts).toEqual(Array(3).fill({ isThrottled: false }));
  });

  it("does not count missing credentials toward the limit", () => {
    const { tracker } = trackerOnClock({ nowMs: 0 });
    recordRepeatedly(tracker, failure("missing"), 25);

    const verdicts = recordRepeatedly(
      tracker,
      failure("invalid"),
      MAX_INVALID_CREDENTIALS_PER_WINDOW + 1,
    );

    expect(verdicts.slice(0, 10)).toEqual(Array(10).fill({ isThrottled: false }));
    expect(verdicts[10]).toEqual({ isThrottled: true, retryAfterSeconds: 60 });
  });

  it("counts each source on its own", () => {
    const { tracker } = trackerOnClock({ nowMs: 0 });
    recordRepeatedly(tracker, failure("invalid"), MAX_INVALID_CREDENTIALS_PER_WINDOW);

    const otherVerdict = tracker.record(failure("invalid", OTHER_SOURCE));
    const sameVerdict = tracker.record(failure("invalid"));

    expect(otherVerdict).toEqual({ isThrottled: false });
    expect(sameVerdict).toEqual({ isThrottled: true, retryAfterSeconds: 60 });
  });
});

describe("AuthFailureTracker logging", () => {
  it("logs one warn line at once for the first failure, with the source and kind", () => {
    const { tracker, lines } = trackerOnClock({ nowMs: 0 });

    tracker.record(failure("invalid"));

    expect(lines).toEqual([
      {
        level: "warn",
        fields: { source: SOURCE, kind: "invalid credential" },
        message: FIRST_FAILURE_MESSAGE,
      },
    ]);
  });

  it("names a missing credential in the first-failure line", () => {
    const { tracker, lines } = trackerOnClock({ nowMs: 0 });

    tracker.record(failure("missing"));

    expect(lines.map((line) => line.fields)).toEqual([
      { source: SOURCE, kind: "missing credential" },
    ]);
  });

  it("logs a short forwarded-for value whole under an unverified client field", () => {
    const { tracker, lines } = trackerOnClock({ nowMs: 0 });

    tracker.record({ ...failure("invalid"), forwardedFor: "203.0.113.9, 10.0.0.1" });

    expect(lines.map((line) => line.fields)).toEqual([
      {
        source: SOURCE,
        kind: "invalid credential",
        unverifiedClientForwardedFor: "203.0.113.9, 10.0.0.1",
      },
    ]);
  });

  it("truncates a long forwarded-for value to the logged maximum", () => {
    const { tracker, lines } = trackerOnClock({ nowMs: 0 });
    const longValue = "a".repeat(MAX_LOGGED_FORWARDED_FOR_LENGTH + 50);

    tracker.record({ ...failure("invalid"), forwardedFor: longValue });

    expect(MAX_LOGGED_FORWARDED_FOR_LENGTH).toBe(256);
    expect(lines.map((line) => line.fields)).toEqual([
      {
        source: SOURCE,
        kind: "invalid credential",
        unverifiedClientForwardedFor: "a".repeat(MAX_LOGGED_FORWARDED_FOR_LENGTH),
      },
    ]);
  });

  it("only counts later failures from the same source in the same window", () => {
    const { tracker, lines } = trackerOnClock({ nowMs: 0 });

    recordRepeatedly(tracker, failure("missing"), 4);
    recordRepeatedly(tracker, failure("invalid"), MAX_INVALID_CREDENTIALS_PER_WINDOW + 5);

    expect(lines).toHaveLength(1);
  });

  it("logs the ended window's summary before the next window's first-failure line", () => {
    const clock = { nowMs: 0 };
    const { tracker, lines } = trackerOnClock(clock);
    recordRepeatedly(tracker, failure("missing"), 3);
    recordRepeatedly(tracker, failure("invalid"), MAX_INVALID_CREDENTIALS_PER_WINDOW + 2);

    clock.nowMs = AUTH_FAILURE_WINDOW_MS;
    tracker.record(failure("missing"));

    expect(lines).toEqual([
      {
        level: "warn",
        fields: { source: SOURCE, kind: "missing credential" },
        message: FIRST_FAILURE_MESSAGE,
      },
      {
        level: "warn",
        fields: { source: SOURCE, missing: 3, invalid: 10, throttled: 2, windowSeconds: 60 },
        message: SUMMARY_MESSAGE,
      },
      {
        level: "warn",
        fields: { source: SOURCE, kind: "missing credential" },
        message: FIRST_FAILURE_MESSAGE,
      },
    ]);
  });
});

describe("AuthFailureTracker sweep", () => {
  it("summarises and forgets only the windows that have ended", () => {
    const clock = { nowMs: 0 };
    const { tracker, lines } = trackerOnClock(clock);
    tracker.record(failure("invalid"));
    clock.nowMs = 30_000;
    tracker.record(failure("missing", OTHER_SOURCE));

    clock.nowMs = AUTH_FAILURE_WINDOW_MS;
    tracker.sweep();

    expect(summaries(lines).map((line) => line.fields)).toEqual([
      { source: SOURCE, missing: 0, invalid: 1, throttled: 0, windowSeconds: 60 },
    ]);
  });

  it("opens a new window for a source whose window was swept", () => {
    const clock = { nowMs: 0 };
    const { tracker, lines } = trackerOnClock(clock);
    tracker.record(failure("invalid"));
    clock.nowMs = AUTH_FAILURE_WINDOW_MS;
    tracker.sweep();

    tracker.record(failure("invalid"));

    expect(firstFailures(lines)).toHaveLength(2);
    expect(summaries(lines)).toHaveLength(1);
  });

  it("does not summarise a swept window twice", () => {
    const clock = { nowMs: 0 };
    const { tracker, lines } = trackerOnClock(clock);
    tracker.record(failure("invalid"));
    clock.nowMs = AUTH_FAILURE_WINDOW_MS;

    tracker.sweep();
    clock.nowMs += AUTH_FAILURE_WINDOW_MS;
    tracker.sweep();

    expect(summaries(lines)).toHaveLength(1);
  });

  it("leaves a window alone until its full sixty seconds have passed", () => {
    const clock = { nowMs: 0 };
    const { tracker, lines } = trackerOnClock(clock);
    tracker.record(failure("invalid"));

    clock.nowMs = AUTH_FAILURE_WINDOW_MS - 1;
    tracker.sweep();
    tracker.record(failure("invalid"));

    expect(summaries(lines)).toEqual([]);
    expect(firstFailures(lines)).toHaveLength(1);
  });
});

describe("AuthFailureTracker eviction", () => {
  function fillTable(clock: { nowMs: number }, tracker: AuthFailureTracker): void {
    clock.nowMs = 500;
    tracker.record(failure("invalid", "first-inserted"));
    clock.nowMs = 100;
    tracker.record(failure("invalid", "earliest-started"));
    for (let index = 2; index < MAX_TRACKED_SOURCES; index += 1) {
      clock.nowMs = 1_000 + index;
      tracker.record(failure("invalid", `source-${index}`));
    }
  }

  it("summarises and evicts the window that started earliest when the table is full", () => {
    const clock = { nowMs: 0 };
    const { tracker, lines } = trackerOnClock(clock);
    fillTable(clock, tracker);

    clock.nowMs = 2_000;
    tracker.record(failure("invalid", "newcomer"));

    expect(MAX_TRACKED_SOURCES).toBe(1024);
    expect(summaries(lines).map((line) => line.fields)).toEqual([
      { source: "earliest-started", missing: 0, invalid: 1, throttled: 0, windowSeconds: 60 },
    ]);
    expect(firstFailures(lines)).toHaveLength(MAX_TRACKED_SOURCES + 1);
  });

  it("keeps the table at its maximum size by evicting again for the next new source", () => {
    const clock = { nowMs: 0 };
    const { tracker, lines } = trackerOnClock(clock);
    fillTable(clock, tracker);
    clock.nowMs = 2_000;
    tracker.record(failure("invalid", "newcomer"));

    tracker.record(failure("invalid", "first-inserted"));
    tracker.record(failure("invalid", "earliest-started"));

    expect(summaries(lines).map((line) => (line.fields as { source: string }).source)).toEqual([
      "earliest-started",
      "first-inserted",
    ]);
  });
});

describe("describeAuthFailure", () => {
  it("keys the failure on the socket address and keeps the raw forwarded-for value", () => {
    const request = {
      headers: { "x-forwarded-for": "203.0.113.9" },
      socket: { remoteAddress: "192.168.1.20" },
    } as unknown as IncomingMessage;

    const described = describeAuthFailure(request, "invalid");

    expect(described).toEqual({
      source: "192.168.1.20",
      kind: "invalid",
      forwardedFor: "203.0.113.9",
    });
  });

  it("uses a placeholder source when the socket address is unknown", () => {
    const request = { headers: {}, socket: {} } as unknown as IncomingMessage;

    const described = describeAuthFailure(request, "missing");

    expect(described).toEqual({ source: "unknown", kind: "missing" });
  });

  it("uses a placeholder source for a request without socket or headers", () => {
    const request = {} as IncomingMessage;

    const described = describeAuthFailure(request, "missing");

    expect(described).toEqual({ source: "unknown", kind: "missing" });
  });
});
