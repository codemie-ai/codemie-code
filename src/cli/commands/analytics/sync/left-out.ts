/** How many items a run's line names per list before `and <k> more`. */
export const LEFT_OUT_SHOWN = 3;

/** `<lead>: <the first LEFT_OUT_SHOWN items>`, then `, and <k> more` for the rest. */
export function leftOutText(lead: string, items: string[]): string {
  const shown = items.slice(0, LEFT_OUT_SHOWN).join(', ');
  const more = items.length > LEFT_OUT_SHOWN ? `, and ${items.length - LEFT_OUT_SHOWN} more` : '';
  return `${lead}: ${shown}${more}`;
}
