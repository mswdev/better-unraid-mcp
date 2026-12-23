import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { GraphQLExecutor } from "../../graphql/client.js";
import { cacheAgeMs } from "../../graphql/snapshot-cache.js";
import {
  SystemMetricsDocument,
  type SystemMetricsQuery,
  type TemperatureUnit,
} from "../../types/unraid/graphql.js";
import { bigIntToString } from "../_shared/big-int.js";
import { errorMessage } from "../_shared/errors/error-message.js";
import { humanizeBytes, toNumber } from "../_shared/format-bytes.js";
import {
  formatStructuredResponse,
  type ResponseFormat,
  responseFormatSchema,
  toolError,
} from "../_shared/respond.js";

const TOOL_NAME = "system_metrics";

/** Decimal places used when rendering temperatures. */
const TEMPERATURE_DECIMALS = 1;

/** Decimal places used when rendering percentages. */
const PERCENT_DECIMALS = 0;

/** The operstate value reporting an operational network interface. */
const OPERSTATE_UP = "up";

/**
 * Display suffix per API temperature unit. Typed over the generated union so
 * a schema change that adds a unit fails compilation here instead of
 * rendering a wrong suffix.
 */
const UNIT_SUFFIXES: Record<TemperatureUnit, string> = {
  CELSIUS: "C",
  FAHRENHEIT: "F",
  KELVIN: "K",
  RANKINE: "R",
};

/** Fallback suffix when a server newer than the vendored SDL reports an unknown unit. */
const UNKNOWN_UNIT_SUFFIX = "?";

/** Resolves the display suffix for a unit, tolerating wire values the vendored SDL predates. */
function unitSuffix(unit: TemperatureUnit): string {
  // The client never validates wire enum values against the generated union,
  // so a newer server can send a unit this map (and the type) don't know.
  const suffix: string | undefined = UNIT_SUFFIXES[unit];
  return suffix ?? UNKNOWN_UNIT_SUFFIX;
}

const inputSchema = z.object({
  response_format: responseFormatSchema,
  include_temperature: z
    .boolean()
    .default(false)
    .describe(
      "Also probe temperature sensors; off by default because a cold probe can take seconds on multi-disk servers.",
    ),
});

const temperatureReadingSchema = z.object({
  value: z.number(),
  unit: z.string(),
});

const temperatureSchema = z.object({
  sensors: z.array(
    z.object({
      name: z.string(),
      type: z.string(),
      warning: z.number().nullable(),
      critical: z.number().nullable(),
      current: temperatureReadingSchema.extend({ status: z.string() }),
    }),
  ),
  summary: z.object({
    average: z.number(),
    warningCount: z.number(),
    criticalCount: z.number(),
    hottest: z.object({
      name: z.string(),
      current: temperatureReadingSchema,
    }),
  }),
});

// The API sends BigInt fields as JSON numbers (strings above 2^53); the handler
// normalizes them to decimal strings so each field has one lossless type.
const networkInterfaceSchema = z.object({
  name: z.string(),
  operstate: z.string().nullable(),
  rxSec: z.number(),
  txSec: z.number(),
  utilizationPercent: z.number().nullable(),
  bytesReceived: z.string(),
  bytesSent: z.string(),
  receiveErrors: z.string(),
  transmitErrors: z.string(),
  receiveDropped: z.string(),
  transmitDropped: z.string(),
  lastUpdated: z.string(),
});

/** Shape of the structuredContent payload. */
const outputSchema = z.object({
  metrics: z.object({
    cpu: z
      .object({
        percentTotal: z.number(),
        cpus: z.array(z.object({ percentTotal: z.number() })),
      })
      .nullable(),
    memory: z
      .object({
        total: z.string(),
        used: z.string(),
        free: z.string(),
        available: z.string(),
        percentTotal: z.number(),
        swapTotal: z.string(),
        swapUsed: z.string(),
        percentSwapTotal: z.number(),
      })
      .nullable(),
    temperature: temperatureSchema.nullable().optional(),
    network: z.array(networkInterfaceSchema),
  }),
  systemTime: z.object({
    currentTime: z.string(),
    timeZone: z.string(),
    useNtp: z.boolean(),
  }),
  data_age_ms: z.number(),
});

type Metrics = SystemMetricsQuery["metrics"];
type SystemTime = SystemMetricsQuery["systemTime"];
type SystemMetricsOutput = z.infer<typeof outputSchema>;
type SystemMetricsPayload = SystemMetricsQuery & { data_age_ms: number };
type MemoryOutput = SystemMetricsOutput["metrics"]["memory"];

