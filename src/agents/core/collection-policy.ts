import type { CollectionPolicy } from './types.js';

/** Runs every step it is handed as the adapter gave it: the collection of a machine with a CodeMie backend. */
export class BackendPolicy implements CollectionPolicy {
  admit(_sessionId: string | undefined, gate: () => Promise<'continue' | 'stop' | 'retry-after-proxy-start'>): Promise<'continue' | 'stop' | 'retry-after-proxy-start'> {
    return gate();
  }

  async evidenceInputs<T>(build: () => Promise<T>): Promise<T | undefined> {
    return build();
  }

  authorize<T>(check: () => Promise<T>): Promise<T> {
    return check();
  }

  onUntracked(_sessionId: string | undefined, _byFilter: boolean, stopMarker: () => Promise<void>): Promise<void> {
    return stopMarker();
  }

  scopeCorruptReason(): string {
    return 'connector scope configuration is corrupt; repair it and reconnect';
  }

  /** An enforced event whose batch the intake did not take is blocked: the backend's events are never lost silently. */
  onBatchNotTaken(): 'block' | 'pass' {
    return 'block';
  }
}

/**
 * The policy of a hook run that carries a session-proxy destination: the backend's steps, and every session tracked
 * whatever the developer's filters say (Behaviour 8 and 11): the launch itself asked for the analytics.
 */
export class SessionProxyPolicy extends BackendPolicy {
  alwaysTracked(): boolean {
    return true;
  }
}
