import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ENTRYPOINT_PATH = fileURLToPath(new URL("../docker/entrypoint.sh", import.meta.url));
const SHELL_PATH = "/bin/sh";
const EXECUTABLE_MODE = 0o755;
const SCRIPT_TIMEOUT_MS = 10_000;
const STARTED_STATUS = 0;
const REFUSED_STATUS = 1;
const ROOT_ID = "0";
const NODE_ID = "1000";
const ROOT_OWNER = "0:0";
const NODE_OWNER = "1000:1000";
const ROOT_WITH_UNRAID_USERS_GROUP = "0:100";
const NODE_WITH_ROOT_GROUP = "1000:0";
const NODE_WITH_UNRAID_USERS_GROUP = "1000:100";
const UNRAID_NOBODY_WITH_NODE_GROUP = "99:1000";
const VOLUME_ROOT = "/data";
const DATA_DIR = "/data/server";
const COMMAND = ["server", "--title", "Unraid MCP server"] as const;
const READ_ONLY_COMMANDS = ["id", "stat", "find", "realpath"];
const MESSAGE_PREFIX = "better-unraid-mcp-entrypoint:";

interface FakeFolder {
  path: string;
  owner: string;
  identity: string;
  isGroupOrOtherWritable: boolean;
  resolvedPath: string;
}

interface ScriptHarness {
  directory: string;
  binDirectory: string;
}

interface EntrypointStart {
  callerId: string;
  env: Record<string, string>;
  folders?: FakeFolder[];
  command?: string[];
}

interface EnvironmentCase {
  description: string;
  env: Record<string, string>;
}

interface ScriptRun {
  status: number | null;
  stdout: string;
  stderr: string;
  calls: string[];
}

function answerFromFolders(name: string, pathArgument: string, answer: string[]): string[] {
  return [
    "while IFS='|' read -r path uid gid identity writable resolved; do",
    `  [ "$path" = "${pathArgument}" ] || continue`,
    ...answer,
    "  exit 0",
    'done < "$FAKE_FOLDERS"',
    `echo "${name}: ${pathArgument}: No such file or directory" >&2`,
    "exit 1",
  ];
}

const FAKE_COMMANDS: Record<string, string[]> = {
  id: [
    'case "$*" in',
    '  -u) echo "$FAKE_CALLER_ID" ;;',
    `  "-u node" | "-g node") echo ${NODE_ID} ;;`,
    '  *) echo "id: unexpected arguments $*" >&2; exit 2 ;;',
    "esac",
  ],
  stat: [
    '[ "$#" -eq 3 ] && [ "$1" = -c ] || { echo "stat: unexpected arguments $*" >&2; exit 2; }',
    ...answerFromFolders("stat", "$3", [
      '  case "$2" in',
      '    %u) echo "$uid" ;;',
      '    %g) echo "$gid" ;;',
      '    %u:%g) echo "$uid:$gid" ;;',
      '    %d:%i) echo "$identity" ;;',
      '    *) echo "stat: unexpected format $2" >&2; exit 2 ;;',
      "  esac",
    ]),
  ],
  find: [
    '[ "$#" -eq 5 ] && [ "$2 $3 $4 $5" = "-maxdepth 0 -perm /go+w" ] || { echo "find: unexpected arguments $*" >&2; exit 2; }',
    ...answerFromFolders("find", "$1", ['  [ "$writable" = no ] || echo "$path"']),
  ],
  realpath: [
    '[ "$#" -eq 1 ] || { echo "realpath: unexpected arguments $*" >&2; exit 2; }',
    ...answerFromFolders("realpath", "$1", ['  echo "$resolved"']),
  ],
  mkdir: ["exit 0"],
  chown: ["exit 0"],
  chmod: ["exit 0"],
  "su-exec": ["shift", 'exec "$@"'],
  server: ["exit 0"],
};

function fakeScript(name: string, lines: string[]): string {
  const recordCall = `{ printf '%s' '${name}'; for arg in "$@"; do printf ' <%s>' "$arg"; done; printf '\\n'; } >> "$FAKE_CALLS"`;
  return ["#!/bin/sh", recordCall, ...lines, ""].join("\n");
}

