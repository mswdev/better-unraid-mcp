import type { CallToolResult } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { GraphQLExecutor } from "../graphql/client.js";
import { firstText, recordingShell } from "./_shared/test-support.js";
import { registerAllTools, TOOL_REGISTRATIONS } from "./registry.js";

interface Registration {
  name: string;
  hasConfig: boolean;
  hasHandler: boolean;
  annotations: unknown;
  hasOutputSchema: boolean;
  outputSchema: unknown;
  inputSchema: unknown;
}

/** A node of a tool's input schema as an MCP client sees it: an object, an array, or a leaf. */
interface JsonSchemaNode {
  description?: string;
  properties?: Record<string, JsonSchemaNode>;
  items?: JsonSchemaNode;
}

/** Converts a tool's zod input schema to the JSON Schema clients receive. */
function inputJsonSchema(inputSchema: unknown): JsonSchemaNode {
  return z.toJSONSchema(inputSchema as z.ZodType, { io: "input" }) as JsonSchemaNode;
}

/**
 * Lists the path of every property under `node` that has no description. It
 * descends into nested objects and array items, so `changes[].id` is audited
 * as well as `changes`.
 */
function undescribedPaths(node: JsonSchemaNode, path: string): string[] {
  const inItems = node.items ? undescribedPaths(node.items, `${path}[]`) : [];
  const inProperties = Object.entries(node.properties ?? {}).flatMap(([name, child]) => {
    const childPath = `${path}.${name}`;
    const own = child.description?.trim() ? [] : [childPath];
    return [...own, ...undescribedPaths(child, childPath)];
  });
  return [...inItems, ...inProperties];
}

function fakeServer() {
  const registrations: Registration[] = [];
  return {
    registrations,
    server: {
      registerTool: (
        name: string,
        config: { annotations?: unknown; outputSchema?: unknown; inputSchema?: unknown },
        handler: unknown,
      ) => {
        registrations.push({
          name,
          hasConfig: typeof config === "object" && config !== null,
          hasHandler: typeof handler === "function",
          annotations: config?.annotations,
          hasOutputSchema: config?.outputSchema !== undefined,
          outputSchema: config?.outputSchema,
          inputSchema: config?.inputSchema,
        });
      },
    },
  };
}

const noopClient: GraphQLExecutor = { execute: async () => ({}) as never };

// biome-ignore lint/suspicious/noExplicitAny: minimal structural fake for registration.
function registerAll(server: any, readOnly = false): void {
  registerAllTools(server, { client: noopClient, shell: null, readOnly, schemaApiVersion: null });
}

describe("registerAllTools", () => {
  it("registers system_info with a config and handler", () => {
    const { server, registrations } = fakeServer();

    registerAll(server);

    const info = registrations.find((registration) => registration.name === "system_info");
    expect(info).toBeDefined();
    expect(info?.hasConfig).toBe(true);
    expect(info?.hasHandler).toBe(true);
  });

  it("registers vm_list as read-only", () => {
    const { server, registrations } = fakeServer();

    registerAll(server);

    const list = registrations.find((registration) => registration.name === "vm_list");
    expect(list?.hasHandler).toBe(true);
    expect(list?.annotations).toMatchObject({ readOnlyHint: true });
  });

  it("registers vm_action as destructive", () => {
    const { server, registrations } = fakeServer();

    registerAll(server);

    const action = registrations.find((registration) => registration.name === "vm_action");
    expect(action?.hasHandler).toBe(true);
    expect(action?.annotations).toMatchObject({ destructiveHint: true });
  });

  it("registers array_action as destructive and not read-only", () => {
    const { server, registrations } = fakeServer();

    registerAll(server);

    const action = registrations.find((registration) => registration.name === "array_action");
    expect(action?.hasHandler).toBe(true);
    expect(action?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
    });
  });

  it("registers parity_check as destructive and not read-only", () => {
    const { server, registrations } = fakeServer();

    registerAll(server);

    const check = registrations.find((registration) => registration.name === "parity_check");
    expect(check?.hasHandler).toBe(true);
    expect(check?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
    });
  });

  it("registers the three notification reads as read-only", () => {
    const { server, registrations } = fakeServer();
    registerAll(server);
    for (const name of ["notification_overview", "notification_list", "notification_alerts"]) {
      const reg = registrations.find((r) => r.name === name);
      expect(reg?.hasHandler).toBe(true);
      expect(reg?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    }
  });

  it("registers notification_archive/create/recalculate as ungated non-destructive writes", () => {
    const { server, registrations } = fakeServer();
    registerAll(server);
    for (const name of [
      "notification_archive",
      "notification_create",
      "notification_recalculate",
    ]) {
      const reg = registrations.find((r) => r.name === name);
      expect(reg?.hasHandler).toBe(true);
      expect(reg?.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      });
    }
  });

  it("registers notification_delete as destructive", () => {
    const { server, registrations } = fakeServer();
    registerAll(server);
    const reg = registrations.find((r) => r.name === "notification_delete");
    expect(reg?.hasHandler).toBe(true);
    expect(reg?.annotations).toMatchObject({ destructiveHint: true });
  });

  it("registers plugin_list as read-only", () => {
    const { server, registrations } = fakeServer();
    registerAll(server);
    const reg = registrations.find((r) => r.name === "plugin_list");
    expect(reg?.hasHandler).toBe(true);
    expect(reg?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    });
  });

  it("registers plugin_add/plugin_remove as destructive", () => {
    const { server, registrations } = fakeServer();
    registerAll(server);
    for (const name of ["plugin_add", "plugin_remove"]) {
      const reg = registrations.find((r) => r.name === name);
      expect(reg?.hasHandler).toBe(true);
      expect(reg?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    }
  });

  it("registers the observability reads as read-only", () => {
    const { server, registrations } = fakeServer();
    registerAll(server);
    for (const name of ["log_list", "log_read", "system_metrics"]) {
      const reg = registrations.find((r) => r.name === name);
      expect(reg?.hasHandler).toBe(true);
      expect(reg?.annotations).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      });
    }
  });

  it("registers ups_status as read-only", () => {
    const { server, registrations } = fakeServer();
    registerAll(server);
    const reg = registrations.find((r) => r.name === "ups_status");
    expect(reg?.hasHandler).toBe(true);
    expect(reg?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    });
  });
});

