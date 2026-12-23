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
  /** String fields that hold a real name in every row of a list, by the list's field (`usage`). */
  readonly rowFields?: Readonly<Record<string, ReadonlySet<string>>>;
}

const confirmedByEvent = new WeakMap<object, ConfirmedNames>();

/** Remembers which names of the event are real; returns the same event. Pass that object on: a copy has no proof. */
export function withConfirmedNames<T extends object>(event: T, names: ConfirmedNames): T {
  confirmedByEvent.set(event, names);
  return event;
}

export function confirmedNamesOf(event: object): ConfirmedNames | undefined {
  return confirmedByEvent.get(event);
}
