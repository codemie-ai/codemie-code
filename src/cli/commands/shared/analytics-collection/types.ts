/**
 * The object of the collection: the hook path takes its part from one
 * `AnalyticsCollection`, so a session-proxy launch can answer with its own destination and policy, and a machine whose
 * background destination is the local folder with the local side's. The optional members are the local side's alone:
 * where one is absent a command runs its own code for a machine with a CodeMie backend.
 */
import type { CollectionPolicy } from '@/agents/core/types.js';
import type { Scheduler } from '../../analytics/sync/scheduler/index.js';
import type { AnalyticsDestination, AnalyticsIntake } from './destination.js';

/** What `proxy start` / `proxy restart` run in place of a profile's daemon. */
export interface CollectionDaemon {
  start(opts: { port?: string }): Promise<void>;
  restart(): Promise<void>;
}

/** What `analytics sync status` hands the status lines. */
export interface CollectionStatusContext {
  /** The sync email, resolved when a line names it; throws when there is none. */
  resolveIdentity(): Promise<string>;
  /** The scheduler of the job's saved name. */
  job: Scheduler;
}

/** One row of a doctor section: what was found, and the step that fixes it when it is a problem. */
export interface CollectionDoctorRow {
  status: 'ok' | 'info' | 'warn' | 'error';
  message: string;
  hint?: string;
}

/** A section the doctor commands print in place of the project findings. */
export interface CollectionDoctorSection {
  title: string;
  rows: CollectionDoctorRow[];
}

export interface AnalyticsCollection {
  /** The policy the hook adapters collect under. */
  hookPolicy(): CollectionPolicy;
  /**
   * Where this process's analytics go: the session proxy's destination when the launch carries one, else the
   * background daemon's; `null` when there is none (no profile to name, or the local folder).
   */
  destination(): Promise<AnalyticsDestination | null>;
  /** Brings up the daemon a hook or a launched agent needs. */
  launcher: (agentName: string, event?: string) => Promise<void>;
  /**
   * The intake a hook of this collection posts to: the local daemon's, `null` when the daemon state is not a local
   * daemon's (a batch with no intake is neither posted nor committed).
   */
  intake?(): Promise<AnalyticsIntake | null>;
  /** The collection's own daemon, started by `proxy start` / `restart` without `--profile`. */
  daemon?: CollectionDaemon;
  /** The lines `analytics sync status` prints after its first. */
  statusLines?(context: CollectionStatusContext): Promise<string[]>;
  /**
   * The sentence a command prints where it needs a project destination and the background destination is the local
   * folder.
   */
  noProjectDestination?: string;
  /** What `proxy status`, `proxy doctor`, `proxy analytics status` and `codemie doctor` print for the destination. */
  doctorSections?(): Promise<CollectionDoctorSection[]>;
  /** The per-session lines those commands print. */
  sessionLines?(): Promise<string[]>;
  /**
   * The clients' entries and the record, around `sync uninstall`'s own removal (`removeInstall`); answers whether it
   * took anything away.
   */
  teardown?(removeInstall: () => Promise<void>): Promise<boolean>;
}
