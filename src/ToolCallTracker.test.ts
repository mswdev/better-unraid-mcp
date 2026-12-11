import { describe, expect, it } from "vitest";
import { ToolCallTracker } from "./ToolCallTracker.js";

function deferred<T = void>() {
  let resolve: (value: T) => void = () => {};
  let reject: (reason: Error) => void = () => {};
  const promise = new Promise<T>((settle, fail) => {
    resolve = settle;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function settleWatch(promise: Promise<unknown>) {
  let isSettled = false;
  const watched = promise.then(
    () => {
      isSettled = true;
    },
    () => {
      isSettled = true;
    },
  );
  return { watched, isSettled: () => isSettled };
}

const MICROTASK_ROUNDS = 20;
const PENDING_CHECK_TURNS = 3;

function nextMacrotask(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function waitSeveralTurns(): Promise<void> {
  for (let turn = 0; turn < PENDING_CHECK_TURNS; turn += 1) {
    await nextMacrotask();
  }
}

async function flushMicrotasks(): Promise<void> {
  for (let round = 0; round < MICROTASK_ROUNDS; round += 1) {
    await Promise.resolve();
  }
}

describe("ToolCallTracker", () => {
  it("drains at once when no call is running", async () => {
    const tracker = new ToolCallTracker();

    const drain = settleWatch(tracker.drain());
    await waitSeveralTurns();

    expect(drain.isSettled()).toBe(true);
  });

  it("keeps draining while a tracked call runs and finishes once it settles", async () => {
    const tracker = new ToolCallTracker();
    const work = deferred();
    const call = tracker.track(() => work.promise);

    const drain = settleWatch(tracker.drain());
    await waitSeveralTurns();
    const isSettledWhileRunning = drain.isSettled();
    work.resolve();
    await call;
    await drain.watched;

    expect(isSettledWhileRunning).toBe(false);
    expect(drain.isSettled()).toBe(true);
  });

  it("waits for every running call before it finishes draining", async () => {
    const tracker = new ToolCallTracker();
    const first = deferred();
    const second = deferred();
    const calls = [tracker.track(() => first.promise), tracker.track(() => second.promise)];

    const drain = settleWatch(tracker.drain());
    first.resolve();
    await waitSeveralTurns();
    const isSettledWithOneRunning = drain.isSettled();
    second.resolve();
    await Promise.all(calls);
    await drain.watched;

    expect(isSettledWithOneRunning).toBe(false);
    expect(drain.isSettled()).toBe(true);
  });

  it("finishes draining only on a later turn than the last call, so its result is sent first", async () => {
    const tracker = new ToolCallTracker();
    const work = deferred();
    const call = tracker.track(() => work.promise);
    const drain = settleWatch(tracker.drain());

    work.resolve();
    await call;
    await flushMicrotasks();
    const isSettledInSameTurn = drain.isSettled();
    await nextMacrotask();
    await drain.watched;

    expect(isSettledInSameTurn).toBe(false);
    expect(drain.isSettled()).toBe(true);
  });

  it("stops counting a call that throws and passes the error on", async () => {
    const tracker = new ToolCallTracker();
    const failure = new Error("tool failed");
    const work = deferred();
    const call = tracker.track(() => work.promise);
    const drain = settleWatch(tracker.drain());

    work.reject(failure);

    await expect(call).rejects.toBe(failure);
    await drain.watched;
    expect(drain.isSettled()).toBe(true);
  });

  it("accepts calls until draining starts", () => {
    const tracker = new ToolCallTracker();
    const isAcceptingBeforeDrain = tracker.isAcceptingCalls;

    void tracker.drain();

    expect(isAcceptingBeforeDrain).toBe(true);
    expect(tracker.isAcceptingCalls).toBe(false);
  });

  it("returns the result of the tracked work", async () => {
    const tracker = new ToolCallTracker();

    const result = await tracker.track(async () => "tool result");

    expect(result).toBe("tool result");
  });
});
