/**
 * How a setup run changes the saved skill or assistant registrations of one scope. A run sets up
 * some agents (`--agent`): it adds or removes a registration for those agents only, and the other
 * agents of the registration keep it, with the files they have.
 */

import type { RegistrationTarget } from '@/env/types.js';
import { registrationTargetsOf } from '@/utils/skill-registrations.js';
import type { AgentSetupTarget } from './agent-targets.js';

export interface AgentRegistration {
  id: string;
  agentTargets?: RegistrationTarget[];
}

/** The agents being set up that already have the registration. */
export function sharedTargets(registration: AgentRegistration, target: AgentSetupTarget): AgentSetupTarget {
  const own = registrationTargetsOf(registration);
  return target.filter((agent) => own.includes(agent));
}

/** The agents being set up that do not have the registration yet. */
export function missingTargets(registration: AgentRegistration, target: AgentSetupTarget): AgentSetupTarget {
  const own = registrationTargetsOf(registration);
  return target.filter((agent) => !own.includes(agent));
}

/** The registrations that at least one of the agents being set up has. */
export function registeredFor<T extends AgentRegistration>(registrations: T[], target: AgentSetupTarget): T[] {
  return registrations.filter((registration) => sharedTargets(registration, target).length > 0);
}

/** The agents of `previous` followed by the agents `written` added. */
export function unionTargets(previous: AgentRegistration, written: AgentRegistration): RegistrationTarget[] {
  return [...new Set([...registrationTargetsOf(previous), ...registrationTargetsOf(written)])];
}

/** How one kind of registration takes agents on and gives them up. */
export interface RegistrationMerge<T extends AgentRegistration> {
  /** `previous` with the agents of `written` added, each with what it wrote. */
  add(previous: T, written: T): T;
  /** `registration` without the given agents, or null when it has none left. */
  remove(registration: T, agents: AgentSetupTarget): T | null;
}

/**
 * The saved registrations of one scope, kept in step with a setup run as it writes and removes
 * files, so that what is saved, also after a failure partway, matches what is on disk.
 */
export class RegistrationList<T extends AgentRegistration> {
  private registrations: T[];
  private changed = false;

  constructor(registrations: T[], private readonly merge: RegistrationMerge<T>) {
    this.registrations = [...registrations];
  }

  /** Whether the run wrote or removed anything of this list. */
  get hasChanges(): boolean {
    return this.changed;
  }

  get items(): T[] {
    return [...this.registrations];
  }

  /** Records files the run wrote for the agents of `written`. */
  added(written: T): void {
    const previous = this.find(written.id);
    this.put(written.id, previous ? this.merge.add(previous, written) : written);
  }

  /** Records files the run removed for `agents`. A registration of another scope is not in this list. */
  removed(registration: AgentRegistration, agents: AgentSetupTarget): void {
    const current = this.find(registration.id);
    if (current && agents.length > 0) {
      this.put(registration.id, this.merge.remove(current, agents));
    }
  }

  private find(id: string): T | undefined {
    return this.registrations.find((registration) => registration.id === id);
  }

  private put(id: string, registration: T | null): void {
    const others = this.registrations.filter((existing) => existing.id !== id);
    this.registrations = registration ? [...others, registration] : others;
    this.changed = true;
  }
}
