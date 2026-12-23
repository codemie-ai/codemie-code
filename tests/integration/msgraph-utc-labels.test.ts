/**
 * msgraph.js — UTC labels on non-calendar times, deleted channel replies
 *
 * Times outside the calendar print as UTC with a "(UTC)" label, so they are never read as
 * local time next to the calendar's local times. `channels --replies` hides deleted replies.
 * Runs the skill script offline through tests/helpers/msgraph-runner.ts, so no network
 * or real credentials are used.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { createMsgraphRunner, MSGRAPH_RUN_TIMEOUT_MS } from '../helpers/msgraph-runner.js';

describe('msgraph.js UTC labels and channel replies', () => {
  const msgraph = createMsgraphRunner();

  afterEach(() => msgraph.cleanup());

  it('labels email list dates as UTC in a non-UTC zone', async () => {
    const result = await msgraph.run({
      tz: 'Asia/Tbilisi',
      args: ['emails'],
      graphResponse: {
        value: [{
          id: 'msg-1', subject: 'Hello', isRead: false, hasAttachments: false,
          receivedDateTime: '2026-11-20T09:00:00Z', from: { emailAddress: { name: 'Alice' } },
        }],
      },
    });

    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('2026-11-20 09:00 (UTC)');
    expect(result.stdout).not.toContain('2026-11-20 13:00');
  }, MSGRAPH_RUN_TIMEOUT_MS + 5_000);

  it('labels Planner due dates as UTC', async () => {
    const result = await msgraph.run({
      tz: 'Asia/Tbilisi',
      args: ['planner', '--my-tasks'],
      graphResponse: {
        value: [{ id: 'task-1', title: 'Ship it', percentComplete: 0, dueDateTime: '2026-11-21T10:00:00Z' }],
      },
    });

    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('2026-11-21 10:00 (UTC)');
  }, MSGRAPH_RUN_TIMEOUT_MS + 5_000);

  it('hides deleted replies in channels --replies', async () => {
    const reply = (id: string, text: string, extra: Record<string, unknown> = {}) => ({
      id, messageType: 'message', createdDateTime: '2026-11-20T09:00:00Z',
      from: { user: { displayName: 'Bob' } }, body: { content: text }, ...extra,
    });
    const result = await msgraph.run({
      tz: 'UTC',
      args: ['channels', '--team-id', 'T1', '--channel-id', 'C1', '--replies', 'M1'],
      graphResponse: {
        value: [
          reply('r1', 'kept reply'),
          reply('r2', 'deleted reply', { deletedDateTime: '2026-11-20T10:00:00Z' }),
          reply('r3', 'placeholder reply', { messageType: 'unknownFutureValue' }),
        ],
      },
    });

    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('kept reply');
    expect(result.stdout).not.toContain('deleted reply');
    expect(result.stdout).not.toContain('placeholder reply');
  }, MSGRAPH_RUN_TIMEOUT_MS + 5_000);
});
