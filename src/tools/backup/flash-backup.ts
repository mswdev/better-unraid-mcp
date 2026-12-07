import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { ShellExecutor, ShellResult } from "../../shell/executor.js";
import {
  type ConfirmationGateResult,
  confirmSchema,
  requireRiskAcknowledgementInteractive,
} from "../_shared/confirmation/confirm.js";
import {
  createElicitationChannel,
  type ElicitationChannel,
} from "../_shared/confirmation/elicitation.js";
import { errorMessage } from "../_shared/errors/error-message.js";
import { humanizeBytes } from "../_shared/format-bytes.js";
import { progressContextFrom, startProgressHeartbeat } from "../_shared/progress.js";
import { quoteForShell } from "../_shared/quote-shell.js";
import { sshUnavailableError } from "../_shared/require-shell.js";
import {
  formatResponse,
  type ResponseFormat,
  responseFormatSchema,
  toolError,
} from "../_shared/respond.js";
import { validateExistingShareName } from "../_shared/share-name/share-name.js";

const TOOL_NAME = "flash_backup";

/** User shares live here; the share name is appended after validation (and always quoted). */
const USER_SHARES_ROOT = "/mnt/user";
const BACKUP_SUBDIR = "flash-backups";
const FLASH_ROOT = "/boot";
const CONFIG_SUBDIR = "config";
const ARCHIVE_PREFIX = "flash-backup";
const ARCHIVE_SUFFIX = ".tar.gz";

const PROBE_TIMEOUT_MS = 10_000;
/** A full-flash archive (bzroot, bzimage, … ≈ 2.6 GB on a real server) can take minutes. */
const ARCHIVE_TIMEOUT_MS = 900_000;
const VERIFY_TIMEOUT_MS = 300_000;
const PRUNE_TIMEOUT_MS = 30_000;

/** GNU tar exits 1 for "file changed as we read it" — the archive is still complete. */
const TAR_WARNING_EXIT_CODE = 1;

/** `tail -n +K` prints from line K, so the first archive to prune is keep + 1. */
const TAIL_OFFSET = 1;

/** Radix / padding for the UTC timestamp in archive names. */
const TWO_DIGITS = 2;

const SECRETS_WARNING =
  "⚠ The archive contains your Unraid license key, API keys, passwords, and network configuration — keep it on the array or encrypt it before copying it anywhere.";

type BackupScope = "config" | "full";

const inputSchema = z.object({
  response_format: responseFormatSchema,
  share: z
    .string()
    .min(1)
    .describe(
      "Existing user share to write the archive into: the plain name from share_list, not a path. Spaces are fine; quotes, `$`, backticks, `/`, and a leading `-` are refused.",
    ),
  full: z
    .boolean()
    .optional()
    .describe("`true` archives all of /boot; omitted or `false` archives /boot/config only."),
  keep: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      "Newest archives of this call's scope (config or full) to keep in the share's flash-backups folder, counting the new one; older archives of that scope are deleted and the other scope's are never touched. Omit to keep all.",
    ),
  confirm: confirmSchema,
  acknowledge_risk: z
    .boolean()
    .optional()
    .describe(
      "Set `true` only after the user accepts that the archive holds the license key, API keys, and passwords; needed on every call.",
    ),
});

/** The validated handler input. */
export interface FlashBackupArgs {
  response_format: ResponseFormat;
  share: string;
  full?: boolean;
  keep?: number;
  confirm?: boolean;
  acknowledge_risk?: boolean;
}

/** Collaborators; `now` is injectable so tests know the archive name. */
export interface FlashBackupDeps {
  shell: ShellExecutor | null;
  channel?: ElicitationChannel | null;
  now?: () => Date;
}

/** Everything the commands need, resolved once per call. */
interface BackupTarget {
  scope: BackupScope;
  directory: string;
  file: string;
}

/** What a successful run reports. */
interface BackupOutcome {
  path: string;
  scope: BackupScope;
  entries: number;
  bytes: number;
  pruned: string[];
  warnings: string | null;
}

function pad(value: number): string {
  return String(value).padStart(TWO_DIGITS, "0");
}

/**
 * Builds the archive file name: `flash-backup-<scope>-YYYYMMDD-HHMMSS.tar.gz` (UTC).
 *
 * @param scope - `config` for /boot/config only, `full` for the whole flash.
 * @param now - The timestamp to embed.
 * @returns The bare file name (no directory).
 * @example
 * archiveNameFor("config", new Date("2026-09-17T22:41:05Z")); // "flash-backup-config-20260917-224105.tar.gz"
 */
export function archiveNameFor(scope: BackupScope, now: Date): string {
  const date = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}`;
  const time = `${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
  return `${ARCHIVE_PREFIX}-${scope}-${date}-${time}${ARCHIVE_SUFFIX}`;
}

