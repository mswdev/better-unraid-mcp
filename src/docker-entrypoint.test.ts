import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ENTRYPOINT_PATH = fileURLToPath(new URL("../docker/entrypoint.sh", import.meta.url));
const EXECUTABLE_MODE = 0o755;
const STARTED_STATUS = 0;
const REFUSED_STATUS = 1;
const STARTED_OUTPUT = "started\n";
const ROOT_ID = "0";
const OTHER_USER_ID = "1000";
const UNRAID_USERS_GROUP_ID = "100";

const FAKE_COMMANDS: Record<string, string[]> = {
  id: ['if [ "$*" = "-u" ]; then echo 0; else echo 1000; fi'],
  stat: [
    '[ "$1" = "-c" ] || exit 2',
    'if [ "$3" = "$TAILSCALE_STATE_DIR" ]; then uid=$FAKE_UID; gid=$FAKE_GID; else uid=0; gid=0; fi',
    'case "$2" in %u) echo "$uid" ;; %u:%g) echo "$uid:$gid" ;; *) exit 2 ;; esac',
  ],
  find: [
    '[ "$2 $3 $4 $5" = "-maxdepth 0 -perm /go+w" ] || { echo "unexpected find $*" >&2; exit 2; }',
    'if [ "$1" = "$TAILSCALE_STATE_DIR" ] && [ "$FAKE_GO_WRITABLE" = 1 ]; then echo "$1"; fi',
    "exit 0",
  ],
  chown: ["exit 0"],
  chmod: ["exit 0"],
  "su-exec": ["shift", 'exec "$@"'],
};

interface FakeStateFolder {
  path: string;
  ownerId: string;
  groupId: string;
  isGroupOrOtherWritable: boolean;
}

function writeFakeCommands(binDirectory: string): void {
  for (const [name, lines] of Object.entries(FAKE_COMMANDS)) {
    const script = ["#!/bin/sh", ...lines, ""].join("\n");
    writeFileSync(join(binDirectory, name), script, { mode: EXECUTABLE_MODE });
  }
}

function runEntrypoint(binDirectory: string, folder: FakeStateFolder) {
  return spawnSync("/bin/sh", [ENTRYPOINT_PATH, "echo", "started"], {
    encoding: "utf8",
    env: {
      PATH: `${binDirectory}:/usr/bin:/bin`,
      TAILSCALE_STATE_DIR: folder.path,
      FAKE_UID: folder.ownerId,
      FAKE_GID: folder.groupId,
      FAKE_GO_WRITABLE: folder.isGroupOrOtherWritable ? "1" : "0",
    },
  });
}

function refusalMessage(stateDirectory: string): string {
  return `better-unraid-mcp-entrypoint: the Tailscale state folder ${stateDirectory} must be owned by root and writable only by root\n`;
}

describe("docker/entrypoint.sh Tailscale state folder check", () => {
  let workDirectory: string;
  let binDirectory: string;
  let stateDirectory: string;

  beforeAll(() => {
    workDirectory = mkdtempSync(join(tmpdir(), "docker-entrypoint-"));
    binDirectory = join(workDirectory, "bin");
    stateDirectory = join(workDirectory, "state");
    mkdirSync(binDirectory);
    mkdirSync(stateDirectory);
    writeFakeCommands(binDirectory);
  });

  afterAll(() => {
    rmSync(workDirectory, { recursive: true, force: true });
  });

  it("starts the command when root owns the folder with another group and only root can write", () => {
    const folder = {
      path: stateDirectory,
      ownerId: ROOT_ID,
      groupId: UNRAID_USERS_GROUP_ID,
      isGroupOrOtherWritable: false,
    };

    const run = runEntrypoint(binDirectory, folder);

    expect(run.status).toBe(STARTED_STATUS);
    expect(run.stdout).toBe(STARTED_OUTPUT);
    expect(run.stderr).toBe("");
  });

  it.each([
    {
      reason: "another user owns the folder",
      ownerId: OTHER_USER_ID,
      groupId: OTHER_USER_ID,
      isGroupOrOtherWritable: false,
    },
    {
      reason: "root:root owns the folder and group or others can write",
      ownerId: ROOT_ID,
      groupId: ROOT_ID,
      isGroupOrOtherWritable: true,
    },
    {
      reason: "root owns the folder with another group and group or others can write",
      ownerId: ROOT_ID,
      groupId: UNRAID_USERS_GROUP_ID,
      isGroupOrOtherWritable: true,
    },
  ])("refuses to start when $reason", ({ ownerId, groupId, isGroupOrOtherWritable }) => {
    const folder = { path: stateDirectory, ownerId, groupId, isGroupOrOtherWritable };

    const run = runEntrypoint(binDirectory, folder);

    expect(run.status).toBe(REFUSED_STATUS);
    expect(run.stdout).toBe("");
    expect(run.stderr).toBe(refusalMessage(stateDirectory));
  });

  it("starts the command without checking a state folder that does not exist", () => {
    const folder = {
      path: join(workDirectory, "missing"),
      ownerId: OTHER_USER_ID,
      groupId: OTHER_USER_ID,
      isGroupOrOtherWritable: true,
    };

    const run = runEntrypoint(binDirectory, folder);

    expect(run.status).toBe(STARTED_STATUS);
    expect(run.stdout).toBe(STARTED_OUTPUT);
    expect(run.stderr).toBe("");
  });
});
