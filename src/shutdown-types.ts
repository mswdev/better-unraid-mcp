import type { Logger } from "pino";
import type { SHUTDOWN_SIGNALS } from "./shutdown-limits.js";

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