function targetFor(args: FlashBackupArgs, now: Date): BackupTarget {
  const scope: BackupScope = args.full ? "full" : "config";
  const directory = `${USER_SHARES_ROOT}/${args.share}/${BACKUP_SUBDIR}`;
  return { scope, directory, file: `${directory}/${archiveNameFor(scope, now)}` };
}

function refusalMessage(args: FlashBackupArgs): string {
  return `Refusing to back up the flash device: this writes an archive containing your license key, API keys, passwords, and network configuration to ${USER_SHARES_ROOT}/${args.share}/${BACKUP_SUBDIR}/. Re-call with "confirm": true and "acknowledge_risk": true to proceed. No changes were made.`;
}

function buildArchiveCommand(target: BackupTarget): string {
  const source = target.scope === "config" ? quoteForShell(CONFIG_SUBDIR) : ".";
  return `mkdir -p ${quoteForShell(target.directory)} && tar -czf ${quoteForShell(target.file)} -C ${quoteForShell(FLASH_ROOT)} ${source}`;
}

function buildVerifyCommand(target: BackupTarget): string {
  const file = quoteForShell(target.file);
  return `tar -tzf ${file} | wc -l && stat -c %s ${file}`;
}

/** Parses "<entries>\n<bytes>" from the verify command; null when malformed. */
function parseVerification(stdout: string): { entries: number; bytes: number } | null {
  const [entries, bytes] = stdout.trim().split("\n").map(Number);
  if (!Number.isInteger(entries) || !Number.isInteger(bytes)) {
    return null;
  }
  return { entries, bytes };
}

function isTarWarningOnly(result: ShellResult): boolean {
  return result.exitCode === TAR_WARNING_EXIT_CODE;
}

/**
 * The name prefix shared by every archive of one scope. Neither scope name is
 * a prefix of the other, so a config prefix can never match a full archive.
 */
function scopePrefix(scope: BackupScope): string {
  return `${ARCHIVE_PREFIX}-${scope}-`;
}

/**
 * True for a listed path that may be deleted: an archive of the target's scope
 * (the prefix re-check) that is not the archive this run just wrote.
 */
function isPrunable(path: string, target: BackupTarget): boolean {
  const prefix = `${target.directory}/${scopePrefix(target.scope)}`;
  return path.startsWith(prefix) && path.endsWith(ARCHIVE_SUFFIX) && path !== target.file;
}

/**
 * Lists then deletes archives of the target's scope beyond `keep`, returning
 * exactly what was removed. Archives are ranked by the UTC timestamp in their
 * names (zero-padded, so a byte-wise reverse sort is newest first), not by
 * modification time: a copied-back or clock-skewed file must not outrank the
 * new archive. Archives of the other scope are never listed, and the archive
 * just written is never deleted, even if a future-dated name outranks it.
 */
async function pruneOlder(
  shell: ShellExecutor,
  target: BackupTarget,
  keep: number,
): Promise<string[]> {
  const pattern = `${scopePrefix(target.scope)}*${ARCHIVE_SUFFIX}`;
  const listCommand = `ls -1 ${quoteForShell(target.directory)}/${pattern} | LC_ALL=C sort -r | tail -n +${keep + TAIL_OFFSET}`;
  const listing = await shell.execute(listCommand, PRUNE_TIMEOUT_MS);
  const victims = listing.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => isPrunable(line, target));
  if (victims.length === 0) {
    return [];
  }
  await shell.execute(`rm -f ${victims.map(quoteForShell).join(" ")}`, PRUNE_TIMEOUT_MS);
  return victims;
}

function renderSuccess(outcome: BackupOutcome): string {
  const lines = [
    `Flash backup written: ${outcome.path} (${outcome.entries} entries, ${humanizeBytes(outcome.bytes)}). Verified with tar -tzf.`,
    SECRETS_WARNING,
  ];
  if (outcome.warnings) {
    lines.push(`tar warning (archive verified complete): ${outcome.warnings}`);
  }
  if (outcome.pruned.length > 0) {
    lines.push(`Pruned ${outcome.pruned.length} older archive(s): ${outcome.pruned.join(", ")}`);
  }
  return lines.join("\n");
}

