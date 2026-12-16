/**
 * msgraph.js — invocations that worked before the codemie-public-skills 0.2.0 sync keep working
 *
 * Runs the skill script offline through tests/helpers/msgraph-runner.ts (every stubbed Graph
 * request answers with the same canned body), so no network or real credentials are used.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { createMsgraphRunner, MSGRAPH_RUN_TIMEOUT_MS } from '../helpers/msgraph-runner.js';

const TIMEOUT = MSGRAPH_RUN_TIMEOUT_MS + 5_000;

describe('msgraph.js existing invocations', () => {
  const msgraph = createMsgraphRunner();

  afterEach(() => msgraph.cleanup());

  it('emails --conversation without --limit returns the whole thread, not the newest 10', async () => {
    const thread = Array.from({ length: 15 }, (_, i) => ({
      id: `m${i}`, subject: 'Thread', conversationId: 'C1', bodyPreview: `preview ${i}`,
      sentDateTime: `2026-03-${String(i + 1).padStart(2, '0')}T10:00:00Z`,
      from: { emailAddress: { name: 'Ann' } },
    }));
    const result = await msgraph.run({ tz: 'UTC', args: ['emails', '--conversation', 'C1', '--json'], graphResponse: { value: thread } });

    expect(result.code, result.stderr).toBe(0);
    const ids = JSON.parse(result.stdout).map((m: { id: string }) => m.id);
    expect(ids).toHaveLength(15);
    expect(ids[0]).toBe('m14');
    expect(result.stderr).toBe('');
  }, TIMEOUT);

  it('sharepoint --drive --recursive without --limit lists the library and exits 0', async () => {
    const files = [
      { id: 'f1', name: 'a.txt', size: 10, file: {}, lastModifiedDateTime: '2026-03-01T10:00:00Z' },
      { id: 'f2', name: 'b.txt', size: 20, file: {}, lastModifiedDateTime: '2026-03-01T10:00:00Z' },
    ];
    const result = await msgraph.run({ tz: 'UTC', args: ['sharepoint', '--drive', 'D1', '--recursive'], graphResponse: { value: files } });

    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('a.txt');
    expect(result.stdout).toContain('b.txt');
    expect(result.stderr).not.toContain('requires --limit');
  }, TIMEOUT);

  it('channels --replies --limit 1 returns one reply', async () => {
    const reply = (id: string) => ({
      id, messageType: 'message', createdDateTime: '2026-03-04T10:00:00Z',
      from: { user: { displayName: 'Bob' } }, body: { content: `reply ${id}` },
    });
    const result = await msgraph.run({
      tz: 'UTC',
      args: ['channels', '--team-id', 'T1', '--channel-id', 'C1', '--replies', 'M1', '--limit', '1', '--json'],
      graphResponse: { value: [reply('r3'), reply('r2'), reply('r1')] },
    });

    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).map((r: { id: string }) => r.id)).toEqual(['r3']);
  }, TIMEOUT);

  it('emails --json keeps bodyPreview on the listed rows', async () => {
    const row = {
      id: 'e1', subject: 'Hi', isRead: false, hasAttachments: false, bodyPreview: 'First lines',
      conversationId: 'C1', receivedDateTime: '2026-03-04T10:00:00Z', from: { emailAddress: { name: 'Ann' } },
    };
    const result = await msgraph.run({ tz: 'UTC', args: ['emails', '--json'], graphResponse: { value: [row] } });

    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)[0].bodyPreview).toBe('First lines');
  }, TIMEOUT);

  it.each(['', ' , '])('emails --draft --to %j fails before creating a draft', async (value) => {
    const result = await msgraph.run({ tz: 'UTC', args: ['emails', '--draft', '--subject', 'S', '--to', value], graphResponse: { id: 'd1' } });

    expect(result.code).toBe(1);
    expect(result.stderr).toContain('--to needs a value');
    expect(result.stdout).not.toContain('Draft created');
  }, TIMEOUT);
});
