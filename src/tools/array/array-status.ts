import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { GraphQLExecutor } from "../../graphql/client.js";
import { cacheAgeMs } from "../../graphql/snapshot-cache.js";
import { ArrayStatusDocument, type ArrayStatusQuery } from "../../types/unraid/graphql.js";
import { nullableBigIntToString } from "../_shared/big-int.js";
import { errorMessage } from "../_shared/errors/error-message.js";
import { humanizeKilobytes, toNumber } from "../_shared/format-bytes.js";
import {
  formatStructuredResponse,
  type ResponseFormat,
  responseFormatSchema,
  toolError,
} from "../_shared/respond.js";

const TOOL_NAME = "array_status";
const PERCENT = 100;
const DISK_OK = "DISK_OK";

/** Parity statuses that indicate a check is actively in progress. */
const ACTIVE_CHECK_STATUSES: ReadonlySet<string> = new Set(["RUNNING", "PAUSED"]);

/**
 * Describes the parity clause of the summary. The API never populates
 * `errors` on this resolver (validated at unraid/api v4.35.0), so error
 * counts are deferred to `parity_history` instead of asserting "0 errors".
 *
 * @param parity - The `parityCheckStatus` selection from the array read.
 * @returns The parity clause (no trailing period).
 */
function describeParity(parity: ArrayStatusQuery["array"]["parityCheckStatus"]): string {
  if (ACTIVE_CHECK_STATUSES.has(parity.status)) {
    return `Parity check ${parity.status}: ${parity.progress ?? 0}% at ${parity.speed ?? "?"} MB/s`;
  }
  return `Parity: ${parity.status} (errors: see parity_history)`;
}

const inputSchema = z.object({
  response_format: responseFormatSchema,
});

/** Base fields shared by parity, data, and cache disk rows. */
const baseDiskRowSchema = z.object({
  id: z
    .string()
    .describe(
      "Array disk id; pass it to array_disk_action for mount, unmount, or clear_statistics.",
    ),
  name: z.string().nullable(),
  status: z.string().nullable(),
  temp: z.number().nullable(),
  type: z.string(),
});

// The API sends BigInt fields as JSON numbers (strings above 2^53); the handler
// normalizes them to decimal strings so each field has one lossless type.
const dataDiskRowSchema = baseDiskRowSchema.extend({
  fsFree: z.string().nullable(),
  fsUsed: z.string().nullable(),
  fsSize: z.string().nullable(),
  numErrors: z.string().nullable(),
  isSpinning: z.boolean().nullable(),
});

const cacheDiskRowSchema = baseDiskRowSchema.extend({
  fsFree: z.string().nullable(),
  fsUsed: z.string().nullable(),
});

/** Shape of the structuredContent payload. */
const outputSchema = z.object({
  state: z.string(),
  capacity: z.object({
    kilobytes: z.object({
      free: z.string(),
      used: z.string(),
      total: z.string(),
    }),
  }),
  parityCheckStatus: z.object({
    status: z.string(),
    progress: z.number().nullable(),
    errors: z.number().nullable(),
    running: z.boolean().nullable(),
    paused: z.boolean().nullable(),
    speed: z.string().nullable(),
  }),
  parities: z.array(baseDiskRowSchema),
  disks: z.array(dataDiskRowSchema),
  caches: z.array(cacheDiskRowSchema),
  data_age_ms: z.number(),
});

type ArrayStatusOutput = z.infer<typeof outputSchema>;
type ArrayPayload = ArrayStatusQuery["array"] & { data_age_ms: number };
type DataDisk = ArrayStatusQuery["array"]["disks"][number];
type CacheDisk = ArrayStatusQuery["array"]["caches"][number];

/** Copies a data disk row with its BigInt fields as decimal strings. */
function normalizeDataDisk(disk: DataDisk): z.infer<typeof dataDiskRowSchema> {
  return {
    ...disk,
    fsFree: nullableBigIntToString(disk.fsFree),
    fsUsed: nullableBigIntToString(disk.fsUsed),
    fsSize: nullableBigIntToString(disk.fsSize),
    numErrors: nullableBigIntToString(disk.numErrors),
  };
}

/** Copies a cache disk row with its BigInt fields as decimal strings. */
function normalizeCacheDisk(disk: CacheDisk): z.infer<typeof cacheDiskRowSchema> {
  return {
    ...disk,
    fsFree: nullableBigIntToString(disk.fsFree),
    fsUsed: nullableBigIntToString(disk.fsUsed),
  };
}

/**
 * Shapes the redacted payload into the declared outputSchema. It runs after
 * redaction (see formatStructuredResponse), so the BigInt strings it creates
 * are never rewritten by literal-secret replacement.
 */
function toStructuredArray(payload: ArrayPayload): ArrayStatusOutput {
  return {
    ...payload,
    disks: payload.disks.map(normalizeDataDisk),
    caches: payload.caches.map(normalizeCacheDisk),
  };
}

/** Builds a one-line summary of the array's health. */
function summarize(data: ArrayStatusQuery): string {
  const { array } = data;
  const totalKb = toNumber(array.capacity.kilobytes.total);
  const usedKb = toNumber(array.capacity.kilobytes.used);
  const percent = totalKb > 0 ? Math.round((usedKb / totalKb) * PERCENT) : 0;
  const dataOk = array.disks.filter((disk) => disk.status === DISK_OK).length;
  const parity = array.parityCheckStatus;
  return `Array ${array.state} — ${humanizeKilobytes(usedKb)} / ${humanizeKilobytes(totalKb)} used (${percent}%). ${describeParity(parity)}. Disks: ${dataOk}/${array.disks.length} data OK, ${array.parities.length} parity, ${array.caches.length} cache.`;
}

/**
 * Creates the `array_status` handler bound to a GraphQL executor.
 *
 * @param client - The GraphQL executor used to fetch array status.
 * @returns An MCP tool handler producing an array-health summary.
 */
export function createArrayStatusHandler(client: GraphQLExecutor) {
  return async ({
    response_format,
  }: {
    response_format: ResponseFormat;
  }): Promise<CallToolResult> => {
    try {
      const data = await client.execute(ArrayStatusDocument);
      return formatStructuredResponse({
        format: response_format,
        concise: summarize(data),
        payload: { ...data.array, data_age_ms: cacheAgeMs(data) ?? 0 },
        toOutput: toStructuredArray,
      });
    } catch (error) {
      const message = errorMessage(error);
      return toolError(`Failed to fetch array status: ${message}`);
    }
  };
}

/**
 * Registers the read-only `array_status` tool on the server.
 *
 * @param server - The MCP server to register the tool on.
 * @param client - The GraphQL executor the tool uses.
 */
export function registerArrayStatus(server: McpServer, client: GraphQLExecutor): void {
  server.registerTool(
    TOOL_NAME,
    {
      title: "Get Unraid Array Status",
      description:
        "Read-only. Returns the array state, capacity, current parity-check status and progress, and disk counts; `response_format: detailed` (or structuredContent) adds a row per data, parity, and cache disk: its `id` (what array_disk_action takes), status and temperature, plus usage and error counts where the API reports them. Parity error counts come from parity_history, not this tool. Use disk_list for hardware details (model, SMART, partitions) and system_health for one scored verdict.",
      inputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    createArrayStatusHandler(client),
  );
}