function folder(path: string, details: Partial<FakeFolder> = {}): FakeFolder {
  return {
    path,
    owner: ROOT_OWNER,
    identity: `fake-device:${path}`,
    isGroupOrOtherWritable: false,
    resolvedPath: path,
    ...details,
  };
}

const BASE_FOLDERS = [folder("/"), folder(VOLUME_ROOT), folder(DATA_DIR, { owner: NODE_OWNER })];

function folderTableLine(entry: FakeFolder): string {
  const [ownerId, groupId] = entry.owner.split(":");
  const writable = entry.isGroupOrOtherWritable ? "yes" : "no";
  return [entry.path, ownerId, groupId, entry.identity, writable, entry.resolvedPath].join("|");
}

function folderTable(overrides: FakeFolder[]): string {
  const folders = new Map(BASE_FOLDERS.map((entry) => [entry.path, entry]));
  for (const entry of overrides) {
    folders.set(entry.path, entry);
  }
  return [...folders.values()].map((entry) => `${folderTableLine(entry)}\n`).join("");
}

function createHarness(): ScriptHarness {
  const directory = mkdtempSync(join(tmpdir(), "docker-entrypoint-"));
  const binDirectory = join(directory, "bin");
  mkdirSync(binDirectory);
  for (const [name, lines] of Object.entries(FAKE_COMMANDS)) {
    writeFileSync(join(binDirectory, name), fakeScript(name, lines), { mode: EXECUTABLE_MODE });
  }
  return { directory, binDirectory };
}

function readCalls(callsPath: string): string[] {
  return readFileSync(callsPath, "utf8")
    .split("\n")
    .filter((line) => line !== "");
}

