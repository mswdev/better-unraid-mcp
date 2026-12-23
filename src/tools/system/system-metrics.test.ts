import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { z } from "zod";
import type { SystemMetricsQuery, TemperatureUnit } from "../../types/unraid/graphql.js";
import { clearSecretValues, registerSecretValues } from "../_shared/redact.js";
import {
  callToolThroughClient,
  captureToolConfig,
  firstText,
  recordingExecutor,
  throwingExecutor,
} from "../_shared/test-support.js";
import { createSystemMetricsHandler, registerSystemMetrics } from "./system-metrics.js";

/** One more than Number.MAX_SAFE_INTEGER: the API sends a BigInt this large as a string. */
const ABOVE_SAFE_INTEGER = "9007199254740993";

// BigInt fields as the API sends them: JSON numbers below 2^53.
const eth0 = {
  name: "eth0",
  operstate: "up",
  rxSec: 1258291.2,
  txSec: 348160,
  utilizationPercent: 1.2,
  bytesReceived: 1234567890,
  bytesSent: 987654321,
  receiveErrors: 0,
  transmitErrors: 0,
  receiveDropped: 0,
  transmitDropped: 0,
  lastUpdated: "2026-06-06T12:00:08.000Z",
};

const full = {
  metrics: {
    cpu: { percentTotal: 12.3, cpus: [{ percentTotal: 5.1 }, { percentTotal: 45.2 }] },
    memory: {
      total: 33715179520,
      used: 30000000000,
      free: 1000000000,
      available: 18253611008,
      percentTotal: 45.9,
      swapTotal: 2147483648,
      swapUsed: 0,
      percentSwapTotal: 0,
    },
    temperature: {
      sensors: [
        {
          name: "CPU Package",
          type: "CPU_PACKAGE",
          current: { value: 55.5, unit: "CELSIUS", status: "NORMAL" },
          warning: 85,
          critical: 95,
        },
      ],
      summary: {
        average: 42.1,
        warningCount: 0,
        criticalCount: 0,
        hottest: { name: "CPU Package", current: { value: 55.5, unit: "CELSIUS" } },
      },
    },
    network: [
      eth0,
      { ...eth0, name: "lo", operstate: "unknown", bytesReceived: ABOVE_SAFE_INTEGER },
    ],
  },
  systemTime: {
    currentTime: "2026-06-06T16:00:08.000Z",
    timeZone: "America/New_York",
    useNtp: true,
  },
} satisfies SystemMetricsQuery;

/** `eth0` as structured output carries it: every BigInt field a decimal string. */
const eth0AsStrings = {
  ...eth0,
  bytesReceived: "1234567890",
  bytesSent: "987654321",
  receiveErrors: "0",
  transmitErrors: "0",
  receiveDropped: "0",
  transmitDropped: "0",
};

/** `full` as structured output carries it: every BigInt field a decimal string. */
const fullAsStrings = {
  ...full,
  metrics: {
    ...full.metrics,
    memory: {
      ...full.metrics.memory,
      total: "33715179520",
      used: "30000000000",
      free: "1000000000",
      available: "18253611008",
      swapTotal: "2147483648",
      swapUsed: "0",
    },
    network: [
      eth0AsStrings,
      { ...eth0AsStrings, name: "lo", operstate: "unknown", bytesReceived: ABOVE_SAFE_INTEGER },
    ],
  },
};

