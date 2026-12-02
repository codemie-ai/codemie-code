/**
 * The object of a collection mode: every part of the CLI that collects, exports, installs, removes or diagnoses
 * analytics differently by mode takes its part from one `AnalyticsCollection`.
 */
import type { CollectionPolicy } from '@/agents/core/types.js';
import type { ExportSource, SyncSettings } from '../../analytics/sync/types.js';
import type { FoundSyncJob, JobCommand, Scheduler } from '../../analytics/sync/scheduler/index.js';
import type { DoctorPlan } from '../../proxy/doctor/plan.js';
import type { ProxyStartOptions } from '../../proxy/start.js';
import type { ProxyRestartOptions } from '../../proxy/restart.js';
import type { AnalyticsDestination } from './destination.js';

/** What one install step did: `skipped` — it had nothing to do; `absent` — its client is not on this machine. */
export interface StepOutcome {
  name: string;
  state: 'done' | 'skipped' | 'absent';
  note?: string;
}

/** One step of a mode's install, run before the job is registered and undone when the install fails after it. */
export interface InstallStep {
  name: string;
  apply(): Promise<StepOutcome>;
  undo(): Promise<void>;
}

export interface InstallPlan {
  /** The steps for the settings the install is about to write; `resolveNode` gives the Node they record. */
  steps(settings: SyncSettings, resolveNode: () => Promise<string>): InstallStep[];
  /**
   * The command the mode's job runs, given the install's own command; `resolveNode` gives the Node it records;
   * `stoodDown` — the plan's conclusion stood down.
   */
  jobCommand(cmd: JobCommand, resolveNode: () => Promise<string>, stoodDown: boolean): Promise<JobCommand>;
  /** Settings fields the mode adds, given the job's command; `stoodDown` — the plan's conclusion stood down. */
  settingsExtras(job: { node: string; entry: string }, stoodDown: boolean): Partial<SyncSettings>;
  /**
   * The summary lines of the steps' outcomes, or the failure that ends the install. `standDown` — the plan asks for
   * none of its changes: the install undoes the plan's steps, saves of the plan's settings only what its
   * `settingsExtras` answers for a stand-down, and prints the summary; `undoFailed` is what the install prints instead
   * when a step of the plan could not be undone.
   */
  conclude(outcomes: StepOutcome[]): {
    summary: string[];
    failure?: string;
    standDown?: { undoFailed: string };
    /** A client found on the machine could not be set up. */
    partial?: true;
  };
}

export type { FoundSyncJob };

/** A job name the uninstall asks to remove; `seen` — the search found a job of that name. */
export interface AskedJob {
  name: string;
  seen: boolean;
}

export interface UninstallPlan {
  /** The names of the jobs to unregister, given the loaded settings and the search of the sync jobs. */
  jobNames(settings: SyncSettings | null, find: () => Promise<FoundSyncJob[]>): Promise<AskedJob[]>;
  /** The summary lines of what was removed: `jobs` — the names unregistered; `settings` — the settings file deleted. */
  summary(removed: { asked: AskedJob[]; jobs: string[]; settings: boolean }): string[];
}

/**
 * What `sync status` hands the mode's status lines: `job` — the scheduler of the saved name; `settings` — the loaded
 * sync settings; `resolveIdentity` — the sync email, rejecting when there is none.
 */
export interface StatusContext {
  job: Scheduler;
  settings: SyncSettings;
  resolveIdentity(): Promise<string>;
}

/**
 * What a `proxy connect` that left the local mode finishes or undoes. `finish` once the connect wired a client:
 * `wired` — the connect targets (keys of `ConnectTargets`) whose writer succeeded; what the leave only set aside is
 * removed for good then. `restore` on every way the connect ends with nothing wired — a later question declined, every
 * target skipped or failed, an error that ends the process: the machine is a local one again. Neither throws.
 */
export interface ConnectLeave {
  finish(wired: ReadonlySet<string>): Promise<void>;
  restore(): Promise<void>;
}

export interface AnalyticsCollection {
  /** The policy the hook adapters collect under. */
  hookPolicy(): CollectionPolicy;
  /**
   * Where this process's analytics go: the session proxy's destination when the launch carries one, else the
   * background daemon's; `null` when there is none (the local mode, or no profile to name).
   */
  destination(): Promise<AnalyticsDestination | null>;
  /** Brings up the daemon a hook or a launched agent needs. */
  launcher: (agentName: string, event?: string) => Promise<void>;
  /** The files the daily sync delivers. */
  exportSource(): ExportSource;
  install: InstallPlan;
  uninstall: UninstallPlan;
  /**
   * The mode's own removal around the uninstall's: it calls `removeInstall` once, and answers whether its own removal
   * took anything away.
   */
  teardown(removeInstall: () => Promise<void>): Promise<boolean>;
  /** The lines `sync status` prints after its first line. */
  statusLines(context: StatusContext): string[] | Promise<string[]>;
  doctor: DoctorPlan;
  /** Refuses a `proxy` command the mode does not allow; returns when it may run. */
  guardProxyCommand(name: 'disconnect'): void;
  /**
   * The mode's part before `proxy connect` touches anything: `targets` — the connect targets the form asks for (keys of
   * `ConnectTargets`); `yes` — `--yes` was given. `null` when the developer declined: the connect ends with nothing
   * changed. Throws when it may not run.
   */
  beforeConnect(request: { targets: readonly string[]; yes: boolean }): Promise<ConnectLeave | null>;
  /** What `proxy start` and `proxy restart` do. */
  daemon: {
    start(opts: ProxyStartOptions): Promise<void>;
    restart(opts: ProxyRestartOptions): Promise<void>;
  };
}