function runEntrypoint(harness: ScriptHarness, start: EntrypointStart): ScriptRun {
  const runDirectory = mkdtempSync(join(harness.directory, "run-"));
  const callsPath = join(runDirectory, "calls");
  const foldersPath = join(runDirectory, "folders");
  writeFileSync(callsPath, "");
  writeFileSync(foldersPath, folderTable(start.folders ?? []));
  const result = spawnSync(SHELL_PATH, [ENTRYPOINT_PATH, ...(start.command ?? COMMAND)], {
    encoding: "utf8",
    timeout: SCRIPT_TIMEOUT_MS,
    env: {
      ...start.env,
      PATH: harness.binDirectory,
      FAKE_CALLS: callsPath,
      FAKE_FOLDERS: foldersPath,
      FAKE_CALLER_ID: start.callerId,
    },
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    calls: readCalls(callsPath),
  };
}

function asRoot(env: Record<string, string>, folders: FakeFolder[] = []): EntrypointStart {
  return { callerId: ROOT_ID, env, folders };
}

function call(command: string, ...args: string[]): string {
  return [command, ...args.map((arg) => `<${arg}>`)].join(" ");
}

function actionsOf(run: ScriptRun): string[] {
  return run.calls.filter(
    (line) => !READ_ONLY_COMMANDS.some((name) => line.startsWith(`${name} `)),
  );
}

const ASK_CALLER_ID = call("id", "-u");
const RUN_AS_NODE = [call("su-exec", "node:node", ...COMMAND), call(...COMMAND)];

function createDataDir(path: string): string {
  return call("mkdir", "-p", path);
}

function giveToNode(path: string): string {
  return call("chown", "-h", "node:node", path);
}

function dataDirRefusal(reason: string): string {
  return `${MESSAGE_PREFIX} MCP_DATA_DIR must be a directory inside /data, for example /data/server, ${reason}\n`;
}

function linkedAncestorRefusal(ancestor: string): string {
  return dataDirRefusal(
    `written without links, but ${DATA_DIR} goes through a link at ${ancestor} or above it`,
  );
}

function stateFolderRefusal(path: string): string {
  return `${MESSAGE_PREFIX} the Tailscale state folder ${path} must be owned by root and writable only by root\n`;
}

function expectStarted(run: ScriptRun, actions: string[]): void {
  expect(run.status).toBe(STARTED_STATUS);
  expect(run.stdout).toBe("");
  expect(run.stderr).toBe("");
  expect(actionsOf(run)).toEqual(actions);
}

function expectRefused(run: ScriptRun, message: string, actions: string[]): void {
  expect(run.status).toBe(REFUSED_STATUS);
  expect(run.stdout).toBe("");
  expect(run.stderr).toBe(message);
  expect(actionsOf(run)).toEqual(actions);
}

function expectRefusedBeforeLookingAtDisk(run: ScriptRun, message: string): void {
  expectRefused(run, message, []);
  expect(run.calls).toEqual([ASK_CALLER_ID]);
}

describe("docker/entrypoint.sh", () => {
  let harness: ScriptHarness;

  beforeAll(() => {
    harness = createHarness();
  });

  afterAll(() => {
    rmSync(harness.directory, { recursive: true, force: true });
  });

  it("refuses to start without a command before asking who the caller is", () => {
    const start = { ...asRoot({ MCP_DATA_DIR: DATA_DIR }), command: [] };

    const run = runEntrypoint(harness, start);

    expectRefused(run, `${MESSAGE_PREFIX} no command to run\n`, []);
    expect(run.calls).toEqual([]);
  });

  it("runs the command unchanged and checks nothing when not started as root", () => {
    const start = { callerId: NODE_ID, env: { MCP_DATA_DIR: "/etc" } };

    const run = runEntrypoint(harness, start);

    expectStarted(run, [call(...COMMAND)]);
    expect(run.calls).toEqual([ASK_CALLER_ID, call(...COMMAND)]);
  });

  describe("as root, how MCP_DATA_DIR is written", () => {
    it.each(["/data", "/data/", "/data///"])("refuses %j as /data itself", (dataDir) => {
      const start = asRoot({ MCP_DATA_DIR: dataDir });

      const run = runEntrypoint(harness, start);

      expectRefusedBeforeLookingAtDisk(run, dataDirRefusal("not /data itself"));
    });

    it.each(["/srv/server", "/database", "/data-server/x", "data/server", "/", "  "])(
      "refuses %j as outside /data",
      (dataDir) => {
        const start = asRoot({ MCP_DATA_DIR: dataDir });

        const run = runEntrypoint(harness, start);

        expectRefusedBeforeLookingAtDisk(run, dataDirRefusal(`but ${dataDir} is outside /data`));
      },
    );

    it.each([
      "/data//server",
      "/data/./server",
      "/data/./server/",
      "/data/server/.",
      "/data/.",
      "/data/../etc",
      "/data/x/../server",
      "/data/server/..",
    ])("refuses %j for its empty, '.' or '..' part", (dataDir) => {
      const start = asRoot({ MCP_DATA_DIR: dataDir });

      const run = runEntrypoint(harness, start);

      const reason = `written without empty, '.' or '..' parts, but ${dataDir} has one`;
      expectRefusedBeforeLookingAtDisk(run, dataDirRefusal(reason));
    });

    it.each([
      "/data/.config",
      "/data/.tailscale_state",
      "/data/.tailscale_state/",
      "/data/.tailscale_state/certs",
    ])("refuses %j as a hidden folder or a folder inside one", (dataDir) => {
      const start = asRoot({ MCP_DATA_DIR: dataDir });

      const run = runEntrypoint(harness, start);

      const reason = `not a hidden folder such as /data/.tailscale_state or a folder inside one, but ${dataDir} is`;
      expectRefusedBeforeLookingAtDisk(run, dataDirRefusal(reason));
    });

    it.each([
      { stateDir: "/data/ts", dataDir: "/data/ts" },
      { stateDir: "/data/ts/", dataDir: "/data/ts" },
      { stateDir: "/data/ts/", dataDir: "/data/ts/server" },
      { stateDir: "/data/ts", dataDir: "/data/ts/" },
      { stateDir: "/data/ts", dataDir: "/data/ts/server" },
      { stateDir: "/data/server/ts", dataDir: "/data/server" },
      { stateDir: VOLUME_ROOT, dataDir: DATA_DIR },
    ])("refuses $dataDir when TAILSCALE_STATE_DIR is $stateDir", ({ stateDir, dataDir }) => {
      const start = asRoot({ MCP_DATA_DIR: dataDir, TAILSCALE_STATE_DIR: stateDir });

      const run = runEntrypoint(harness, start);

      const reason = `not the TAILSCALE_STATE_DIR folder ${stateDir}, a folder inside it or a folder that contains it, but ${dataDir} is`;
      expectRefusedBeforeLookingAtDisk(run, dataDirRefusal(reason));
    });

    it.each([
      { stateDir: "/data/ts", dataDir: "/data/tsx" },
      { stateDir: "/data/server-ts", dataDir: "/data/server" },
    ])("accepts $dataDir beside TAILSCALE_STATE_DIR $stateDir", ({ stateDir, dataDir }) => {
      const env = { MCP_DATA_DIR: dataDir, TAILSCALE_STATE_DIR: stateDir };
      const start = asRoot(env, [folder(dataDir, { owner: NODE_OWNER })]);

      const run = runEntrypoint(harness, start);

      expectStarted(run, [createDataDir(dataDir), ...RUN_AS_NODE]);
    });

    it("accepts it when TAILSCALE_STATE_DIR is empty, as an Unraid template passes it", () => {
      const start = asRoot({ MCP_DATA_DIR: DATA_DIR, TAILSCALE_STATE_DIR: "" });

      const run = runEntrypoint(harness, start);

      expectStarted(run, [createDataDir(DATA_DIR), ...RUN_AS_NODE]);
    });

    it.each([
      { dataDir: "/data/server/", createdDir: "/data/server" },
      { dataDir: "/data/apps/server", createdDir: "/data/apps/server" },
      { dataDir: "/data/mcp server", createdDir: "/data/mcp server" },
    ])("accepts $dataDir and creates $createdDir", ({ dataDir, createdDir }) => {
      const start = asRoot({ MCP_DATA_DIR: dataDir }, [folder(createdDir, { owner: NODE_OWNER })]);

      const run = runEntrypoint(harness, start);

      expectStarted(run, [createDataDir(createdDir), ...RUN_AS_NODE]);
    });
  });

  describe("as root, the Tailscale state folder", () => {
    let stateDirectory: string;
    let danglingLink: string;

    beforeAll(() => {
      stateDirectory = join(harness.directory, "state");
      danglingLink = join(harness.directory, "state-link");
      mkdirSync(stateDirectory);
      symlinkSync(join(harness.directory, "nowhere"), danglingLink);
    });

    function startWithStateFolder(stateDir: string, stateFolder: FakeFolder): EntrypointStart {
      return asRoot({ MCP_DATA_DIR: DATA_DIR, TAILSCALE_STATE_DIR: stateDir }, [stateFolder]);
    }

    it.each([
      { owner: ROOT_WITH_UNRAID_USERS_GROUP, description: "root with another group" },
      { owner: ROOT_OWNER, description: "root:root" },
    ])("starts when it is owned by $description and only root can write", ({ owner }) => {
      const start = startWithStateFolder(stateDirectory, folder(stateDirectory, { owner }));

      const run = runEntrypoint(harness, start);

      expectStarted(run, [createDataDir(DATA_DIR), ...RUN_AS_NODE]);
    });

    it("starts without checking a state folder that does not exist", () => {
      const missingDirectory = join(harness.directory, "missing");
      const start = asRoot({ MCP_DATA_DIR: DATA_DIR, TAILSCALE_STATE_DIR: missingDirectory });

      const run = runEntrypoint(harness, start);

      expectStarted(run, [createDataDir(DATA_DIR), ...RUN_AS_NODE]);
    });

    it.each([
      { description: "another user owns it", owner: NODE_OWNER, isGroupOrOtherWritable: false },
      {
        description: "another user in the root group owns it",
        owner: NODE_WITH_ROOT_GROUP,
        isGroupOrOtherWritable: false,
      },
      {
        description: "root:root owns it and group or others can write",
        owner: ROOT_OWNER,
        isGroupOrOtherWritable: true,
      },
      {
        description: "root owns it with another group and group or others can write",
        owner: ROOT_WITH_UNRAID_USERS_GROUP,
        isGroupOrOtherWritable: true,
      },
    ])(
      "refuses to start, before creating MCP_DATA_DIR, when $description",
      ({ owner, isGroupOrOtherWritable }) => {
        const start = startWithStateFolder(
          stateDirectory,
          folder(stateDirectory, { owner, isGroupOrOtherWritable }),
        );

        const run = runEntrypoint(harness, start);

        expectRefused(run, stateFolderRefusal(stateDirectory), []);
      },
    );

    it("checks a link that points nowhere instead of treating it as missing", () => {
      const start = startWithStateFolder(
        danglingLink,
        folder(danglingLink, { isGroupOrOtherWritable: true }),
      );

      const run = runEntrypoint(harness, start);

      expectRefused(run, stateFolderRefusal(danglingLink), []);
    });

    it("checks the folder TAILSCALE_STATE_DIR names when it ends in a slash", () => {
      const start = startWithStateFolder(
        `${stateDirectory}/`,
        folder(stateDirectory, { owner: NODE_OWNER }),
      );

      const run = runEntrypoint(harness, start);

      expectRefused(run, stateFolderRefusal(stateDirectory), []);
    });
  });

  describe("as root, handing MCP_DATA_DIR to node", () => {
    it("creates it and runs the command as node:node with its arguments intact", () => {
      const start = asRoot({ MCP_DATA_DIR: DATA_DIR });

      const run = runEntrypoint(harness, start);

      expectStarted(run, [createDataDir(DATA_DIR), ...RUN_AS_NODE]);
    });

    it.each([ROOT_OWNER, NODE_WITH_UNRAID_USERS_GROUP, UNRAID_NOBODY_WITH_NODE_GROUP])(
      "gives it to node when it is owned by %s",
      (owner) => {
        const start = asRoot({ MCP_DATA_DIR: DATA_DIR }, [folder(DATA_DIR, { owner })]);

        const run = runEntrypoint(harness, start);

        expectStarted(run, [createDataDir(DATA_DIR), giveToNode(DATA_DIR), ...RUN_AS_NODE]);
      },
    );

    it.each<EnvironmentCase>([
      { description: "unset", env: {} },
      { description: "empty", env: { MCP_DATA_DIR: "" } },
    ])("creates nothing and runs the command as node:node when it is $description", ({ env }) => {
      const start = asRoot(env);

      const run = runEntrypoint(harness, start);

      expectStarted(run, RUN_AS_NODE);
    });

    it("refuses to create it when a folder above it resolves somewhere else", () => {
      const folders = [
        folder("/", { resolvedPath: "/elsewhere" }),
        folder(VOLUME_ROOT, { resolvedPath: "/elsewhere/data" }),
      ];
      const start = asRoot({ MCP_DATA_DIR: DATA_DIR }, folders);

      const run = runEntrypoint(harness, start);

      const refusals = [linkedAncestorRefusal("/"), linkedAncestorRefusal(VOLUME_ROOT)];
      expect(refusals).toContain(run.stderr);
      expect(run.status).toBe(REFUSED_STATUS);
      expect(run.stdout).toBe("");
      expect(actionsOf(run)).toEqual([]);
    });

    it("refuses to hand it over when it resolves to another folder once created", () => {
      const folders = [
        folder(DATA_DIR, { owner: ROOT_OWNER, resolvedPath: "/data/.tailscale_state" }),
      ];
      const start = asRoot({ MCP_DATA_DIR: DATA_DIR }, folders);

      const run = runEntrypoint(harness, start);

      const reason = `written without links, '.' or '..', but ${DATA_DIR} leads to /data/.tailscale_state`;
      expectRefused(run, dataDirRefusal(reason), [createDataDir(DATA_DIR)]);
    });

    it("refuses to hand it over when it is the same folder as /data", () => {
      const sameAsVolumeRoot = { owner: ROOT_OWNER, identity: folder(VOLUME_ROOT).identity };
      const start = asRoot({ MCP_DATA_DIR: DATA_DIR }, [folder(DATA_DIR, sameAsVolumeRoot)]);

      const run = runEntrypoint(harness, start);

      expectRefused(run, dataDirRefusal("not /data itself"), [createDataDir(DATA_DIR)]);
    });
  });
});
