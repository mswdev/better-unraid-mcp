import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  createRequestStateCodec,
  type RequestStateCodec,
  type ServerContext,
} from "@modelcontextprotocol/server";

/** Default confirmation token time-to-live in seconds (5 minutes). */
export const DEFAULT_CONFIRMATION_TTL_SECONDS = 300;

const SECRET_BYTE_LENGTH = 32;
const MS_PER_SECOND = 1000;
const CONFIRMATION_ARG_KEYS = new Set(["confirm", "acknowledge_risk"]);

/** Signed payload stored inside a confirmation `requestState` token. */
export interface ConfirmedRequestStatePayload {
  nonce: string;
  toolName: string;
  argsDigest: string;
  expiresAtMs: number;
}

/** Configuration options for {@link RequestStateStore}. */
export interface RequestStateStoreOptions {
  key?: Uint8Array | string;
  ttlSeconds?: number;
  now?: () => number;
}

/** Parameters required to mint a single-use confirmation state token. */
export interface MintRequestStateInput {
  toolName: string;
  args: Record<string, unknown>;
  ctx?: ServerContext;
}

/** Expected tool identity and argument digest when validating decoded state. */
export interface ExpectedConfirmationBinding {
  toolName: string;
  args: Record<string, unknown>;
}

function bindContext(ctx?: ServerContext): string {
  const method = ctx?.mcpReq?.method ?? "tools/call";
  const clientId = ctx?.http?.authInfo?.clientId ?? "";
  return `${method}\0${clientId}`;
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item));
  }
  if (value !== null && typeof value === "object") {
    return canonicalizeObject(value as Record<string, unknown>);
  }
  return value;
}

function canonicalizeObject(record: Record<string, unknown>): Record<string, unknown> {
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    const val = record[key];
    if (val !== undefined) {
      sorted[key] = canonicalizeValue(val);
    }
  }
  return sorted;
}

/**
 * Computes a deterministic SHA-256 hex digest of tool arguments with
 * confirmation flags (`confirm`, `acknowledge_risk`) stripped.
 *
 * @param args - Raw tool arguments supplied by the caller.
 * @returns Lowercase hex SHA-256 digest of the canonicalized arguments.
 */
export function computeArgsDigest(args: Record<string, unknown>): string {
  const normalized: Record<string, unknown> = {};
  for (const key of Object.keys(args).sort()) {
    if (!CONFIRMATION_ARG_KEYS.has(key) && args[key] !== undefined) {
      normalized[key] = canonicalizeValue(args[key]);
    }
  }
  return createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
}

function isConfirmedPayload(value: unknown): value is ConfirmedRequestStatePayload {
  if (value === null || typeof value !== "object") {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.nonce === "string" &&
    typeof candidate.toolName === "string" &&
    typeof candidate.argsDigest === "string" &&
    typeof candidate.expiresAtMs === "number"
  );
}

/**
 * Mints and verifies single-use HMAC-signed `requestState` tokens bound to
 * the originating tool, target arguments, MCP method, and optional client ID.
 */
export class RequestStateStore {
  private readonly codec: RequestStateCodec<ConfirmedRequestStatePayload>;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly consumedNonces = new Map<string, number>();

  /**
   * Creates a confirmation state store with a 256-bit default process key.
   *
   * @param options - Optional signing secret, TTL override, and injectable clock.
   */
  constructor(options: RequestStateStoreOptions = {}) {
    const key = options.key ?? randomBytes(SECRET_BYTE_LENGTH);
    const ttlSeconds = options.ttlSeconds ?? DEFAULT_CONFIRMATION_TTL_SECONDS;
    this.ttlMs = ttlSeconds * MS_PER_SECOND;
    this.now = options.now ?? Date.now;
    this.codec = createRequestStateCodec<ConfirmedRequestStatePayload>({
      key,
      ttlSeconds,
      bind: (ctx) => bindContext(ctx),
    });
  }

  /**
   * Mints a signed, time-limited, single-use confirmation `requestState` token.
   *
   * @param input - Tool name, target arguments, and originating MCP server context.
   * @returns Opaque signed wire string for `InputRequiredResult.requestState`.
   */
  async mint(input: MintRequestStateInput): Promise<string> {
    const nowMs = this.now();
    this.pruneExpired(nowMs);
    const payload: ConfirmedRequestStatePayload = {
      nonce: randomUUID(),
      toolName: input.toolName,
      argsDigest: computeArgsDigest(input.args),
      expiresAtMs: nowMs + this.ttlMs,
    };
    const bindCtx = input.ctx ?? ({ mcpReq: { method: "tools/call" } } as ServerContext);
    return this.codec.mint(payload, bindCtx);
  }

  /**
   * Verifies an echoed `requestState` token and marks its nonce consumed.
   * Passed directly into `ServerOptions.requestState.verify`.
   *
   * @param state - Echoed wire string carried in `params.requestState`.
   * @param ctx - Originating request context for HMAC context binding.
   * @returns Decoded {@link ConfirmedRequestStatePayload} once integrity and nonce pass.
   * @throws Error when the token is malformed, forged, expired, wrong-bound, or replayed.
   */
  readonly verify = async (
    state: string,
    ctx: ServerContext,
  ): Promise<ConfirmedRequestStatePayload> => {
    const nowMs = this.now();
    this.pruneExpired(nowMs);
    const payload = await this.codec.verify(state, ctx);
    if (!isConfirmedPayload(payload)) {
      throw new Error("malformed");
    }
    if (payload.expiresAtMs <= nowMs) {
      throw new Error("expired");
    }
    if (this.consumedNonces.has(payload.nonce)) {
      throw new Error("replayed");
    }
    this.consumedNonces.set(payload.nonce, payload.expiresAtMs);
    return payload;
  };

  /**
   * Checks whether a verified `requestState` payload matches the expected tool
   * name and normalized target arguments.
   *
   * @param payload - Decoded state payload from `ctx.mcpReq.requestState()`.
   * @param expected - Originating tool name and normalized arguments to match against.
   * @returns `true` when `payload` is well-formed and bound to the same tool and arguments.
   */
  isMatchingPayload(
    payload: unknown,
    expected: ExpectedConfirmationBinding,
  ): payload is ConfirmedRequestStatePayload {
    if (!isConfirmedPayload(payload)) {
      return false;
    }
    return (
      payload.toolName === expected.toolName &&
      payload.argsDigest === computeArgsDigest(expected.args)
    );
  }

  private pruneExpired(nowMs: number): void {
    for (const [nonce, expiresAtMs] of this.consumedNonces) {
      if (expiresAtMs <= nowMs) {
        this.consumedNonces.delete(nonce);
      }
    }
  }
}
