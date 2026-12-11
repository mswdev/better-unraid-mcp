import type { Logger } from "pino";
import { isDoctorInvocation, runDoctorCli } from "./cli/doctor.js";
import { type Env, loadEnv } from "./config/env.js";
import { UnraidClient } from "./graphql/client.js";
import { LiveSnapshotStore } from "./graphql/live-store.js";
import { MetricsHistoryRecorder } from "./graphql/metrics-history.js";
import { CachingExecutor } from "./graphql/snapshot-cache.js";
import { SubscriptionFeed } from "./graphql/subscription-feed.js";
import { createLogger } from "./logging.js";
import { LiveResourceHub } from "./resources/live-resources.js";
import { loadSchemaVersion } from "./resources/schema-sdl.js";
import { buildServer } from "./server.js";
import { type ShellExecutor, SshShellExecutor } from "./shell/executor.js";
import { RequestStateStore } from "./tools/_shared/confirmation/request-state.js";
import { registerSecretValues } from "./tools/_shared/redact.js";
import type { RegistryOptions } from "./tools/registry.js";
import { runConnectionDoctor } from "./tools/system/connection-doctor.js";
import { AuthFailureTracker } from "./transport/AuthFailureTracker.js";
import { startHttp } from "./transport/http.js";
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
function buildShellExecutor(env: Env): ShellExecutor | null {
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
}

function buildAppDependencies(env: Env, logger: Logger): AppDependencies {
  const client = new UnraidClient({
    endpoint: env.UNRAID_API_URL,
    apiKey: env.UNRAID_API_KEY,
    allowSelfSigned: env.UNRAID_ALLOW_SELF_SIGNED,
  });
  const feed = new SubscriptionFeed({ endpoint: env.UNRAID_API_URL, apiKey: env.UNRAID_API_KEY });
  const liveStore = new LiveSnapshotStore();
  const history = env.MCP_METRICS_HISTORY ? new MetricsHistoryRecorder({ feed }) : null;
  history?.start();
  return {
    env,
    logger,
    liveHub: new LiveResourceHub({ feed, store: liveStore }),
    requestStateStore: new RequestStateStore(),
    registryOptions: {
      client: new CachingExecutor(client),
      shell: buildShellExecutor(env),
      readOnly: env.MCP_READ_ONLY,
      schemaApiVersion: loadSchemaVersion(),
      history,
      feed,
      liveStore,
      sshUser: env.UNRAID_SSH_USER,
    },
  };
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
    await startHttpTransport(deps);
    return;
  }
  await startStdioTransport(deps);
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
        era: ctx?.era,
        forwardModernNotifications: ctx?.era === "modern",
      }),
    liveHub: deps.liveHub,
    logger: deps.logger,
  });
}

function buildSessionStore(deps: AppDependencies): SessionStore | undefined {
  const { env, registryOptions, liveHub, requestStateStore, logger } = deps;
  if (!env.MCP_HTTP_SESSIONS) {
    return undefined;
  }
  return new SessionStore({
    buildServer: () =>
      buildServer({ ...registryOptions, liveHub, requestStateStore, era: "legacy" }),
    logger,
  });
}

/** Starts the HTTP transport with its auth warning and optional session store. */
async function startHttpTransport(deps: AppDependencies): Promise<void> {
  const { env, registryOptions, liveHub, requestStateStore, logger } = deps;
  if (!env.MCP_HTTP_BEARER_TOKEN) {
    logger.warn(
      "HTTP transport is running WITHOUT authentication (MCP_HTTP_ALLOW_UNAUTHENTICATED=true)",
    );
  }
  await startHttp({
    buildServer: (ctx) =>
      buildServer({
        ...registryOptions,
        liveHub,
        requestStateStore,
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