/** Runs probe → archive → verify → prune; returns a tool error at the first hard failure. */
async function runBackup(
  shell: ShellExecutor,
  args: FlashBackupArgs,
  target: BackupTarget,
): Promise<BackupOutcome | CallToolResult> {
  const probe = await shell.execute(
    `test -d ${quoteForShell(`${USER_SHARES_ROOT}/${args.share}`)}`,
    PROBE_TIMEOUT_MS,
  );
  if (probe.exitCode !== 0) {
    return toolError(
      `Share "${args.share}" does not exist under ${USER_SHARES_ROOT} — see share_list. No changes were made.`,
    );
  }
  const archived = await shell.execute(buildArchiveCommand(target), ARCHIVE_TIMEOUT_MS);
  if (archived.exitCode !== 0 && !isTarWarningOnly(archived)) {
    return toolError(`tar failed (exit ${archived.exitCode}): ${archived.stderr.trim()}`);
  }
  const verified = await shell.execute(buildVerifyCommand(target), VERIFY_TIMEOUT_MS);
  const parsed = verified.exitCode === 0 ? parseVerification(verified.stdout) : null;
  if (!parsed) {
    return toolError(
      `Archive verification failed for ${target.file} (exit ${verified.exitCode}): ${verified.stderr.trim()} — do not rely on this backup.`,
    );
  }
  const pruned = args.keep === undefined ? [] : await pruneOlder(shell, target, args.keep);
  const warnings = isTarWarningOnly(archived) ? archived.stderr.trim() : null;
  return { path: target.file, scope: target.scope, ...parsed, pruned, warnings };
}

function isToolResult(value: BackupOutcome | CallToolResult): value is CallToolResult {
  return "content" in value;
}

/**
 * Refuses, before anything runs, a share name that breaks the shared
 * existing-share rule (spaces allowed; quotes, `$`, backticks, `/`, `..`,
 * control characters, and a leading `-` refused).
 */
function invalidShareError(share: string): CallToolResult | null {
  const reason = validateExistingShareName(share);
  if (!reason) {
    return null;
  }
  return toolError(
    `Invalid share name "${share}": ${reason} Use the plain share name from share_list. No changes were made.`,
  );
}

/**
 * Creates the `flash_backup` handler bound to a shell executor.
 *
 * @param deps - Shell executor (null when SSH is unconfigured), elicitation channel, clock.
 * @returns An MCP handler that archives the flash device into a user share.
 * @example
 * const handler = createFlashBackupHandler({ shell });
 * await handler({ response_format: "concise", share: "backups", confirm: true, acknowledge_risk: true });
 */
export function createFlashBackupHandler(deps: FlashBackupDeps) {
  return async (args: FlashBackupArgs, extra?: unknown): Promise<ConfirmationGateResult> => {
    if (!deps.shell) {
      return sshUnavailableError();
    }
    const invalidShare = invalidShareError(args.share);
    if (invalidShare) {
      return invalidShare;
    }
    const refusal = await requireRiskAcknowledgementInteractive({
      flags: args,
      refusalMessage: refusalMessage(args),
      channel: deps.channel,
      context: { toolName: TOOL_NAME, args: { ...args }, extra },
    });
    if (refusal) {
      return refusal;
    }
    const target = targetFor(args, (deps.now ?? (() => new Date()))());
    const stopHeartbeat = startProgressHeartbeat(progressContextFrom(extra), {
      message: `Still archiving ${target.scope === "full" ? FLASH_ROOT : `${FLASH_ROOT}/${CONFIG_SUBDIR}`} to ${target.file}`,
    });
    try {
      const outcome = await runBackup(deps.shell, args, target);
      if (isToolResult(outcome)) {
        return outcome;
      }
      return formatResponse(args.response_format, renderSuccess(outcome), outcome);
    } catch (error) {
      const message = errorMessage(error);
      return toolError(`Failed to back up the flash device over SSH: ${message}`);
    } finally {
      stopHeartbeat();
    }
  };
}

/**
 * Registers the destructive `flash_backup` tool on the server.
 *
 * @param server - The MCP server to register the tool on.
 * @param shell - The SSH executor, or null when SSH is not configured.
 * @returns Nothing; registers the tool as a side effect.
 */
export function registerFlashBackup(server: McpServer, shell: ShellExecutor | null): void {
  server.registerTool(
    TOOL_NAME,
    {
      title: "Back Up Flash Device",
      description:
        "⚠ Archives the Unraid flash (USB boot) device over SSH into a user share: by default /boot/config only (settings, plugins, keys — a few hundred MB); `full: true` archives all of /boot (several GB, includes the OS images). Writes /mnt/user/<share>/flash-backups/flash-backup-<scope>-<UTC timestamp>.tar.gz, verifies it with `tar -tzf`, and reports size and entry count; `keep: N` keeps the newest N archives of the scope just written (including the new one), deletes older ones of that scope only (a config backup never prunes full archives, nor the reverse), and lists exactly what it removed. The archive CONTAINS your license key, API keys, passwords, and network config — it stays on your own array; never copy it off the server unencrypted. Requires `confirm: true` AND `acknowledge_risk: true`, plus SSH (UNRAID_SSH_*). Replaces the Unraid API's flash-backup mutation, which is an unimplemented stub.",
      inputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    createFlashBackupHandler({ shell, channel: createElicitationChannel(server) }),
  );
}
