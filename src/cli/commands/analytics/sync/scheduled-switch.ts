/** What a scheduled `codemie analytics sync run` does before the run itself. */

/**
 * Once per scheduled run, before the run resolves its collection: the switches of the local folder, their outcome
 * appended to the sync log. Whatever the switch did, the run goes on.
 */
export async function switchBeforeScheduledRun(): Promise<void> {
  const { failedSwitch, switchToLocalFolder } = await import('../../shared/analytics-collection/local-switch.js');
  const switched = await switchToLocalFolder().catch(failedSwitch);
  if (switched) {
    const { appendSyncLog } = await import('./run-sync.js');
    await appendSyncLog(`${new Date().toISOString()} ${switched.outcome} ${switched.text}`).catch(() => undefined);
  }
}
