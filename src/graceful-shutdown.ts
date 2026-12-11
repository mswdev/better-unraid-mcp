import type { Logger } from "pino";

export const SHUTDOWN_TIMEOUT_MS = 5_000;
export const SHUTDOWN_SIGNALS = ["SIGTERM", "SIGINT"] as const;

const EXIT_CODE_SUCCESS = 0;
const EXIT_CODE_FAILURE = 1;

export type ShutdownSignal = (typeof SHUTDOWN_SIGNALS)[number];

export interface SignalSource {
  on(signal: ShutdownSignal, listener: () => void): unknown;
  off(signal: ShutdownSignal, listener: () => void): unknown;
}

export type StartTimer = (callback: () => void, delayMs: number) => () => void;

export interface ShutdownStep {
  name: string;
  close(): void | Promise<void>;
}

export interface GracefulShutdownOptions {
  signals: SignalSource;
  exit: (code: number) => void;
  startTimer: StartTimer;
  steps: readonly ShutdownStep[];
  logger: Logger;
}

export function startNodeTimer(callback: () => void, delayMs: number): () => void {
  const timer = setTimeout(callback, delayMs);
  return () => clearTimeout(timer);
}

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
