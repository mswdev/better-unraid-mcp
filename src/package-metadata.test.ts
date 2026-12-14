import { describe, expect, it } from "vitest";
import {
  RAW_MAIN_URL,
  readManifestIconPath,
  readRepositoryFile,
  readRepositoryText,
  XML_COMMENT_START,
} from "./test-support.js";

const PNG_SIGNATURE_HEX = "89504e470d0a1a0a";
const PNG_SIGNATURE_LENGTH = 8;
const IHDR_WIDTH_OFFSET = 16;
const IHDR_HEIGHT_OFFSET = 20;
const IHDR_COLOR_TYPE_OFFSET = 25;
const COLOR_TYPE_RGBA = 6;
const ICON_SIZE_PIXELS = 512;
const REGISTRY_DESCRIPTION_MAX_LENGTH = 100;
const ICON_SOURCE_PATH = "assets/icon.svg";
const BUILD_SCRIPT_PATH = "scripts/build-mcpb.mjs";
const STAGED_ENTRIES_PATH = "scripts/mcpb-staged-entries.json";
const STAGED_COPY_CALL = /cpSync\(entry, `\$\{STAGE\}\/\$\{entry\}`/u;

function readStagedEntries(): string[] {
  return JSON.parse(readRepositoryText(STAGED_ENTRIES_PATH)) as string[];
}

function isStagedBy(entry: string, path: string): boolean {
  return path === entry || path.startsWith(`${entry}/`);
}

describe("package metadata", () => {
  it("points manifest.json at a 512x512 RGBA PNG", () => {
    const iconPath = readManifestIconPath();

    const icon = readRepositoryFile(iconPath);

    expect(icon.subarray(0, PNG_SIGNATURE_LENGTH).toString("hex")).toBe(PNG_SIGNATURE_HEX);
    expect(icon.readUInt32BE(IHDR_WIDTH_OFFSET)).toBe(ICON_SIZE_PIXELS);
    expect(icon.readUInt32BE(IHDR_HEIGHT_OFFSET)).toBe(ICON_SIZE_PIXELS);
    expect(icon[IHDR_COLOR_TYPE_OFFSET]).toBe(COLOR_TYPE_RGBA);
  });

  it("lists the same PNG in server.json with its size and a registry-length description", () => {
    const iconPath = readManifestIconPath();

    const server = JSON.parse(readRepositoryText("server.json")) as {
      description: string;
      icons: unknown;
    };

    expect(server.icons).toEqual([
      {
        src: `${RAW_MAIN_URL}${iconPath}`,
        mimeType: "image/png",
        sizes: [`${ICON_SIZE_PIXELS}x${ICON_SIZE_PIXELS}`],
      },
    ]);
    expect(server.description.length).toBeLessThanOrEqual(REGISTRY_DESCRIPTION_MAX_LENGTH);
  });

  it("keeps comments out of the icon source", () => {
    expect(readRepositoryText(ICON_SOURCE_PATH)).not.toContain(XML_COMMENT_START);
  });
});

describe("Claude Desktop bundle", () => {
  it("stages the manifest icon into the bundle", () => {
    const iconPath = readManifestIconPath();

    const stagedEntries = readStagedEntries();

    expect(stagedEntries.some((entry) => isStagedBy(entry, iconPath))).toBe(true);
  });

  it("copies each staged entry to the same path inside the bundle", () => {
    expect(readRepositoryText(BUILD_SCRIPT_PATH)).toMatch(STAGED_COPY_CALL);
  });
});