/** The validated handler input. */
interface SystemMetricsInput {
  response_format: ResponseFormat;
  include_temperature: boolean;
}

/** Renders the server-time header line. */
function timeLine(time: SystemTime): string {
  return `As of ${time.currentTime} (${time.timeZone}, NTP ${time.useNtp ? "on" : "off"}):`;
}

/** Renders total CPU load and the busiest thread. */
function cpuLine(cpu: Metrics["cpu"]): string {
  if (!cpu) {
    return "CPU: unavailable";
  }
  const threads = cpu.cpus.length;
  const busiest = threads > 0 ? Math.max(...cpu.cpus.map((core) => core.percentTotal)) : undefined;
  const busiestNote =
    busiest === undefined ? "" : ` (busiest ${busiest.toFixed(PERCENT_DECIMALS)}%)`;
  return `CPU: ${cpu.percentTotal.toFixed(PERCENT_DECIMALS)}% total, ${threads} threads${busiestNote}`;
}

/** Renders memory pressure; pairs percentTotal with available ('used' counts cache and contradicts it). */
function memoryLine(memory: Metrics["memory"]): string {
  if (!memory) {
    return "Memory: unavailable";
  }
  const available = humanizeBytes(toNumber(memory.available));
  const total = humanizeBytes(toNumber(memory.total));
  const swap = memory.percentSwapTotal.toFixed(PERCENT_DECIMALS);
  return `Memory: ${memory.percentTotal.toFixed(PERCENT_DECIMALS)}% used — ${available} available of ${total} (swap ${swap}%)`;
}

/**
 * Plausible reading range per unit. Live servers feed non-temperature sensors
 * (e.g. the i915 GPU's energy meter, in microjoules) into this section, which
 * inflates the API's own summary with six-digit "temperatures" and false
 * criticals; out-of-range readings are excluded and the summary recomputed.
 */
const PLAUSIBLE_RANGES: Record<TemperatureUnit, { min: number; max: number }> = {
  CELSIUS: { min: -60, max: 150 },
  FAHRENHEIT: { min: -76, max: 302 },
  KELVIN: { min: 213, max: 423 },
  RANKINE: { min: 383, max: 762 },
};

type Sensor = NonNullable<Metrics["temperature"]>["sensors"][number];

/** True when the reading is a believable temperature for its unit. */
function isPlausibleTemperature(sensor: Sensor): boolean {
  const range: { min: number; max: number } | undefined = PLAUSIBLE_RANGES[sensor.current.unit];
  if (!range) {
    return true;
  }
  return sensor.current.value >= range.min && sensor.current.value <= range.max;
}

/** Renders the recomputed summary over the plausible sensors. */
function renderTemperatureSummary(plausible: Sensor[], ignored: number): string {
  const hottest = plausible.reduce((a, b) => (b.current.value > a.current.value ? b : a));
  const unit = unitSuffix(hottest.current.unit);
  const average = plausible.reduce((sum, sensor) => sum + sensor.current.value, 0);
  const warning = plausible.filter((sensor) => sensor.current.status === "WARNING").length;
  const critical = plausible.filter((sensor) => sensor.current.status === "CRITICAL").length;
  const note = ignored > 0 ? ` (${ignored} non-temperature sensor(s) ignored)` : "";
  return `Temperature: avg ${(average / plausible.length).toFixed(TEMPERATURE_DECIMALS)}°${unit} — ${warning} warning, ${critical} critical (hottest: ${hottest.name} ${hottest.current.value.toFixed(TEMPERATURE_DECIMALS)}°${unit})${note}`;
}

/** Renders the temperature line, or null when the section was not requested. */
function temperatureLine(metrics: Metrics, included: boolean): string | null {
  if (!included) {
    return null;
  }
  if (!metrics.temperature) {
    return "Temperature: unavailable (no sensors or collection disabled)";
  }
  const sensors = metrics.temperature.sensors;
  const plausible = sensors.filter(isPlausibleTemperature);
  if (plausible.length === 0) {
    return `Temperature: no plausible readings (${sensors.length} sensor(s) reported out-of-range values, likely energy or power meters).`;
  }
  return renderTemperatureSummary(plausible, sensors.length - plausible.length);
}

/** Summarizes one up interface: throughput and total error count. */
function interfaceSummary(iface: Metrics["network"][number]): string {
  const errors = toNumber(iface.receiveErrors) + toNumber(iface.transmitErrors);
  return `${iface.name} up — rx ${humanizeBytes(iface.rxSec)}/s, tx ${humanizeBytes(iface.txSec)}/s, ${errors} errors`;
}