describe("system_metrics handler", () => {
  it("omits temperature by default and passes includeTemperature=false", async () => {
    const { executor, calls } = recordingExecutor(full);

    const result = await createSystemMetricsHandler(executor)({
      response_format: "concise",
      include_temperature: false,
    });

    expect(calls[0]?.variables).toMatchObject({ includeTemperature: false });
    const text = firstText(result);
    expect(text).toMatch(/As of 2026-06-06T16:00:08\.000Z \(America\/New_York, NTP on\):/);
    expect(text).toMatch(/CPU: 12% total, 2 threads \(busiest 45%\)/);
    expect(text).not.toMatch(/Temperature/);
  });

  it("pairs memory percent with available bytes, never the cache-inclusive used figure", async () => {
    const { executor } = recordingExecutor(full);

    const result = await createSystemMetricsHandler(executor)({
      response_format: "concise",
      include_temperature: false,
    });

    expect(firstText(result)).toMatch(
      /Memory: 46% used — 17\.0 GB available of 31\.4 GB \(swap 0%\)/,
    );
  });

  it("renders temperature when requested and populated", async () => {
    const { executor, calls } = recordingExecutor(full);

    const result = await createSystemMetricsHandler(executor)({
      response_format: "concise",
      include_temperature: true,
    });

    expect(calls[0]?.variables).toMatchObject({ includeTemperature: true });
    expect(firstText(result)).toMatch(
      /Temperature: avg 55\.5°C — 0 warning, 0 critical \(hottest: CPU Package 55\.5°C\)/,
    );
  });

  it("reports unavailable temperature when requested but null", async () => {
    const nullTemp = {
      metrics: { ...full.metrics, temperature: null },
      systemTime: full.systemTime,
    } satisfies SystemMetricsQuery;
    const { executor } = recordingExecutor(nullTemp);

    const result = await createSystemMetricsHandler(executor)({
      response_format: "concise",
      include_temperature: true,
    });

    expect(firstText(result)).toMatch(/Temperature: unavailable/);
  });

  it("renders up interfaces with rates and counts the rest", async () => {
    const { executor } = recordingExecutor(full);

    const result = await createSystemMetricsHandler(executor)({
      response_format: "concise",
      include_temperature: false,
    });

    expect(firstText(result)).toMatch(
      /Network: eth0 up — rx 1\.2 MB\/s, tx 340\.0 KB\/s, 0 errors \(1 not up omitted\)/,
    );
  });

  it("falls back per section when cpu or memory is null", async () => {
    const degraded = {
      metrics: { ...full.metrics, cpu: null, memory: null },
      systemTime: full.systemTime,
    } satisfies SystemMetricsQuery;
    const { executor } = recordingExecutor(degraded);

    const result = await createSystemMetricsHandler(executor)({
      response_format: "concise",
      include_temperature: false,
    });

    expect(firstText(result)).toMatch(/CPU: unavailable/);
    expect(firstText(result)).toMatch(/Memory: unavailable/);
  });

  it("reports when interfaces exist but none are up", async () => {
    const allDown = {
      metrics: {
        ...full.metrics,
        network: [
          { ...eth0, operstate: "down" },
          { ...eth0, name: "lo", operstate: "unknown" },
        ],
      },
      systemTime: full.systemTime,
    } satisfies SystemMetricsQuery;
    const { executor } = recordingExecutor(allDown);

    const result = await createSystemMetricsHandler(executor)({
      response_format: "concise",
      include_temperature: false,
    });

    expect(firstText(result)).toMatch(/Network: no interfaces up \(2 reported\)/);
  });

  it("omits the not-up note when every interface is up", async () => {
    const allUp = {
      metrics: { ...full.metrics, network: [eth0] },
      systemTime: full.systemTime,
    } satisfies SystemMetricsQuery;
    const { executor } = recordingExecutor(allUp);

    const result = await createSystemMetricsHandler(executor)({
      response_format: "concise",
      include_temperature: false,
    });

    expect(firstText(result)).toMatch(/Network: eth0 up/);
    expect(firstText(result)).not.toMatch(/omitted/);
  });

  it("omits the busiest note when the cpu section has no per-core data", async () => {
    const noCores = {
      metrics: { ...full.metrics, cpu: { percentTotal: 3.2, cpus: [] } },
      systemTime: full.systemTime,
    } satisfies SystemMetricsQuery;
    const { executor } = recordingExecutor(noCores);

    const result = await createSystemMetricsHandler(executor)({
      response_format: "concise",
      include_temperature: false,
    });

    expect(firstText(result)).toMatch(/CPU: 3% total, 0 threads/);
    expect(firstText(result)).not.toMatch(/busiest/);
  });

  it("renders the suffix of a non-Celsius temperature unit", async () => {
    const fahrenheit = {
      metrics: {
        ...full.metrics,
        temperature: {
          sensors: [
            {
              name: "CPU Package",
              type: "CPU_PACKAGE",
              current: { value: 131.9, unit: "FAHRENHEIT", status: "NORMAL" },
              warning: 185,
              critical: 203,
            },
          ],
          summary: {
            ...full.metrics.temperature.summary,
            average: 107.8,
            hottest: { name: "CPU Package", current: { value: 131.9, unit: "FAHRENHEIT" } },
          },
        },
      },
      systemTime: full.systemTime,
    } satisfies SystemMetricsQuery;
    const { executor } = recordingExecutor(fahrenheit);

    const result = await createSystemMetricsHandler(executor)({
      response_format: "concise",
      include_temperature: true,
    });

    expect(firstText(result)).toMatch(/avg 131\.9°F/);
    expect(firstText(result)).toMatch(/hottest: CPU Package 131\.9°F/);
  });

  it("falls back to a placeholder suffix for a unit newer than the vendored schema", async () => {
    // Simulates wire-space drift: the client never validates wire enum values,
    // so a server newer than the vendored SDL can send a unit the generated
    // union predates. The cast is the only way to express that through the seam.
    const driftedUnit = "PLANCK" as unknown as TemperatureUnit;
    const drifted = {
      metrics: {
        ...full.metrics,
        temperature: {
          sensors: [
            {
              name: "CPU Package",
              type: "CPU_PACKAGE",
              current: { value: 55.5, unit: driftedUnit, status: "NORMAL" },
              warning: 85,
              critical: 95,
            },
          ],
          summary: {
            ...full.metrics.temperature.summary,
            hottest: { name: "CPU Package", current: { value: 55.5, unit: driftedUnit } },
          },
        },
      },
      systemTime: full.systemTime,
    } satisfies SystemMetricsQuery;
    const { executor } = recordingExecutor(drifted);

    const result = await createSystemMetricsHandler(executor)({
      response_format: "concise",
      include_temperature: true,
    });

    expect(firstText(result)).toMatch(/hottest: CPU Package 55\.5°\?/);
  });

  it("reports when no interfaces are listed", async () => {
    const noNet = {
      metrics: { ...full.metrics, network: [] },
      systemTime: full.systemTime,
    } satisfies SystemMetricsQuery;
    const { executor } = recordingExecutor(noNet);

    const result = await createSystemMetricsHandler(executor)({
      response_format: "concise",
      include_temperature: false,
    });

    expect(firstText(result)).toMatch(/Network: no interfaces reported/);
  });

  it("returns the payload with BigInt fields as decimal strings plus data_age_ms for detailed", async () => {
    const { executor } = recordingExecutor(full);

    const result = await createSystemMetricsHandler(executor)({
      response_format: "detailed",
      include_temperature: true,
    });

    expect(JSON.parse(firstText(result))).toEqual({ ...fullAsStrings, data_age_ms: 0 });
    expect(result.structuredContent).toEqual({ ...fullAsStrings, data_age_ms: 0 });
  });

  it("returns an error result when the client throws", async () => {
    const result = await createSystemMetricsHandler(throwingExecutor("probe failed"))({
      response_format: "concise",
      include_temperature: false,
    });

    expect(result.isError).toBe(true);
    expect(firstText(result)).toMatch(/Failed to fetch system metrics/);
    expect(firstText(result)).toMatch(/probe failed/);
  });
});

