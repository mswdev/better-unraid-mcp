import { z } from "zod";

const TRANSPORTS = ["stdio", "http"] as const;
const LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace", "silent"] as const;
const DEFAULT_HTTP_PORT = 3000;
const DEFAULT_HTTP_HOST = "127.0.0.1";
const DEFAULT_SSH_PORT = 22;
const DEFAULT_SSH_USER = "root";
const DEFAULT_SSH_IDLE_SECONDS = 90;
const MIN_BEARER_TOKEN_LENGTH = 32;
const BEARER_TOKEN_GENERATE_COMMAND = "openssl rand -hex 32";
const PUBLIC_URL_PROTOCOL = "https:";
const PUBLIC_URL_PATH = "/mcp";
const PUBLIC_URL_ACCEPTED_PATHS = [PUBLIC_URL_PATH, `${PUBLIC_URL_PATH}/`];
const PUBLIC_URL_SHAPE_MESSAGE =
  "MCP_PUBLIC_URL must look like https://host[:port]/mcp: https only, the path exactly /mcp at the host root (no prefix such as /unraid/mcp), and no username, password, query string or fragment";

/** Splits a comma-separated host list into a trimmed array, or `undefined` when empty. */
function parseAllowedHosts(value: string | undefined): string[] | undefined {
  if (!value) {
    return undefined;
  }
  const hosts = value
    .split(",")
    .map((host) => host.trim())
    .filter((host) => host.length > 0);
  return hosts.length > 0 ? hosts : undefined;
}

function hasNoCredentials(url: URL): boolean {
  return url.username === "" && url.password === "";
}

function hasNoQueryOrFragment(url: URL): boolean {
  return url.search === "" && url.hash === "";
}

function isPublicUrlShape(value: string): boolean {
  if (!URL.canParse(value)) {
    return false;
  }
  const url = new URL(value);
  return (
    url.protocol === PUBLIC_URL_PROTOCOL &&
    hasNoCredentials(url) &&
    hasNoQueryOrFragment(url) &&
    PUBLIC_URL_ACCEPTED_PATHS.includes(url.pathname)
  );
}

function normalizePublicUrl(value: string): string {
  return `${new URL(value).origin}${PUBLIC_URL_PATH}`;
}

const EnvObjectSchema = z.object({
  UNRAID_API_URL: z.string().url(),
  UNRAID_API_KEY: z.string().min(1),
  MCP_TRANSPORT: z.enum(TRANSPORTS).default("stdio"),
  MCP_HTTP_PORT: z.coerce.number().int().positive().default(DEFAULT_HTTP_PORT),
  MCP_HTTP_HOST: z.string().min(1).default(DEFAULT_HTTP_HOST),
  MCP_HTTP_ALLOWED_HOSTS: z.string().optional().transform(parseAllowedHosts),
  MCP_PUBLIC_URL: z
    .string()
    .refine(isPublicUrlShape, { error: PUBLIC_URL_SHAPE_MESSAGE })
    .transform(normalizePublicUrl)
    .optional(),
  MCP_HTTP_BEARER_TOKEN: z.string().min(1).optional(),
  MCP_HTTP_ALLOW_UNAUTHENTICATED: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true"),
  MCP_HTTP_SESSIONS: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true"),
  UNRAID_ALLOW_SELF_SIGNED: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true"),
  MCP_READ_ONLY: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true"),
  MCP_METRICS_HISTORY: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true"),
  LOG_LEVEL: z.enum(LOG_LEVELS).default("info"),
  UNRAID_SSH_HOST: z.string().min(1).optional(),
  UNRAID_SSH_PORT: z.coerce.number().int().positive().default(DEFAULT_SSH_PORT),
  UNRAID_SSH_USER: z.string().min(1).default(DEFAULT_SSH_USER),
  UNRAID_SSH_PASSWORD: z.string().min(1).optional(),
  UNRAID_SSH_KEY_PATH: z.string().min(1).optional(),
  UNRAID_SSH_IDLE_SECONDS: z.coerce.number().int().positive().default(DEFAULT_SSH_IDLE_SECONDS),
});

export const ENV_VARIABLE_NAMES = EnvObjectSchema.keyof().options;

type ParsedEnv = z.output<typeof EnvObjectSchema>;

interface EnvIssue {
  path: keyof ParsedEnv;
  message: string;
}

