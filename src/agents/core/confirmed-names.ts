/**
 * Skill and agent names a producer proved real (EPMCDME-19112), so reduction can tell a real name with a space in it
 * from free text the model wrote where a name belongs.
 *
 * Daemon-safe leaf module. The proof is held beside the event object, never on it: it cannot be serialized or sent, and
 * an event that was copied or read back from disk has none, so its names follow the strict identifier rule.
 */

export interface ConfirmedNames {
  /** String fields whose value is a real name. */
  readonly fields?: ReadonlySet<string>;
  /** Real names among the keys of a name map, by the map's field (`skills`, `agents`). */
  readonly keys?: Readonly<Record<string, ReadonlySet<string>>>;
}

const confirmedKeysByEvent = new WeakMap<object, NonNullable<ConfirmedNames['keys']>>();

/** Remembers which keys of the event's name maps are real names; returns the same event. */
export function withConfirmedKeys<T extends object>(event: T, keys: NonNullable<ConfirmedNames['keys']>): T {
  confirmedKeysByEvent.set(event, keys);
  return event;
}

export function confirmedKeysOf(event: object): ConfirmedNames['keys'] {
  return confirmedKeysByEvent.get(event);
}