describe("system_metrics temperature plausibility filter", () => {
  const energySensor = {
    name: "i915-pci-0a00 energy1",
    type: "GPU",
    current: { value: 350133.4, unit: "CELSIUS", status: "CRITICAL" },
    warning: null,
    critical: null,
  } as const;

  it("ignores implausible readings and recomputes the summary without them", async () => {
    const mixed = {
      metrics: {
        ...full.metrics,
        temperature: {
          sensors: [...full.metrics.temperature.sensors, energySensor],
          summary: {
            average: 4033.6,
            warningCount: 0,
            criticalCount: 2,
            hottest: {
              name: "i915-pci-0a00 energy1",
              current: { value: 350133.4, unit: "CELSIUS" },
            },
          },
        },
      },
      systemTime: full.systemTime,
    } satisfies SystemMetricsQuery;
    const { executor } = recordingExecutor(mixed);

    const result = await createSystemMetricsHandler(executor)({
      response_format: "concise",
      include_temperature: true,
    });

    const text = firstText(result);
    expect(text).toMatch(/avg 55\.5°C/);
    expect(text).toMatch(/0 critical/);
    expect(text).toMatch(/hottest: CPU Package 55\.5°C/);
    expect(text).toMatch(/1 non-temperature sensor\(s\) ignored/);
  });

  it("says so when every reading is implausible", async () => {
    const onlyEnergy = {
      metrics: {
        ...full.metrics,
        temperature: {
          sensors: [energySensor],
          summary: {
            average: 350133.4,
            warningCount: 0,
            criticalCount: 1,
            hottest: {
              name: "i915-pci-0a00 energy1",
              current: { value: 350133.4, unit: "CELSIUS" },
            },
          },
        },
      },
      systemTime: full.systemTime,
    } satisfies SystemMetricsQuery;
    const { executor } = recordingExecutor(onlyEnergy);

    const result = await createSystemMetricsHandler(executor)({
      response_format: "concise",
      include_temperature: true,
    });

    expect(firstText(result)).toMatch(/no plausible readings/);
  });
});