function findSshCredentialIssue(env: ParsedEnv): EnvIssue | undefined {
  if (!env.UNRAID_SSH_HOST || env.UNRAID_SSH_PASSWORD || env.UNRAID_SSH_KEY_PATH) {
    return undefined;
  }
  return {
    path: "UNRAID_SSH_HOST",
    message: "UNRAID_SSH_HOST requires UNRAID_SSH_PASSWORD or UNRAID_SSH_KEY_PATH",
  };
}

function findHttpAuthenticationIssue(env: ParsedEnv): EnvIssue | undefined {
  if (
    env.MCP_TRANSPORT !== "http" ||
    env.MCP_HTTP_BEARER_TOKEN ||
    env.MCP_HTTP_ALLOW_UNAUTHENTICATED
  ) {
    return undefined;
  }
  return {
    path: "MCP_HTTP_BEARER_TOKEN",
    message:
      "MCP_TRANSPORT=http requires MCP_HTTP_BEARER_TOKEN, or MCP_HTTP_ALLOW_UNAUTHENTICATED=true to explicitly run an open endpoint on a trusted network",
  };
}

function findBearerTokenLengthIssue(env: ParsedEnv): EnvIssue | undefined {
  const token = env.MCP_HTTP_BEARER_TOKEN;
  if (env.MCP_TRANSPORT !== "http" || token === undefined) {
    return undefined;
  }
  if (token.length >= MIN_BEARER_TOKEN_LENGTH) {
    return undefined;
  }
  return {
    path: "MCP_HTTP_BEARER_TOKEN",
    message: `MCP_HTTP_BEARER_TOKEN must be at least ${MIN_BEARER_TOKEN_LENGTH} characters when MCP_TRANSPORT=http; generate one with: ${BEARER_TOKEN_GENERATE_COMMAND}`,
  };
}

function findBearerTokenWhitespaceIssue(env: ParsedEnv): EnvIssue | undefined {
  const token = env.MCP_HTTP_BEARER_TOKEN;
  if (env.MCP_TRANSPORT !== "http" || token === undefined) {
    return undefined;
  }
  if (token === token.trim()) {
    return undefined;
  }
  return {
    path: "MCP_HTTP_BEARER_TOKEN",
    message: "MCP_HTTP_BEARER_TOKEN must not start or end with whitespace when MCP_TRANSPORT=http",
  };
}

const ENV_CHECKS = [
  findSshCredentialIssue,
  findHttpAuthenticationIssue,
  findBearerTokenLengthIssue,
  findBearerTokenWhitespaceIssue,
];

const EnvSchema = EnvObjectSchema.superRefine((env, context) => {
  for (const check of ENV_CHECKS) {
    const issue = check(env);
    if (issue) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: [issue.path], message: issue.message });
    }
  }
});

/** Validated server configuration. */
export type Env = z.infer<typeof EnvSchema>;

function hasValue(value: string | undefined): value is string {
  return value !== undefined && value.trim().length > 0;
}

function omitBlankValues(source: Record<string, string | undefined>): Record<string, string> {
  const present: Record<string, string> = {};
  for (const [name, value] of Object.entries(source)) {
    if (hasValue(value)) {
      present[name] = value;
    }
  }
  return present;
}

function isSameHost(first: string, second: string): boolean {
  return first.toLowerCase() === second.toLowerCase();
}

function allowPublicHost(env: Env): Env {
  const allowedHosts = env.MCP_HTTP_ALLOWED_HOSTS;
  if (env.MCP_PUBLIC_URL === undefined || allowedHosts === undefined) {
    return env;
  }
  const publicHost = new URL(env.MCP_PUBLIC_URL).hostname;
  if (allowedHosts.some((host) => isSameHost(host, publicHost))) {
    return env;
  }
  return { ...env, MCP_HTTP_ALLOWED_HOSTS: [...allowedHosts, publicHost] };
}

/**
 * Validates and returns the server configuration, throwing a descriptive
 * error listing every invalid field. Fail-fast at startup.
 *
 * @param source - Raw environment record (defaults to `process.env`).
 * @returns The parsed, typed configuration.
 * @throws Error when any field is missing or invalid.
 */
export function loadEnv(source: Record<string, string | undefined> = process.env): Env {
  const parsed = EnvSchema.safeParse(omitBlankValues(source));
  if (parsed.success) {
    return allowPublicHost(parsed.data);
  }
  const issues = parsed.error.issues
    .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
    .join("; ");
  throw new Error(`Invalid environment configuration: ${issues}`);
}
