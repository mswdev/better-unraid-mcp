import { SHUTDOWN_SIGNALS, SHUTDOWN_TIMEOUT_MS } from "./shutdown-limits.js";
import type { GracefulShutdownOptions, ShutdownSignal, ShutdownStep } from "./shutdown-types.js";

const EXIT_CODE_SUCCESS = 0;
const EXIT_CODE_FAILURE = 1;

export class GracefulShutdown {
  private readonly listeners = new Map<ShutdownSignal, () => void>();
  private isShuttingDown = false;
  private hasExited = false;

  constructor(private readonly options: GracefulShutdownOptions) {}

  install(): void {
    for (const signal of SHUTDOWN_SIGNALS) {
      const listener = () => {
        void this.handleSignal(signal);
      };
      this.listeners.set(signal, listener);
      this.options.signals.on(signal, listener);
    }
  }

  private async handleSignal(signal: ShutdownSignal): Promise<void> {
    if (this.isShuttingDown) {
      this.options.logger.warn(`Received ${signal} while shutting down; exiting now`);
      this.exitOnce(EXIT_CODE_FAILURE);
      return;
    }
    this.isShuttingDown = true;
    this.options.logger.info(`Received ${signal}; shutting down`);
    await this.shutDown();
  }

  private async shutDown(): Promise<void> {
    const cancelTimeout = this.options.startTimer(
      () => this.exitAfterTimeout(),
      SHUTDOWN_TIMEOUT_MS,
    );
    const hasClosedEveryStep = await this.closeSteps();
    cancelTimeout();
    this.removeListeners();
    this.exitOnce(hasClosedEveryStep ? EXIT_CODE_SUCCESS : EXIT_CODE_FAILURE);
  }

  private exitAfterTimeout(): void {
    this.options.logger.warn(`Shutdown did not finish within ${SHUTDOWN_TIMEOUT_MS} ms; exiting`);
    this.exitOnce(EXIT_CODE_FAILURE);
  }

  private async closeSteps(): Promise<boolean> {
    let hasClosedEveryStep = true;
    for (const step of this.options.steps) {
      const hasClosed = await this.closeStep(step);
      hasClosedEveryStep = hasClosedEveryStep && hasClosed;
    }
    return hasClosedEveryStep;
  }

  private async closeStep(step: ShutdownStep): Promise<boolean> {
    try {
      await step.close();
      return true;
    } catch (error) {
      this.options.logger.error({ err: error }, `Failed to close the ${step.name} during shutdown`);
      return false;
    }
  }

  private removeListeners(): void {
    for (const [signal, listener] of this.listeners) {
      this.options.signals.off(signal, listener);
    }
    this.listeners.clear();
  }

  private exitOnce(code: number): void {
    if (this.hasExited) {
      return;
    }
    this.hasExited = true;
    this.options.exit(code);
  }
}