describe("system_metrics multi-sensor summary and clock", () => {
  function sensor(name: string, value: number, status: "NORMAL" | "WARNING" | "CRITICAL") {
    return {
      name,
      type: "DISK" as const,
      current: { value, unit: "CELSIUS" as const, status },
      warning: 60,
      critical: 70,
    };
  }

  it("names the hottest of several plausible sensors and counts their states", async () => {
    const sensors = [
      sensor("disk1", 40, "NORMAL"),
      sensor("nvme0", 71, "CRITICAL"),
      sensor("disk2", 62, "WARNING"),
    ];
    const several = {
      metrics: {
        ...full.metrics,
        temperature: { sensors, summary: full.metrics.temperature.summary },
      },
      systemTime: full.systemTime,
    } satisfies SystemMetricsQuery;
    const { executor } = recordingExecutor(several);

    const result = await createSystemMetricsHandler(executor)({
      response_format: "concise",
      include_temperature: true,
    });

    expect(firstText(result)).toContain(
      "Temperature: avg 57.7°C — 1 warning, 1 critical (hottest: nvme0 71.0°C)",
    );
  });

  it("notes when the server clock is not NTP-synchronized", async () => {
    const unsynced = {
      ...full,
      systemTime: { ...full.systemTime, useNtp: false },
    } satisfies SystemMetricsQuery;
    const { executor } = recordingExecutor(unsynced);

    const result = await createSystemMetricsHandler(executor)({
      response_format: "concise",
      include_temperature: false,
    });

    expect(firstText(result)).toMatch(
      /^As of 2026-06-06T16:00:08\.000Z \(America\/New_York, NTP off\):/,
    );
  });
});

describe("system_metrics outputSchema", () => {
  function declaredOutputSchema(): z.ZodType {
    const config = captureToolConfig((server) =>
      registerSystemMetrics(server, recordingExecutor(full).executor),
    );
    return config.outputSchema as z.ZodType;
  }

  it("validates structuredContent with temperature included, omitted, or null", async () => {
    const outputSchema = declaredOutputSchema();
    const withoutTemp: SystemMetricsQuery = {
      metrics: {
        cpu: null,
        memory: null,
        network: [{ ...eth0, operstate: null, utilizationPercent: null }],
      },
      systemTime: full.systemTime,
    };
    const nullTemp: SystemMetricsQuery = {
      metrics: { ...full.metrics, temperature: null },
      systemTime: full.systemTime,
    };

    const withTempResult = await createSystemMetricsHandler(recordingExecutor(full).executor)({
      response_format: "concise",
      include_temperature: true,
    });
    const withoutTempResult = await createSystemMetricsHandler(
      recordingExecutor(withoutTemp).executor,
    )({
      response_format: "concise",
      include_temperature: false,
    });
    const nullTempResult = await createSystemMetricsHandler(recordingExecutor(nullTemp).executor)({
      response_format: "detailed",
      include_temperature: true,
    });

    expect(outputSchema.safeParse(withTempResult.structuredContent).success).toBe(true);
    expect(outputSchema.safeParse(withoutTempResult.structuredContent).success).toBe(true);
    expect(outputSchema.safeParse(nullTempResult.structuredContent).success).toBe(true);
  });

  it("rejects structuredContent missing systemTime or malformed metrics", () => {
    const outputSchema = declaredOutputSchema();

    expect(
      outputSchema.safeParse({ metrics: { cpu: null, memory: null, network: [] }, data_age_ms: 0 })
        .success,
    ).toBe(false);
    expect(
      outputSchema.safeParse({
        metrics: { cpu: "bad", memory: null, network: [] },
        systemTime: full.systemTime,
        data_age_ms: 0,
      }).success,
    ).toBe(false);
  });
});

describe("system_metrics through a real client", () => {
  it("passes the SDK's outputSchema validation when the API sends numeric BigInts", async () => {
    const result = await callToolThroughClient({
      register: (server) => registerSystemMetrics(server, recordingExecutor(full).executor),
      name: "system_metrics",
      arguments: { include_temperature: true },
    });

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({ ...fullAsStrings, data_age_ms: 0 });
  });

  describe("with a numeric secret registered", () => {
    beforeEach(() => registerSecretValues(["1234"]));
    afterEach(() => clearSecretValues());

    it("keeps every digit of a BigInt counter that contains the secret", async () => {
      const result = await callToolThroughClient({
        register: (server) => registerSystemMetrics(server, recordingExecutor(full).executor),
        name: "system_metrics",
        arguments: { response_format: "detailed" },
      });

      const network = (result.structuredContent as typeof fullAsStrings).metrics.network;
      expect(network[0]?.bytesReceived).toBe("1234567890");
      expect(JSON.parse(firstText(result)).metrics.network[0].bytesReceived).toBe("1234567890");
    });
  });
});
