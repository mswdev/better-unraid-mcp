import type { Logger } from "pino";
import { isDoctorInvocation, runDoctorCli } from "./cli/doctor.js";
import { type Env, loadEnv } from "./config/env.js";
import { GracefulShutdown } from "./GracefulShutdown.js";
import { UnraidClient } from "./graphql/client.js";
import { LiveSnapshotStore } from "./graphql/live-store.js";
import { MetricsHistoryRecorder } from "./graphql/metrics-history.js";
import { CachingExecutor } from "./graphql/snapshot-cache.js";
import { SubscriptionFeed } from "./graphql/subscription-feed.js";
import { createLogger } from "./logging.js";
import { LiveResourceHub } from "./resources/live-resources.js";
import { loadSchemaVersion } from "./resources/schema-sdl.js";
import { buildServer } from "./server.js";
import { SshShellExecutor } from "./shell/executor.js";
import { buildShutdownSteps } from "./shutdown-steps.js";
import { startNodeTimer } from "./start-node-timer.js";
import { ToolCallTracker } from "./ToolCallTracker.js";
import { RequestStateStore } from "./tools/_shared/confirmation/request-state.js";
import { registerSecretValues } from "./tools/_shared/redact.js";
import type { RegistryOptions } from "./tools/registry.js";
import { runConnectionDoctor } from "./tools/system/connection-doctor.js";
import { AuthFailureTracker } from "./transport/AuthFailureTracker.js";
import { type HttpServerHandle, startHttp } from "./transport/http.js";
import { SessionStore } from "./transport/http-sessions.js";
import { startStdio } from "./transport/stdio.js";

/** Logs late/unexpected failures so a single bad event cannot silently crash the server. */
function installProcessGuards(logger: Logger): void {
  process.on("unhandledRejection", (reason) => {
    logger.error({ err: reason }, "Unhandled promise rejection");
  });
  process.on("uncaughtException", (error) => {
    logger.error({ err: error }, "Uncaught exception");
    process.exit(1);
  });
}

/** Builds the SSH executor when configured, or `null` for GraphQL-only setups. */
function buildShellExecutor(env: Env): SshShellExecutor | null {
  if (!env.UNRAID_SSH_HOST) {
    return null;
  }
  return new SshShellExecutor({
    host: env.UNRAID_SSH_HOST,
    port: env.UNRAID_SSH_PORT,
    username: env.UNRAID_SSH_USER,
    password: env.UNRAID_SSH_PASSWORD,
    privateKeyPath: env.UNRAID_SSH_KEY_PATH,
    idleSeconds: env.UNRAID_SSH_IDLE_SECONDS,
  });
}

interface AppDependencies {
  env: Env;
  registryOptions: RegistryOptions;
  liveHub: LiveResourceHub;
  requestStateStore: RequestStateStore;
  logger: Logger;
  feed: SubscriptionFeed;
  history: MetricsHistoryRecorder | null;
  ssh: SshShellExecutor | null;
  toolCalls: ToolCallTracker;
}

interface SharedResources {
  feed: SubscriptionFeed;
  liveStore: LiveSnapshotStore;
  history: MetricsHistoryRecorder | null;
  ssh: SshShellExecutor | null;
}

function buildRegistryOptions(env: Env, shared: SharedResources): RegistryOptions {
  const client = new UnraidClient({
    endpoint: env.UNRAID_API_URL,
    apiKey: env.UNRAID_API_KEY,
    allowSelfSigned: env.UNRAID_ALLOW_SELF_SIGNED,
  });
  return {
    client: new CachingExecutor(client),
    shell: shared.ssh,
    readOnly: env.MCP_READ_ONLY,
    schemaApiVersion: loadSchemaVersion(),
    history: shared.history,
    feed: shared.feed,
    liveStore: shared.liveStore,
    sshUser: env.UNRAID_SSH_USER,
  };
}

function buildAppDependencies(env: Env, logger: Logger): AppDependencies {
  const feed = new SubscriptionFeed({
    endpoint: env.UNRAID_API_URL,
    apiKey: env.UNRAID_API_KEY,
    allowSelfSigned: env.UNRAID_ALLOW_SELF_SIGNED,
  });
  const liveStore = new LiveSnapshotStore();
  const history = env.MCP_METRICS_HISTORY ? new MetricsHistoryRecorder({ feed }) : null;
  history?.start();
  const ssh = buildShellExecutor(env);
  return {
    env,
    logger,
    feed,
    history,
    ssh,
    toolCalls: new ToolCallTracker(),
    liveHub: new LiveResourceHub({ feed, store: liveStore }),
    requestStateStore: new RequestStateStore(),
    registryOptions: buildRegistryOptions(env, { feed, liveStore, history, ssh }),
  };
}

