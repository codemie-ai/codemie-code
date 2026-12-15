import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openFloorDecisionCheck } from '../floor-decisions.js';

vi.mock('@/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

let codemieHome: string;

beforeEach(() => {
  codemieHome = mkdtempSync(join(tmpdir(), 'codemie-home-'));
  process.env.CODEMIE_HOME = codemieHome;
});

afterEach(() => {
  delete process.env.CODEMIE_HOME;
  rmSync(codemieHome, { recursive: true, force: true });
});

const floorEnv = (value: Record<string, unknown>): NodeJS.ProcessEnv => ({
  SDLC_ANALYTICS_FLOOR: JSON.stringify({ v: 1, ...value }),
});

/** A decision record; one of a named start of the floor also carries the start and its place in that start. */
const decision = (
  kind: string,
  outcome: string,
  occurrence: number,
  start?: { token: string; seq: number }
): Record<string, unknown> => ({
  type: 'agent.floor.decision',
  session_id: 'sid-1',
  floor_kind: kind,
  floor_outcome: outcome,
  occurrence,
  ...(start ? { floor_start: start.token, floor_seq: start.seq } : {}),
});

/** One check whose send was accepted (or not), as a hook would run it. */
async function check(env: NodeJS.ProcessEnv, accepted = true): Promise<Record<string, unknown>[]> {
  const result = await openFloorDecisionCheck('sid-1', env);
  await result.finalize(accepted);
  return result.events;
}

describe('openFloorDecisionCheck', () => {
  it('emits one record per hold, ask and skip and the CLI state once, with no record for errors', async () => {
    const events = await check(
      floorEnv({
        counts: { flows: { hold: 2, error: 4 }, prompts: { ask: 1, skip: 1 } },
        cli: { glab: 'signed-in', gh: 'missing' },
      })
    );

    expect(events).toEqual([
      decision('flows', 'hold', 1),
      decision('flows', 'hold', 2),
      decision('prompts', 'ask', 1),
      decision('prompts', 'skip', 1),
      { type: 'agent.floor.cli', session_id: 'sid-1', floor_cli: { glab: 'signed-in', gh: 'missing' } },
    ]);
  });

  it('emits only the decisions added since the last accepted send, and the CLI state only once', async () => {
    await check(floorEnv({ counts: { flows: { hold: 1 } }, cli: { gh: 'signed-in' } }));

    expect(await check(floorEnv({ counts: { flows: { hold: 1 } }, cli: { gh: 'signed-in' } }))).toEqual([]);
    expect(await check(floorEnv({ counts: { flows: { hold: 3 } }, cli: { gh: 'signed-out' } }))).toEqual([
      decision('flows', 'hold', 2),
      decision('flows', 'hold', 3),
    ]);
  });

  it('sends the same records with the same occurrences again when the send was not accepted', async () => {
    const env = floorEnv({ counts: { flows: { skip: 1 } }, cli: { gh: 'signed-in' } });

    const first = await check(env, false);
    const second = await check(env);

    expect(second).toEqual(first);
    expect(first).toEqual([
      decision('flows', 'skip', 1),
      { type: 'agent.floor.cli', session_id: 'sid-1', floor_cli: { gh: 'signed-in' } },
    ]);
  });

  it('keeps numbering the occurrences when the floor restarts its counts', async () => {
    await check(floorEnv({ counts: { flows: { hold: 2 } } }));

    expect(await check(floorEnv({ counts: { flows: { hold: 1 } } }))).toEqual([decision('flows', 'hold', 3)]);
  });

  // A resumed session runs in a new process: the floor starts its counts again with a new start token, and
  // they can already be back at (or past) what was sent, so a falling count alone does not show the restart.
  it('sends the decisions of a new start of the floor even when its counts are not below the ones sent', async () => {
    await check(floorEnv({ start: 'aaaa1111', counts: { flows: { hold: 2 } } }));

    expect(await check(floorEnv({ start: 'bbbb2222', counts: { flows: { hold: 3 } } }))).toEqual([
      decision('flows', 'hold', 3, { token: 'bbbb2222', seq: 1 }),
      decision('flows', 'hold', 4, { token: 'bbbb2222', seq: 2 }),
      decision('flows', 'hold', 5, { token: 'bbbb2222', seq: 3 }),
    ]);
  });

  it('sends the decisions of a new start of the floor for a kind the earlier start had at the same count', async () => {
    await check(floorEnv({ start: 'aaaa1111', counts: { flows: { hold: 1 }, prompts: { ask: 1 } } }));

    expect(await check(floorEnv({ start: 'bbbb2222', counts: { prompts: { ask: 1 } } }))).toEqual([
      decision('prompts', 'ask', 2, { token: 'bbbb2222', seq: 1 }),
    ]);
  });

  it('diffs within one start of the floor as before', async () => {
    await check(floorEnv({ start: 'aaaa1111', counts: { flows: { hold: 2 } } }));

    expect(await check(floorEnv({ start: 'aaaa1111', counts: { flows: { hold: 3 } } }))).toEqual([
      decision('flows', 'hold', 3, { token: 'aaaa1111', seq: 3 }),
    ]);
    expect(await check(floorEnv({ start: 'aaaa1111', counts: { flows: { hold: 3 } } }))).toEqual([]);
  });

  it('takes the start token over from a cursor written before the floor sent one, without sending again', async () => {
    await check(floorEnv({ counts: { flows: { hold: 2 } } }));

    expect(await check(floorEnv({ start: 'aaaa1111', counts: { flows: { hold: 2 } } }))).toEqual([]);
    expect(await check(floorEnv({ start: 'bbbb2222', counts: { flows: { hold: 1 } } }))).toEqual([
      decision('flows', 'hold', 3, { token: 'bbbb2222', seq: 1 }),
    ]);
  });

  // A lost cursor numbers the occurrences from one again; the start and the place in it stay, and so does the id.
  it('sends a named start again with the same places in it after the cursor was lost', async () => {
    const first = await check(floorEnv({ start: 'aaaa1111', counts: { flows: { hold: 2 } } }));
    rmSync(join(codemieHome, 'analytics', 'state', 'sid-1.floor.json'));

    expect(await check(floorEnv({ start: 'aaaa1111', counts: { flows: { hold: 2 } } }))).toEqual(first);
    expect(first).toEqual([
      decision('flows', 'hold', 1, { token: 'aaaa1111', seq: 1 }),
      decision('flows', 'hold', 2, { token: 'aaaa1111', seq: 2 }),
    ]);
  });

  it('caps the records of one check and sends the rest with the next one', async () => {
    const first = await check(floorEnv({ counts: { flows: { hold: 120 } } }));
    const second = await check(floorEnv({ counts: { flows: { hold: 120 } } }));

    expect(first).toHaveLength(100);
    expect(second).toHaveLength(20);
    expect(second[19]).toEqual(decision('flows', 'hold', 120));
  });

  it.each([
    ['unset', {}],
    ['not a floor value', { SDLC_ANALYTICS_FLOOR: '{"v":2,"counts":{"flows":{"hold":1}}}' }],
    ['without decisions or CLI state', floorEnv({ counts: { flows: { error: 1 } } })],
  ])('emits nothing and writes no cursor when the value is %s', async (_label, env) => {
    expect(await check(env)).toEqual([]);
    expect(existsSync(join(codemieHome, 'analytics', 'state', 'sid-1.floor.json'))).toBe(false);
  });
});
