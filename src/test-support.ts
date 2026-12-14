import { readFileSync } from "node:fs";

export const REPOSITORY_ROOT = new URL("../", import.meta.url);
export const RAW_MAIN_URL = "https://raw.githubusercontent.com/mswdev/better-unraid-mcp/main/";
export const XML_COMMENT_START = "<!--";

export function readRepositoryFile(path: string): Buffer {
  return readFileSync(new URL(path, REPOSITORY_ROOT));
}

export function readRepositoryText(path: string): string {
  return readRepositoryFile(path).toString("utf8");
}

export function readManifestIconPath(): string {
  const manifest = JSON.parse(readRepositoryText("manifest.json")) as { icon: string };
  return manifest.icon;
}