function installGracefulShutdown(
  deps: AppDependencies,
  transport: { close(): Promise<void> },
): void {
  new GracefulShutdown({
    signals: process,
    exit: (code) => process.exit(code),
    startTimer: startNodeTimer,
    logger: deps.logger,
    steps: buildShutdownSteps({
      toolCalls: deps.toolCalls,
      transport,
      history: deps.history,
      feed: deps.feed,
      shell: deps.ssh,
    }),
  }).install();
}

/** Wires config → client → server → transport and starts the MCP server. */
async function main(): Promise<void> {
  const env = loadEnv();
  registerSecretValues([env.UNRAID_API_KEY, env.UNRAID_SSH_PASSWORD, env.MCP_HTTP_BEARER_TOKEN]);
  const logger = createLogger(env.LOG_LEVEL);
  installProcessGuards(logger);
  const deps = buildAppDependencies(env, logger);

  if (isDoctorInvocation(process.argv)) {
    process.exit(await runDoctorCommand(deps.registryOptions));
  }
  if (env.MCP_TRANSPORT === "http") {
    installGracefulShutdown(deps, await startHttpTransport(deps));
    return;
  }
  installGracefulShutdown(deps, await startStdioTransport(deps));
}

/** `npx better-unraid-mcp doctor`: prints the connection checks and returns the exit code. */
function runDoctorCommand(options: RegistryOptions): Promise<number> {
  return runDoctorCli({
    runDoctor: () => runConnectionDoctor(options),
    write: (line) => process.stdout.write(`${line}\n`),
  });
}

function startStdioTransport(deps: AppDependencies) {
  return startStdio({
    buildServer: (ctx) =>
      buildServer({
        ...deps.registryOptions,
        liveHub: deps.liveHub,
        requestStateStore: deps.requestStateStore,
        toolCalls: deps.toolCalls,
        era: ctx?.era,
        forwardModernNotifications: ctx?.era === "modern",
      }),
    liveHub: deps.liveHub,
    logger: deps.logger,
  });
}

function buildSessionStore(deps: AppDependencies): SessionStore | undefined {
  const { env, registryOptions, liveHub, requestStateStore, toolCalls, logger } = deps;
  if (!env.MCP_HTTP_SESSIONS) {
    return undefined;
  }
  return new SessionStore({
    buildServer: () =>
      buildServer({ ...registryOptions, liveHub, requestStateStore, toolCalls, era: "legacy" }),
    logger,
  });
}

/** Starts the HTTP transport with its auth warning and optional session store. */
async function startHttpTransport(deps: AppDependencies): Promise<HttpServerHandle> {
  const { env, registryOptions, liveHub, requestStateStore, toolCalls, logger } = deps;
  if (!env.MCP_HTTP_BEARER_TOKEN) {
    logger.warn(
      "HTTP transport is running WITHOUT authentication (MCP_HTTP_ALLOW_UNAUTHENTICATED=true)",
    );
  }
  return startHttp({
    buildServer: (ctx) =>
      buildServer({
        ...registryOptions,
        liveHub,
        requestStateStore,
        toolCalls,
        era: ctx?.era,
        forwardModernNotifications: false,
      }),
    port: env.MCP_HTTP_PORT,
    host: env.MCP_HTTP_HOST,
    allowedHosts: env.MCP_HTTP_ALLOWED_HOSTS,
    bearerToken: env.MCP_HTTP_BEARER_TOKEN,
    authFailures: new AuthFailureTracker({ logger, now: () => performance.now() }),
    sessionStore: buildSessionStore(deps),
    liveHub,
    toolCalls,
    logger,
  });
}

/** Extra guidance when the doctor sub-command cannot even start (usually missing env). */
function fatalHint(): string {
  return isDoctorInvocation(process.argv)
    ? "\nHint: `doctor` needs UNRAID_API_URL and UNRAID_API_KEY in the environment (plus UNRAID_SSH_* to check SSH).\n"
    : "";
}

main().catch((error) => {
  process.stderr.write(
    `Fatal: ${error instanceof Error ? error.stack : String(error)}\n${fatalHint()}`,
  );
  process.exit(1);
});
