/**
 * Shared types for `codemie analytics sync`.
 */

export interface SyncReport {
  fileName: string;
  bytes: Buffer;
  /** Media type of `bytes`, as a target labels the delivered file; absent: `application/json`. */
  contentType?: string;
}

/**
 * The files of one run for one target, in delivery order. `notBuilt` names a whole part of the run — the OTLP files or
 * the JSON report — whose builder threw (the run fails, the marker stays); `warning` names a session not read (the
 * marker stays, the line stays `ok sent`); `leftOut` names what the run leaves out without keeping the marker for it
 * (named on the run's line; a run that delivers moves the marker when nothing else keeps it).
 */
export type SyncFiles = SyncReport[] & { notBuilt?: string; warning?: string; leftOut?: string };

export type IncludeExternalPolicy = 'windows' | 'always' | 'never';

/** A team git repository as a sync delivery target. `branch` unset means the remote's
 * default branch. `path` is a normalised posix-relative path within the repo (unset means
 * the repo root). */
export interface GitSettings {
  repoUrl: string;
  branch?: string;
  path?: string;
}

/**
 * Persisted sync settings, `getSyncSettingsPath()` (collector-compatible
 * `~/.codemie/analytics-sync.json`), as `install` writes them: at least one of `webhookUrl` /
 * `git` is present. A file `uninstall` left with `taskName` / `taskNames` alone loads as `null`.
 * `lookbackDays` is present only when the install command was given `--lookback-days`
 * explicitly, so the default (7) tracks CLI updates instead of being baked into the file.
 */
export interface SyncSettings {
  webhookUrl?: string;
  git?: GitSettings;
  /** Export format for every target. Only `'json'` is accepted for now. */
  format: 'json';
  includeExternal: IncludeExternalPolicy;
  at: string;
  lookbackDays?: number;
  /** Full scheduler task name, stored only when it differs from the platform default. */
  taskName?: string;
}

/** Raw flags accepted by `codemie analytics sync install`. */
export interface InstallOptions {
  webhook?: string;
  /** `--webhook-b64`: the webhook URL as base64url, as printed by `bootstrap`. */
  webhookB64?: string;
  gitRepo?: string;
  gitBranch?: string;
  gitPath?: string;
  format?: string;
  at?: string;
  lookbackDays?: string;
  includeExternal?: string;
  /** `--task-name`: full scheduler task name, used as-is on every platform. */
  taskName?: string;
  /** `--force`: overwrite an existing scheduler task that this tool does not own. */
  force?: boolean;
}

export type SyncStatus = 'ok' | 'skip' | 'fail';

export interface SyncResult {
  status: SyncStatus;
  category: string;
  detail: string;
}