describe("registerAllTools host-level tools", () => {
  it("registers mover_status as read-only", () => {
    const { server, registrations } = fakeServer();
    registerAll(server);
    const reg = registrations.find((r) => r.name === "mover_status");
    expect(reg?.hasHandler).toBe(true);
    expect(reg?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    });
  });

  it("registers docker_stats and file_read as read-only even without SSH", () => {
    const { server, registrations } = fakeServer();
    registerAll(server);
    for (const name of ["docker_stats", "file_read"]) {
      const reg = registrations.find((r) => r.name === name);
      expect(reg?.hasHandler).toBe(true);
      expect(reg?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    }
  });

  it("registers shell_exec as destructive and open-world", () => {
    const { server, registrations } = fakeServer();
    registerAll(server);
    const reg = registrations.find((r) => r.name === "shell_exec");
    expect(reg?.hasHandler).toBe(true);
    expect(reg?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
    });
  });

  it("registers 67 tools in total", () => {
    const { server, registrations } = fakeServer();
    registerAll(server);
    expect(registrations).toHaveLength(67);
  });
});

describe("registerAllTools SSH user wiring", () => {
  it("passes the configured SSH user through to user_script_run's refusal", async () => {
    const handlers = new Map<string, (args: unknown) => Promise<CallToolResult>>();
    const server = {
      registerTool: (
        name: string,
        _config: unknown,
        handler: (args: unknown) => Promise<CallToolResult>,
      ) => {
        handlers.set(name, handler);
      },
      // No elicitation support, so the gate refuses instead of prompting.
      server: { getClientCapabilities: () => undefined },
    };
    const { shell, calls } = recordingShell({ stdout: "", stderr: "", exitCode: 0 });

    registerAllTools(server as never, {
      client: noopClient,
      shell,
      readOnly: false,
      schemaApiVersion: null,
      sshUser: "scripts-bot",
    });
    const run = handlers.get("user_script_run");
    const result = await run?.({
      response_format: "concise",
      name: "backup",
      args: [],
      timeout_seconds: 60,
    });

    expect(result && firstText(result)).toContain('run as the SSH user "scripts-bot"');
    expect(calls).toHaveLength(0);
  });
});

