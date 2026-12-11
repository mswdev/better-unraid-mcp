function waitForNextTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export class ToolCallTracker {
  private runningCalls = 0;
  private isDraining = false;
  private readonly idleWaiters: Array<() => void> = [];

  get isAcceptingCalls(): boolean {
    return !this.isDraining;
  }

  async track<Result>(work: () => Result | Promise<Result>): Promise<Result> {
    this.runningCalls += 1;
    try {
      return await work();
    } finally {
      this.runningCalls -= 1;
      this.wakeIdleWaiters();
    }
  }

  async drain(): Promise<void> {
    this.isDraining = true;
    await this.waitUntilIdle();
    await waitForNextTurn();
  }

  private waitUntilIdle(): Promise<void> {
    if (this.runningCalls === 0) {
      return Promise.resolve();
    }
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  private wakeIdleWaiters(): void {
    if (this.runningCalls > 0) {
      return;
    }
    for (const wake of this.idleWaiters.splice(0)) {
      wake();
    }
  }
}
