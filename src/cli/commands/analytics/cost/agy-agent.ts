/**
 * Agent-name helper for Antigravity CLI analytics: `agy` and its ACP mode `agy-acp`, which writes
 * the same transcripts.
 */

/** True for any agent whose transcripts the agy session adapter reads and the agy reader prices. */
export function isAgyFamilyAgent(agentName: string | undefined): boolean {
  const a = (agentName ?? '').toLowerCase();
  return a === 'agy' || a === 'agy-acp';
}