/** Renders one entry per up interface, counting the rest. */
function networkLine(network: Metrics["network"]): string {
  if (network.length === 0) {
    return "Network: no interfaces reported";
  }
  const up = network.filter((iface) => iface.operstate === OPERSTATE_UP);
  if (up.length === 0) {
    return `Network: no interfaces up (${network.length} reported)`;
  }
  const others = network.length - up.length;
  const othersNote = others > 0 ? ` (${others} not up omitted)` : "";
  return `Network: ${up.map(interfaceSummary).join("; ")}${othersNote}`;
}

/** Copies the memory section with its BigInt fields as decimal strings. */
function normalizeMemory(memory: Metrics["memory"]): MemoryOutput {
  if (!memory) {
    return null;
  }
  return {
    ...memory,
    total: bigIntToString(memory.total),
    used: bigIntToString(memory.used),
    free: bigIntToString(memory.free),
    available: bigIntToString(memory.available),
    swapTotal: bigIntToString(memory.swapTotal),
    swapUsed: bigIntToString(memory.swapUsed),
  };
}

/** Copies one interface with its BigInt counters as decimal strings. */
function normalizeInterface(
  iface: Metrics["network"][number],
): z.infer<typeof networkInterfaceSchema> {
  return {
    ...iface,
    bytesReceived: bigIntToString(iface.bytesReceived),
    bytesSent: bigIntToString(iface.bytesSent),
    receiveErrors: bigIntToString(iface.receiveErrors),
    transmitErrors: bigIntToString(iface.transmitErrors),
    receiveDropped: bigIntToString(iface.receiveDropped),
    transmitDropped: bigIntToString(iface.transmitDropped),
  };
}

/**
 * Shapes the redacted payload into the declared outputSchema. It runs after
 * redaction (see formatStructuredResponse), so the BigInt strings it creates
 * are never rewritten by literal-secret replacement.
 */
function toStructuredMetrics(payload: SystemMetricsPayload): SystemMetricsOutput {
  return {
    ...payload,
    metrics: {
      ...payload.metrics,
      memory: normalizeMemory(payload.metrics.memory),
      network: payload.metrics.network.map(normalizeInterface),
    },
  };
}

/** Builds the concise multi-line snapshot, omitting unrequested sections. */
function summarize(data: SystemMetricsQuery, includeTemperature: boolean): string {
  const lines = [
    timeLine(data.systemTime),
    cpuLine(data.metrics.cpu),
    memoryLine(data.metrics.memory),
    temperatureLine(data.metrics, includeTemperature),
    networkLine(data.metrics.network),
  ];
  return lines.filter((line) => line !== null).join("\n");
}

/**
 * Creates the `system_metrics` handler bound to a GraphQL executor.
 *
 * @param client - The GraphQL executor used to fetch the snapshot.
 * @returns An MCP handler returning a point-in-time system health snapshot.
 * @example
 * const handler = createSystemMetricsHandler(client);
 * await handler({ response_format: "concise", include_temperature: false });
 */
export function createSystemMetricsHandler(client: GraphQLExecutor) {
  return async ({
    response_format,
    include_temperature,
  }: SystemMetricsInput): Promise<CallToolResult> => {
    try {
      const data = await client.execute(SystemMetricsDocument, {
        includeTemperature: include_temperature,
      });
      return formatStructuredResponse({
        format: response_format,
        concise: summarize(data, include_temperature),
        payload: { ...data, data_age_ms: cacheAgeMs(data) ?? 0 },
        toOutput: toStructuredMetrics,
      });
    } catch (error) {
      const message = errorMessage(error);
      return toolError(`Failed to fetch system metrics: ${message}`);
    }
  };
}

/**
 * Registers the read-only `system_metrics` tool on the server.
 *
 * @param server - The MCP server to register the tool on.
 * @param client - The GraphQL executor the tool uses.
 * @returns Nothing; registers the tool as a side effect.
 */
export function registerSystemMetrics(server: McpServer, client: GraphQLExecutor): void {
  server.registerTool(
    TOOL_NAME,
    {
      title: "Get System Metrics",
      description:
        "Read-only. Point-in-time resource snapshot: CPU load, memory pressure (percent + available bytes), per-interface network rates/errors, server time (timezone, NTP), and optionally temperature sensors (include_temperature). Network rates read 0 right after the Unraid API restarts. For trends over time use metrics_history, for per-container usage docker_stats, for GPUs gpu_metrics, and for a scored verdict system_health. Requires INFO+VARS read permission (any viewer-level key).",
      inputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    createSystemMetricsHandler(client),
  );
}
