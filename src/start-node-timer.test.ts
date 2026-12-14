import { afterEach, describe, expect, it, vi } from "vitest";
import { SHUTDOWN_TIMEOUT_MS } from "./shutdown-limits.js";
import { startNodeTimer } from "./start-node-timer.js";

describe("startNodeTimer", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("calls back once the delay has passed", () => {
    vi.useFakeTimers();
    const callback = vi.fn();
    startNodeTimer(callback, SHUTDOWN_TIMEOUT_MS);

    vi.advanceTimersByTime(SHUTDOWN_TIMEOUT_MS - 1);
    const callsBeforeDelay = callback.mock.calls.length;
    vi.advanceTimersByTime(1);

    expect(callsBeforeDelay).toBe(0);
    expect(callback).toHaveBeenCalledTimes(1);
  });

  it("never calls back once cancelled", () => {
    vi.useFakeTimers();
    const callback = vi.fn();
    const cancel = startNodeTimer(callback, SHUTDOWN_TIMEOUT_MS);

    cancel();
    vi.advanceTimersByTime(SHUTDOWN_TIMEOUT_MS);

    expect(callback).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
