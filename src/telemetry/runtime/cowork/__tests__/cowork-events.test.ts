/**
 * The Cowork event builders: inner-transcript lines of the synthetic fixture session in, wire events out.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A corrupt setting file warns; the real logger would open <CODEMIE_HOME>/logs/debug-*.log in the temp home and
// hold it open, so removing the temp home fails with ENOTEMPTY on Windows.
vi.mock('@/utils/logger.js', () => ({
  logger: { warn: vi.fn(), debug: vi.fn(), info: vi.fn(), error: vi.fn(), success: vi.fn() }
}));

import {
  buildCoworkEvents,
  emptyCoworkEventState,
  resolveCoworkReduction,
  stampCoworkEvent,
  type CoworkEnvelope,
} from '../cowork-events.js';
import { coworkFixtureFile } from './cowork-fixture.js';

const CLI = '7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f';
const AGENT = 'a11111111111111111';
function fixtureLines(name: 'main.jsonl' | 'subagent.jsonl'): string[] {
  return readFileSync(coworkFixtureFile(name), 'utf-8').split('\n').filter((line) => line.length > 0);
}

const MAIN = fixtureLines('main.jsonl');
const SUBAGENT = fixtureLines('subagent.jsonl');
/** The fixture's subagent lines carry no `gitBranch`; here each one does, and no built event takes it. */
const SUBAGENT_ON_BRANCH = SUBAGENT.map((line) => JSON.stringify({ ...(JSON.parse(line) as object), gitBranch: 'synthetic-branch' }));

const ENVELOPE: CoworkEnvelope = {
  sessionId: CLI,
  project: 'synthetic-project',
  repository: 'Cowork',
  cliVersion: '0.0.0-test',
  entrypoint: 'local-agent',
  clientVersion: '2.1.317',
};

function userLine(uuid: string, content: unknown, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ type: 'user', uuid, sessionId: CLI, timestamp: '2026-11-10T11:00:00.000Z', message: { role: 'user', content }, ...extra });
}

function build(main: string[]): Record<string, unknown>[] {
  return buildCoworkEvents({ sessionId: CLI, main, subagents: [], windowStartMs: Number.NEGATIVE_INFINITY, end: false }, emptyCoworkEventState());
}

