/**
 * The object of the collection: the hook path takes its part from one
 * `AnalyticsCollection`, so a session-proxy launch can answer with its own destination and policy.
 */
import type { CollectionPolicy } from '@/agents/core/types.js';
import type { AnalyticsDestination } from './destination.js';

export interface AnalyticsCollection {
  /** The policy the hook adapters collect under. */
  hookPolicy(): CollectionPolicy;
  /**
   * Where this process's analytics go: the session proxy's destination when the launch carries one, else the
   * background daemon's; `null` when there is none (no profile to name).
   */
  destination(): Promise<AnalyticsDestination | null>;
  /** Brings up the daemon a hook or a launched agent needs. */
  launcher: (agentName: string, event?: string) => Promise<void>;
}