describe("registerAllTools raw GraphQL tools", () => {
  it("registers graphql_query as read-only and graphql_mutation as destructive", () => {
    const { server, registrations } = fakeServer();
    registerAll(server);
    const query = registrations.find((r) => r.name === "graphql_query");
    expect(query?.hasHandler).toBe(true);
    expect(query?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    const mutation = registrations.find((r) => r.name === "graphql_mutation");
    expect(mutation?.hasHandler).toBe(true);
    expect(mutation?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  });
});

describe("registerAllTools mover_action", () => {
  it("registers mover_action as destructive", () => {
    const { server, registrations } = fakeServer();

    registerAll(server);

    const reg = registrations.find((r) => r.name === "mover_action");
    expect(reg?.hasHandler).toBe(true);
    expect(reg?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  });
});

describe("registerAllTools system_power", () => {
  it("registers system_power as destructive", () => {
    const { server, registrations } = fakeServer();

    registerAll(server);

    const reg = registrations.find((r) => r.name === "system_power");
    expect(reg?.hasHandler).toBe(true);
    expect(reg?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  });
});

describe("read-only mode", () => {
  it("registers only read-only tools when readOnly is true", () => {
    const { server, registrations } = fakeServer();

    registerAll(server, true);

    expect(registrations).toHaveLength(36);
    for (const registration of registrations) {
      expect(registration.annotations).toMatchObject({ readOnlyHint: true });
    }
  });

  it("isMutating mirrors readOnlyHint for every entry", () => {
    for (const entry of TOOL_REGISTRATIONS) {
      const { server, registrations } = fakeServer();

      // biome-ignore lint/suspicious/noExplicitAny: minimal structural fake for registration.
      entry.register(server as any, {
        client: noopClient,
        shell: null,
        readOnly: false,
        schemaApiVersion: null,
      });

      expect(registrations).toHaveLength(1);
      const annotations = registrations[0].annotations as { readOnlyHint?: boolean };
      expect(entry.isMutating).toBe(annotations.readOnlyHint !== true);
    }
  });
});

describe("annotation audit", () => {
  it("every tool declares the full annotation set", () => {
    for (const entry of TOOL_REGISTRATIONS) {
      const { server, registrations } = fakeServer();

      // biome-ignore lint/suspicious/noExplicitAny: minimal structural fake for registration.
      entry.register(server as any, {
        client: noopClient,
        shell: null,
        readOnly: false,
        schemaApiVersion: null,
      });

      const annotations = registrations[0].annotations as Record<string, unknown>;
      for (const hint of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]) {
        expect(typeof annotations[hint], `${registrations[0].name} is missing ${hint}`).toBe(
          "boolean",
        );
      }
    }
  });
});

describe("input schema audit", () => {
  it("every tool parameter has a description, including nested ones", () => {
    const { server, registrations } = fakeServer();

    registerAll(server);

    const undescribed = registrations.flatMap((registration) =>
      undescribedPaths(inputJsonSchema(registration.inputSchema), registration.name),
    );
    expect(undescribed).toEqual([]);
  });
});

/** Lists JSON Schema paths that represent untyped `z.unknown()` nodes. */
function untypedOutputPaths(node: Record<string, unknown>, path: string): string[] {
  const hasType =
    node.type !== undefined ||
    node.anyOf !== undefined ||
    node.oneOf !== undefined ||
    node.allOf !== undefined ||
    node.enum !== undefined ||
    node.const !== undefined;
  const own = hasType ? [] : [path];
  const items = node.items as Record<string, unknown> | undefined;
  const inItems = items ? untypedOutputPaths(items, `${path}[]`) : [];
  const props = (node.properties as Record<string, Record<string, unknown>> | undefined) ?? {};
  const inProps = Object.entries(props).flatMap(([name, child]) =>
    untypedOutputPaths(child, `${path}.${name}`),
  );
  const anyOf = (node.anyOf as Array<Record<string, unknown>> | undefined) ?? [];
  const inAnyOf = anyOf.flatMap((variant, index) =>
    untypedOutputPaths(variant, `${path}|${index}`),
  );
  return [...own, ...inItems, ...inProps, ...inAnyOf];
}

describe("structured output tools", () => {
  it("only the four structured reads declare a tight outputSchema with no untyped nodes", () => {
    const { server, registrations } = fakeServer();
    const expected = new Set([
      "system_health",
      "system_metrics",
      "array_status",
      "docker_container_list",
    ]);

    registerAll(server);

    const declared = registrations.filter((r) => r.hasOutputSchema).map((r) => r.name);
    expect(new Set(declared)).toEqual(expected);
    for (const name of expected) {
      const reg = registrations.find((r) => r.name === name);
      expect(reg?.outputSchema).toBeDefined();
      const jsonSchema = z.toJSONSchema(reg?.outputSchema as z.ZodType, {
        io: "output",
      }) as Record<string, unknown>;
      expect(untypedOutputPaths(jsonSchema, name)).toEqual([]);
    }
  });
});
