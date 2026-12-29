/**
 * Commander collect function for a repeatable `--project <pattern>` option.
 * Empty values are dropped; returns `undefined` (never `[]`) when nothing non-empty was given.
 */
export function collectProject(value: string, previous?: string[]): string[] | undefined {
  const list = [...(previous ?? []), ...(value ? [value] : [])];
  return list.length > 0 ? list : undefined;
}

/**
 * Report label for the applied project filter: the patterns joined by `", "`, or `"all"` when none.
 */
export function projectFilterLabel(patterns?: string[]): string {
  return patterns && patterns.length > 0 ? patterns.join(', ') : 'all';
}