describe('buildCoworkEvents', () => {
  it('builds the session, prompt, tool and subagent events of the fixture with literal ids', () => {
    const events = buildCoworkEvents({
      sessionId: CLI,
      main: MAIN,
      subagents: [{ agentId: AGENT, agentType: 'general-purpose', toolUseId: 'toolu_synthetic_agent', lines: SUBAGENT_ON_BRANCH }],
      windowStartMs: Number.NEGATIVE_INFINITY,
      end: false,
    }, emptyCoworkEventState());

    expect(events.map((event) => event['event_id'])).toEqual([
      `agent.session.start:${CLI}:start`,
      `agent.prompt.submit:${CLI}:00000000-0000-4000-8000-0000000000a1`,
      `agent.tool.start:${CLI}:toolu_synthetic_write`,
      `agent.tool.end:${CLI}:toolu_synthetic_write`,
      `agent.tool.start:${CLI}:toolu_synthetic_agent`,
      `agent.tool.end:${CLI}:toolu_synthetic_agent`,
      `agent.prompt.submit:${CLI}:00000000-0000-4000-8000-0000000000a9`,
      `agent.subagent.start:${CLI}:${AGENT}`,
      `agent.tool.start:${CLI}:toolu_synthetic_read`,
      `agent.tool.end:${CLI}:toolu_synthetic_read`,
      `agent.subagent.stop:${CLI}:${AGENT}`,
    ]);
    const byId = new Map(events.map((event) => [event['event_id'], event]));
    expect(byId.get(`agent.tool.end:${CLI}:toolu_synthetic_write`)).toMatchObject({ tool_name: 'Write', lines_added: 3, lines_removed: 0 });
    expect(byId.get(`agent.tool.start:${CLI}:toolu_synthetic_write`)).toMatchObject({ file_path: '/sessions/synthetic-cowork/notes.md' });
    expect(byId.get(`agent.tool.end:${CLI}:toolu_synthetic_agent`)).toMatchObject({ tool_name: 'Agent', tool_response: `{"agentId":"${AGENT}"}` });
    expect(byId.get(`agent.tool.start:${CLI}:toolu_synthetic_read`)).toMatchObject({
      tool_name: 'Read', agent_id: AGENT, agent_type: 'general-purpose',
    });
    expect(byId.get(`agent.subagent.start:${CLI}:${AGENT}`)).toMatchObject({
      agent_id: AGENT, agent_type: 'general-purpose', tool_use_id: 'toolu_synthetic_agent', timestamp: '2026-11-10T10:00:08.000Z',
    });
    expect(byId.get(`agent.subagent.stop:${CLI}:${AGENT}`)).toMatchObject({ timestamp: '2026-11-10T10:00:14.000Z' });
    expect(byId.get(`agent.session.start:${CLI}:start`)).toMatchObject({ timestamp: '2026-11-10T10:00:00.000Z' });
    expect(events.filter((event) => Object.prototype.hasOwnProperty.call(event, 'git_branch'))).toEqual([]);
  });

  it('submits a command, a task notification and an agent message, and no line Claude Code writes itself', () => {
    const events = build([
      userLine('u-interrupt', '[Request interrupted by user]'),
      userLine('u-interrupt-tool', [{ type: 'text', text: '[Request interrupted by user for tool use]' }]),
      userLine('u-stdout', '<local-command-stdout>synthetic output</local-command-stdout>'),
      userLine('u-stderr', [{ type: 'text', text: '<local-command-stderr>synthetic error</local-command-stderr>' }]),
      userLine('u-caveat', '  <local-command-caveat>Caveat: synthetic</local-command-caveat>'),
      userLine('u-bash-stdout', '<bash-stdout>synthetic</bash-stdout>'),
      userLine('u-bash-stderr', '<bash-stderr>synthetic</bash-stderr>'),
      userLine('u-bash-input', '<bash-input>ls</bash-input>'),
      userLine('u-command', '<command-name>/synthetic</command-name>'),
      userLine('u-notification', '<task-notification><task-id>t1</task-id></task-notification>'),
      userLine('u-agent-message', '<agent-message from="synthetic">Report</agent-message>'),
    ]);

    expect(events.filter((event) => event['type'] === 'agent.prompt.submit').map((event) => event['event_id'])).toEqual([
      `agent.prompt.submit:${CLI}:u-command`,
      `agent.prompt.submit:${CLI}:u-notification`,
      `agent.prompt.submit:${CLI}:u-agent-message`,
    ]);
  });

  it('gives agent.tool.error, not agent.tool.end, for a result marked as an error', () => {
    const events = build([
      JSON.stringify({
        type: 'assistant', uuid: 'a-bash', timestamp: '2026-11-10T11:00:00.000Z',
        message: { id: 'msg-bash', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_bash', name: 'Bash', input: { command: 'false' } }] },
      }),
      userLine('u-bash', [{ type: 'tool_result', tool_use_id: 'toolu_bash', is_error: true, content: 'exit code 1' }]),
    ]);

    expect(events.filter((event) => String(event['type']).startsWith('agent.tool.')).map((event) => event['type']))
      .toEqual(['agent.tool.start', 'agent.tool.error']);
    expect(events.at(-1)).toEqual({
      type: 'agent.tool.error', timestamp: '2026-11-10T11:00:00.000Z', tool_name: 'Bash', tool_use_id: 'toolu_bash',
      event_id: `agent.tool.error:${CLI}:toolu_bash`,
    });
  });

  it('carries the fork id and the agent id alone on the end of a Skill call that forked', () => {
    const events = build([
      JSON.stringify({
        type: 'assistant', uuid: 'a-skill', timestamp: '2026-11-10T11:00:00.000Z',
        message: { id: 'msg-skill', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_skill', name: 'Skill', input: { skill: 'synthetic-review' } }] },
      }),
      userLine('u-skill', [{ type: 'tool_result', tool_use_id: 'toolu_skill', content: 'Launched synthetic-review with a long text' }], {
        toolUseResult: { success: true, commandName: 'synthetic-review', agentId: 'afork0000000000001', status: 'forked' },
      }),
    ]);

    expect(events.find((event) => event['type'] === 'agent.tool.start')).toMatchObject({ skill_name: 'synthetic-review' });
    expect(events.find((event) => event['type'] === 'agent.tool.end')).toEqual({
      type: 'agent.tool.end', timestamp: '2026-11-10T11:00:00.000Z', tool_name: 'Skill', tool_use_id: 'toolu_skill',
      fork_agent_id: 'afork0000000000001', tool_response: '{"agentId":"afork0000000000001"}',
      event_id: `agent.tool.end:${CLI}:toolu_skill`,
    });
  });

  it('ends the session at the latest line of any file, a subagent line later than the main transcript included', () => {
    const late = JSON.stringify({
      type: 'assistant', uuid: 'a-late', sessionId: CLI, timestamp: '2026-11-10T10:04:00.000Z',
      message: { id: 'msg-late', role: 'assistant', content: [{ type: 'text', text: 'Still working.' }] },
    });

    const events = buildCoworkEvents({
      sessionId: CLI,
      main: MAIN,
      subagents: [
        { agentId: 'along000000000001', agentType: 'general-purpose', lines: [late] },
        { agentId: AGENT, agentType: 'general-purpose', toolUseId: 'toolu_synthetic_agent', lines: SUBAGENT },
      ],
      windowStartMs: Number.NEGATIVE_INFINITY,
      end: true,
    }, emptyCoworkEventState());

    expect(events.at(-1)).toEqual({
      type: 'agent.session.end',
      timestamp: '2026-11-10T10:04:00.000Z',
      event_id: `agent.session.end:${CLI}:2026-11-10T10:04:00.000Z`,
    });
  });
});

describe('stampCoworkEvent', () => {
  it('masks a secret-shaped token in a prompt and cuts the prompt to 200 characters', () => {
    const secret = `sk-ant-${'a1B2'.repeat(10)}`;
    const masked = stampCoworkEvent({ type: 'agent.prompt.submit', timestamp: '2026-11-10T11:00:00.000Z', prompt_body: `use ${secret} now`, event_id: 'agent.prompt.submit:x:1' }, ENVELOPE, '');
    const long = stampCoworkEvent({ type: 'agent.prompt.submit', timestamp: '2026-11-10T11:00:00.000Z', prompt_body: 'x'.repeat(500), event_id: 'agent.prompt.submit:x:2' }, ENVELOPE, '');

    expect(masked['prompt_body']).toBe('use [REDACTED] now');
    expect(long['prompt_body']).toBe('x'.repeat(200));
    expect(long).toMatchObject({ platform: 'claude-code', schema_version: 2, codemie_project_name: 'synthetic-project' });
  });

  it('never sends a session_title, not even on agent.session.start or agent.prompt.submit (EPMCDME-17317)', () => {
    const start = stampCoworkEvent({ type: 'agent.session.start', timestamp: '2026-11-10T11:00:00.000Z', event_id: 'agent.session.start:x:start' }, ENVELOPE, '');
    const prompt = stampCoworkEvent({ type: 'agent.prompt.submit', timestamp: '2026-11-10T11:00:00.000Z', prompt_body: 'hey', event_id: 'agent.prompt.submit:x:1' }, ENVELOPE, '');

    expect(start).not.toHaveProperty('session_title');
    expect(prompt).not.toHaveProperty('session_title');
  });

  it('gives a summary without its own time the fallback time and the hook path\'s summary id', () => {
    const stamped = stampCoworkEvent({ type: 'agent.session.summary', session_id: CLI, timestamp: undefined, is_final: true, started_at: '2026-11-10T10:00:00.000Z' }, ENVELOPE, '2026-11-10T10:00:30.000Z');

    expect(stamped['timestamp']).toBe('2026-11-10T10:00:30.000Z');
    expect(stamped['event_id']).toBe(`agent.session.summary:${CLI}:summary:final:2026-11-10T10:00:00.000Z`);
    expect(stamped).not.toHaveProperty('session_title');
  });

  const SUMMARY_ON_HEAD = {
    type: 'agent.session.summary', timestamp: '2026-11-10T10:00:30.000Z', is_final: false, started_at: '2026-11-10T10:00:00.000Z',
    git_branch: 'HEAD', branch_counts: { HEAD: 3 }, branch_dominant: 'HEAD',
  };
  const USAGE_ON_HEAD = {
    type: 'agent.usage.request', timestamp: '2026-11-10T10:00:05.000Z', message_id: 'msg_synthetic_A', model: 'claude-opus-5',
    input_tokens: 4, output_tokens: 3, git_branch: 'HEAD',
  };

  it('gives a summary the envelope\'s branch as git_branch and branch_dominant and no branch_counts', () => {
    const stamped = stampCoworkEvent(SUMMARY_ON_HEAD, { ...ENVELOPE, branch: 'qa-17128-cw2' }, '');

    expect(stamped).toMatchObject({ git_branch: 'qa-17128-cw2', branch_dominant: 'qa-17128-cw2' });
    expect(stamped).not.toHaveProperty('branch_counts');
  });

  it('gives a summary an empty git_branch and no branch_dominant or branch_counts when the envelope has no branch', () => {
    const stamped = stampCoworkEvent(SUMMARY_ON_HEAD, ENVELOPE, '');

    expect(stamped['git_branch']).toBe('');
    expect(stamped).not.toHaveProperty('branch_dominant');
    expect(stamped).not.toHaveProperty('branch_counts');
  });

  it('gives a usage request on HEAD an empty git_branch when the envelope has no branch', () => {
    expect(stampCoworkEvent(USAGE_ON_HEAD, ENVELOPE, '')['git_branch']).toBe('');
  });

  it('edge: gives a usage request on HEAD the id base gave it, whatever the envelope\'s branch', () => {
    const ids = [{ ...ENVELOPE, branch: 'a' }, { ...ENVELOPE, branch: 'b' }, ENVELOPE]
      .map((envelope) => stampCoworkEvent(USAGE_ON_HEAD, envelope, '')['event_id']);

    expect(ids).toEqual(Array(3).fill(`agent.usage.request:${CLI}:f2341944837cccd9ba3372c5b10f5838f8565b1763329f362d40001bdb3283d6`));
  });

  it('edge: gives a usage request without a git_branch one id, whatever the envelope\'s branch', () => {
    const { git_branch: _omitted, ...usage } = USAGE_ON_HEAD;
    const ids = [{ ...ENVELOPE, branch: 'a' }, { ...ENVELOPE, branch: 'b' }, ENVELOPE]
      .map((envelope) => stampCoworkEvent(usage, envelope, '')['event_id']);

    expect(new Set(ids).size).toBe(1);
  });

  it('keeps: an event\'s own event_id', () => {
    const stamped = stampCoworkEvent({ type: 'agent.prompt.submit', timestamp: '2026-11-10T11:00:00.000Z', event_id: 'x:1' }, { ...ENVELOPE, branch: 'a' }, '');

    expect(stamped['event_id']).toBe('x:1');
  });
});

describe('Cowork prompt reduction (EPMCDME-17748)', () => {
  let home: string;
  const savedHome = process.env.CODEMIE_HOME;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'cowork-reduction-'));
    process.env.CODEMIE_HOME = home;
  });
  afterEach(async () => {
    if (savedHome === undefined) delete process.env.CODEMIE_HOME;
    else process.env.CODEMIE_HOME = savedHome;
    await rm(home, { recursive: true, force: true });
  });
  const withDir = (workingDirectory: string): CoworkEnvelope => ({ ...ENVELOPE, workingDirectory });
  const writeList = (value: string): Promise<void> => writeFile(join(home, 'analytics-reduction-projects.json'), value);

  it('is off with no global flag and no list', async () => {
    expect(await resolveCoworkReduction(withDir('/work/proj'))).toBe(false);
  });

  it('is on when the global flag is on', async () => {
    await writeFile(join(home, 'codemie-cli.config.json'), JSON.stringify({ analytics: { promptReduction: true } }));
    expect(await resolveCoworkReduction(withDir('/work/other'))).toBe(true);
    expect(await resolveCoworkReduction(ENVELOPE)).toBe(true);
  });

  it('is on when the working directory is a listed project or inside one, and off for a sibling with a shared prefix', async () => {
    await writeList(JSON.stringify(['/work/proj']));
    expect(await resolveCoworkReduction(withDir('/work/proj'))).toBe(true);
    expect(await resolveCoworkReduction(withDir('/work/proj/sub/dir'))).toBe(true);
    expect(await resolveCoworkReduction(withDir('/work/proj-two'))).toBe(false);
    expect(await resolveCoworkReduction(withDir('/work/unlisted'))).toBe(false);
    expect(await resolveCoworkReduction(ENVELOPE)).toBe(false);
  });

  it('reduces when the opted-in list or the global flag file is corrupt', async () => {
    await writeList('{not json');
    expect(await resolveCoworkReduction(withDir('/work/unlisted'))).toBe(true);
    await rm(join(home, 'analytics-reduction-projects.json'));
    await writeFile(join(home, 'codemie-cli.config.json'), '{broken');
    expect(await resolveCoworkReduction(withDir('/work/unlisted'))).toBe(true);
  });

  it('stamps a reduced event: no free text, kept analytics_reduction, id from the unreduced payload', () => {
    const event = { type: 'agent.prompt.submit', timestamp: '2026-11-10T11:00:00.000Z', prompt_body: 'fix the secret billing bug' };
    const plain = stampCoworkEvent({ ...event }, { ...ENVELOPE, branch: 'feature/EPMCDME-1234-x' }, '');
    const reduced = stampCoworkEvent({ ...event }, { ...ENVELOPE, branch: 'feature/EPMCDME-1234-x' }, '', { reduced: true });

    expect(plain).not.toHaveProperty('analytics_reduction');
    expect(plain['prompt_body']).toBe('fix the secret billing bug');
    expect(reduced['analytics_reduction']).toBe(true);
    expect(JSON.stringify(reduced)).not.toContain('billing');
    expect(reduced['git_branch']).toBe('EPMCDME-1234');
    expect(reduced['session_id']).toBe(CLI);
    expect(typeof reduced['event_id']).toBe('string');
  });

  it('strips injected IDE blocks and system reminders before reducing a prompt (CR-031)', () => {
    const prompt = '<ide_opened_file>The user opened /repo/ABC-777.ts in the IDE.</ide_opened_file>\n'
      + '<system-reminder>Plan for acme bank #888</system-reminder>\nplease fix XYZ-5 and !42';
    const reduced = stampCoworkEvent(
      { type: 'agent.prompt.submit', timestamp: '2026-11-10T11:00:00.000Z', prompt_body: prompt },
      ENVELOPE, '', { reduced: true }
    );
    expect(reduced['prompt_body']).toBe('XYZ-5 !42 · Chatted with the agent');
    expect(JSON.stringify(reduced)).not.toContain('ABC-777');
    expect(JSON.stringify(reduced)).not.toContain('acme');
  });
});
