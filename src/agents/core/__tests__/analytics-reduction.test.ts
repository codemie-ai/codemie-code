import { describe, it, expect, vi, beforeEach } from 'vitest';

const warnSpy = vi.hoisted(() => vi.fn());
vi.mock('@/utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: warnSpy, error: vi.fn() },
}));

import { HOOK_EVENT_KEEP_LIST, reduceHookEvent } from '../hook-event-keep-list.js';
import {
  CHATTED_PHRASE,
  COMMAND_PHRASES,
  placeholder,
  reduceBranch,
  reducePrompt,
  reduceRecord,
  type KeepList,
} from '../analytics-reduction.js';

describe('placeholder', () => {
  it('maps camelCase and snake_case to upper kebab case', () => {
    expect(placeholder('gitBranch')).toBe('REDACTED:GIT-BRANCH');
    expect(placeholder('error_messages')).toBe('REDACTED:ERROR-MESSAGES');
    expect(placeholder('foo_bar')).toBe('REDACTED:FOO-BAR');
  });
});

describe('reduceBranch', () => {
  it('keeps ticket keys as written, de-duplicated, space-joined', () => {
    expect(reduceBranch('feature/EPMCDME-12-secret-client')).toBe('EPMCDME-12');
    expect(reduceBranch('feature/epmcdme-12-x-EPMCDME-12-ABC-3')).toBe('epmcdme-12 ABC-3');
  });
  it('redacts branches without ticket keys', () => {
    expect(reduceBranch('feature/acme-bank-migration')).toBe('REDACTED:BRANCH');
  });
  it('sends shared branch names (main, master, develop, dev, qa, test, testing, perf, stage, staging, prod) as they are', () => {
    for (const name of ['main', 'master', 'develop', 'dev', 'qa', 'test', 'testing', 'perf', 'stage', 'staging', 'prod', 'Main']) {
      expect(reduceBranch(name)).toBe(name);
    }
  });
  it('matches shared names exactly: a prefix or suffix is still redacted', () => {
    expect(reduceBranch('feature/main')).toBe('REDACTED:BRANCH');
    expect(reduceBranch('test-acme-bank')).toBe('REDACTED:BRANCH');
    expect(reduceBranch('qa/acme-EPMCDME-5')).toBe('EPMCDME-5');
  });
  it('passes undefined through', () => {
    expect(reduceBranch(undefined)).toBeUndefined();
  });
});

describe('reduceRecord', () => {
  beforeEach(() => warnSpy.mockClear());
  const keep: KeepList = {
    keep: new Set(['id', 'tool']),
    nested: { meta: { keep: new Set(['ok']) } },
  };

  it('keeps listed keys and numbers/booleans', () => {
    const out = reduceRecord({ id: 'a', tool: 'Bash', n: 3, flag: false }, keep);
    expect(out).toEqual({ id: 'a', tool: 'Bash', n: 3, flag: false });
  });

  it('redacts unlisted future strings, string arrays and objects', () => {
    const out = reduceRecord(
      { id: 'a', foo_bar: 'secret', tags: ['x', 'y'], blob: { a: 1 } },
      keep
    ) as Record<string, unknown>;
    expect(out.foo_bar).toBe('REDACTED:FOO-BAR');
    expect(out.tags).toEqual(['REDACTED:TAGS']);
    expect(out.blob).toBe('REDACTED:BLOB');
  });

  it('recurses into nested entries', () => {
    const out = reduceRecord({ meta: { ok: 'yes', secret: 's' } }, keep) as Record<string, unknown>;
    expect(out.meta).toEqual({ ok: 'yes', secret: 'REDACTED:SECRET' });
  });

  it('passes null and undefined through', () => {
    const out = reduceRecord({ a: null, b: undefined } as Record<string, unknown>, keep);
    expect(out).toEqual({ a: null, b: undefined });
  });

  it('sets a throwing field to REDACTED:FAILED and logs name only', () => {
    const rec: Record<string, unknown> = { id: 'a' };
    Object.defineProperty(rec, 'bad', {
      enumerable: true,
      get() {
        throw new TypeError('SECRET-VALUE');
      },
    });
    const out = reduceRecord(rec, keep) as Record<string, unknown>;
    expect(out.bad).toBe('REDACTED:FAILED');
    expect(out.id).toBe('a');
    // AC15: logged outside debug mode too
    const logged = JSON.stringify(warnSpy.mock.calls);
    expect(logged).toContain('bad');
    expect(logged).toContain('TypeError');
    expect(logged).not.toContain('SECRET-VALUE');
  });
});

describe('reducePrompt', () => {
  const CONT = 'This session is being continued from a previous conversation';
  it.each([
    ['/review-pr !456 check auth', {}, '/review-pr !456 · Put review-pr on the job'],
    ['/review-pr !456', {}, '/review-pr !456'],
    ['  EPMCDME-5   !42 ', {}, 'EPMCDME-5 !42'],
    ['/review', {}, '/review'],
    ['fix EPMCDME-123 see !456', {}, 'EPMCDME-123 !456 · Chatted with the agent'],
    ['epmcdme-123 and EPMCDME-123', {}, 'epmcdme-123 · Chatted with the agent'],
    ['hello', {}, 'Chatted with the agent'],
    ['<task-notification><x>secret EPMCDME-1</x>', {}, '<task-notification>'],
    ['<agent-message from=a>hi', {}, '<agent-message'],
    [`${CONT}. Summary: secret EPMCDME-5`, {}, CONT],
    ['run /usr/bin/node', {}, 'Chatted with the agent'],
    ['#fff', {}, 'Chatted with the agent'],
    ['# Plan', {}, 'Chatted with the agent'],
    ['v1.2.3', {}, 'Chatted with the agent'],
    ['https://github.com/o/r/pull/24', {}, 'pull/24 · Chatted with the agent'],
    ['/clear', {}, '/clear'],
    ['/sdlc-factory:sdlc-standard do it for AB#12', {}, '/sdlc-factory:sdlc-standard AB#12 · Put sdlc-standard on the job'],
    ['The user asked something', { commandName: 'fleet' }, '/fleet · Put fleet on the job'],
    ['anything', { autoMarker: '<task-notification>' }, '<task-notification>'],
    ['Caveat: The messages below were generated by the user while running local commands. DO NOT respond', {},
      'Caveat: The messages below were generated by the user while running local commands'],
    ['<command-name>/clear</command-name> <command-message>clear</command-message>', {}, '<command-name>/clear</command-name>'],
    ['<command-name>/resume</command-name> <command-message>resume</command-message>', {}, '<command-name>/resume</command-name>'],
  ])('reduces %j', (raw, opts, expected) => {
    expect(reducePrompt(raw, opts)).toBe(expected);
  });

  it('keeps the phrase inside the 200 character limit', () => {
    const refs = Array.from({ length: 40 }, (_, i) => `EPMCDME-${1000 + i}`).join(' ');
    const out = reducePrompt(refs, {});
    expect(out.length).toBeLessThanOrEqual(200);
    expect(out.endsWith(' · Chatted with the agent')).toBe(true);
  });

  it('never cuts a ref in the middle to make room for the phrase', () => {
    // 15 refs of 13 characters fill 209 characters; the phrase leaves 175, so the last whole ref that fits is kept
    const refs = Array.from({ length: 15 }, (_, i) => `EPMCDME-${10000 + i}`);
    const out = reducePrompt(`${refs.join(' ')} and more`, {});
    const sent = out.replace(' · Chatted with the agent', '').split(' ');
    expect(out.length).toBeLessThanOrEqual(200);
    expect(sent.length).toBeGreaterThan(0);
    for (const ref of sent) {
      expect(refs).toContain(ref);
    }
  });

  it('adds no phrase when the prompt held only the kept parts, in any order', () => {
    expect(reducePrompt('!456 EPMCDME-123', {})).toBe('EPMCDME-123 !456');
    expect(reducePrompt('EPMCDME-123 EPMCDME-123', {})).toBe('EPMCDME-123');
    expect(reducePrompt('!456 EPMCDME-123 please', {})).toBe('EPMCDME-123 !456 · Chatted with the agent');
  });

  it('sends the phrase alone for a prompt with nothing to keep', () => {
    expect(reducePrompt('hello there', {})).toBe('Chatted with the agent');
  });

  it('keeps a ref at the end of a 100 KB prompt, in linear time', () => {
    const raw = `${'lorem ipsum dolor sit amet '.repeat(4000)}EPMCDME-9`;
    const start = performance.now();
    const out = reducePrompt(raw, {});
    expect(performance.now() - start).toBeLessThan(50);
    expect(out).toBe('EPMCDME-9 · Chatted with the agent');
  });

  it('bounds the output to 200 characters', () => {
    const raw = `/${'a'.repeat(50)} ${Array.from({ length: 100 }, (_, i) => `PROJ-${i + 1}`).join(' ')}`;
    expect(reducePrompt(raw, {}).length).toBeLessThanOrEqual(200);
  });
});

describe('never-throwing prompt and branch reduction (CR-001)', () => {
  it('reducePrompt degrades to REDACTED:FAILED when the input breaks it', () => {
    const hostile = { toString: () => { throw new Error('boom'); } } as unknown as string;
    expect(reducePrompt(hostile)).toBe('REDACTED:FAILED');
  });
  it('reduceBranch degrades to REDACTED:FAILED when the input breaks it', () => {
    const hostile = { matchAll: () => { throw new Error('boom'); } } as unknown as string;
    expect(reduceBranch(hostile)).toBe('REDACTED:FAILED');
  });
});

describe('kept keys with non-string values (CR-002)', () => {
  const keep: KeepList = { keep: new Set(['tools', 'cwd']) };
  it('keeps a string verbatim and identifiers nested in a kept container', () => {
    const out = reduceRecord({ cwd: '/a b/c', tools: [{ name: 'Bash', count: 2 }, 'Read'] }, keep);
    expect(out).toEqual({ cwd: '/a b/c', tools: [{ name: 'Bash', count: 2 }, 'Read'] });
  });
  it('replaces free text nested in a kept container', () => {
    const out = reduceRecord({ tools: [{ note: 'my secret client plan' }, ['more free text']] }, keep);
    expect(JSON.stringify(out)).not.toContain('secret');
    expect(JSON.stringify(out)).not.toContain('free text');
    expect(out).toEqual({ tools: [{ note: 'REDACTED:NOTE' }, ['REDACTED:TOOLS']] });
  });
});

describe('HOOK_EVENT_KEEP_LIST: prompt_id', () => {
  it('keeps prompt_id with tool_use_id so skill dispatch can be attributed', () => {
    const out = reduceRecord({ prompt_id: 'P-1a2b', tool_use_id: 'toolu_01xyz', description: 'private text' }, HOOK_EVENT_KEEP_LIST);
    expect(out.prompt_id).toBe('P-1a2b');
    expect(out.tool_use_id).toBe('toolu_01xyz');
    expect(out.description).toBe('REDACTED:DESCRIPTION');
  });
});

describe('HOOK_EVENT_KEEP_LIST: model usage and session summary', () => {
  it('keeps model names and usage enums so a reduced request can still be priced', () => {
    const out = reduceRecord({
      type: 'agent.usage.request', session_id: 's', request_id: 'req_1', message_id: 'msg_1',
      model_raw: 'claude-opus-4-5-20251101', model: 'claude-opus-4-5', speed: 'standard',
      inference_geo: 'us', service_tier: 'standard', stop_reason: 'end_turn', scope_kind: 'skill',
      scope_name: 'commit', input_tokens: 10, output_tokens: 5,
    }, HOOK_EVENT_KEEP_LIST);
    expect(out.model_raw).toBe('claude-opus-4-5-20251101');
    expect(out.model).toBe('claude-opus-4-5');
    expect(out.speed).toBe('standard');
    expect(out.stop_reason).toBe('end_turn');
    expect(out.input_tokens).toBe(10);
  });
  it('keeps timestamps and name lists of a session summary, cuts the dominant branch and still redacts the title', () => {
    const out = reduceHookEvent({
      type: 'agent.session.summary', started_at: '2026-01-01T00:00:00Z', ended_at: '2026-01-01T01:00:00Z',
      models: ['claude-opus-4-5'], primary_model: 'claude-opus-4-5', commands: ['commit'],
      tools: { Bash: { calls: 2, errors: 0 } }, title: 'Fix acme bank migration', branch_dominant: 'feature/acme-bank',
    }) as Record<string, unknown>;
    expect(out.started_at).toBe('2026-01-01T00:00:00Z');
    expect(out.models).toEqual(['claude-opus-4-5']);
    expect(out.tools).toEqual({ Bash: { calls: 2, errors: 0 } });
    expect(out.title).toBe('REDACTED:TITLE');
    expect(out.branch_dominant).toBe('REDACTED:BRANCH');
    expect((reduceHookEvent({ branch_dominant: 'feature/acme-EPMCDME-7-x' }) as Record<string, unknown>).branch_dominant).toBe('EPMCDME-7');
  });
  it('keeps price_meta and a subagent usage array of numbers and model names', () => {
    const priceMeta = { version: 1, source: 'litellm', source_date: '2026-12-01', models: { 'claude-opus-4-5': { input: 0.000005, output: 0.000025 } } };
    const usage = [{ model: 'claude-opus-4-5', input_tokens: 10, output_tokens: 5 }];
    const out = reduceHookEvent({ type: 'agent.subagent.usage', price_meta: priceMeta, usage, description: 'look at acme' }) as Record<string, unknown>;
    expect(out.price_meta).toEqual(priceMeta);
    expect(out.usage).toEqual(usage);
    expect(out.description).toBe('REDACTED:DESCRIPTION');
  });
  it('does not let free text ride along inside a kept list', () => {
    const out = reduceRecord({ commands: ['commit', 'summarise the acme bank contract for me'] }, HOOK_EVENT_KEEP_LIST);
    expect(out.commands).toEqual(['commit', 'REDACTED:COMMANDS']);
  });
});

describe('object keys and model-written names (EPMCDME-19112)', () => {
  const FREE_TEXT = 'review the SECRET contract';
  const leaks = (value: unknown): boolean => /review|secret|contract/i.test(JSON.stringify(value));

  it('replaces a free-text key of a kept map with the parent field and keeps its count', () => {
    const out = reduceHookEvent({
      type: 'agent.session.summary',
      skills: { [FREE_TEXT]: 1, 'codemie:msgraph': 2 },
      tools: { [FREE_TEXT]: 3, Read: 1 },
      agents: { [FREE_TEXT]: 1 },
    }) as Record<string, unknown>;
    expect(out.skills).toEqual({ 'REDACTED:SKILLS': 1, 'codemie:msgraph': 2 });
    expect(out.tools).toEqual({ 'REDACTED:TOOLS': 3, Read: 1 });
    expect(out.agents).toEqual({ 'REDACTED:AGENTS': 1 });
    expect(leaks(out)).toBe(false);
  });

  it('never names a placeholder after the text of a rejected key', () => {
    const out = reduceHookEvent({ skills: { [FREE_TEXT]: { 'other free text': 'more free text' } } }) as Record<string, unknown>;
    expect(out.skills).toEqual({ 'REDACTED:SKILLS': { 'REDACTED:SKILLS': 'REDACTED:SKILLS' } });
  });

  it('merges entries that land on one rejected key: numbers summed, objects merged, arrays joined', () => {
    const out = reduceHookEvent({
      skills: { 'a b': 1, 'c d': 2 },
      tools: { 'a b': { calls: 1 }, 'c d': { calls: 2 } },
      agents: { 'a b': ['x'], 'c d': ['y'] },
    }) as Record<string, unknown>;
    expect(out.skills).toEqual({ 'REDACTED:SKILLS': 3 });
    expect(out.tools).toEqual({ 'REDACTED:TOOLS': { calls: 3 } });
    expect(out.agents).toEqual({ 'REDACTED:AGENTS': ['x', 'y'] });
  });

  it('keeps the first of two merged entries of different types, except that a number replaces a string', () => {
    const merged = (first: unknown, second: unknown): unknown =>
      ((reduceHookEvent({ skills: { 'a b': first, 'c d': second } }) as Record<string, unknown>).skills as Record<string, unknown>)['REDACTED:SKILLS'];
    expect(merged({ calls: 5 }, 2)).toEqual({ calls: 5 });
    expect(merged(['x'], 2)).toEqual(['x']);
    expect(merged(2, { calls: 5 })).toBe(2);
    expect(merged('free text', 2)).toBe(2);
  });

  it('keeps __proto__ and constructor keys as own entries without touching the prototype', () => {
    const skills = JSON.parse('{"__proto__": 1, "constructor": 2}');
    const out = reduceHookEvent({ skills }) as { skills: Record<string, unknown> };
    expect(Object.keys(out.skills)).toEqual(['__proto__', 'constructor']);
    expect(Object.getPrototypeOf(out.skills)).toBe(Object.prototype);
    expect(out.skills.__proto__).toBe(1);
    expect(out.skills.constructor).toBe(2);
  });

  it('replaces a free-text top-level key with REDACTED:KEY', () => {
    const out = reduceRecord({ [FREE_TEXT]: 'a private value', cwd: 'repo' }, HOOK_EVENT_KEEP_LIST);
    expect(out).toEqual({ 'REDACTED:KEY': 'REDACTED:KEY', cwd: 'repo' });
  });

  it('sends skill_name, subagent_type and agent_type only when identifier-like', () => {
    const out = reduceHookEvent({
      tool_name: 'Skill',
      skill_name: FREE_TEXT,
      subagent_type: 'sdlc-factory:tech-lead',
      agent_type: 'review the plan',
    }) as Record<string, unknown>;
    expect(out).toEqual({
      tool_name: 'Skill',
      skill_name: 'REDACTED:SKILL-NAME',
      subagent_type: 'sdlc-factory:tech-lead',
      agent_type: 'REDACTED:AGENT-TYPE',
    });
  });

  it('keeps a confirmed name with a space and still replaces an unconfirmed one beside it', () => {
    const out = reduceHookEvent(
      { skills: { [FREE_TEXT]: 1, 'my skill': 2 }, tools: { 'my skill': 1 }, skill_name: 'my skill', agent_type: FREE_TEXT },
      { fields: new Set(['skill_name']), keys: { skills: new Set(['my skill']) } }
    ) as Record<string, unknown>;
    expect(out).toEqual({
      skills: { 'REDACTED:SKILLS': 1, 'my skill': 2 },
      tools: { 'REDACTED:TOOLS': 1 },
      skill_name: 'my skill',
      agent_type: 'REDACTED:AGENT-TYPE',
    });
  });

  it('keeps only the confirmed field in the rows of a list', () => {
    const usage = [{ scope_name: 'my reviewer', model: FREE_TEXT, deep: { scope_name: FREE_TEXT } }];
    expect(reduceHookEvent({ usage }, { rowFields: { usage: new Set(['scope_name']) } })).toEqual({
      usage: [{ scope_name: 'my reviewer', model: 'REDACTED:MODEL', deep: { scope_name: 'REDACTED:SCOPE-NAME' } }],
    });
    expect(reduceHookEvent({ usage })['usage'][0].scope_name).toBe('REDACTED:SCOPE-NAME');
  });

  it('does not extend a confirmed key to the entries nested under it', () => {
    const out = reduceHookEvent({ skills: { 'my skill': { 'my skill': 1 } } }, { keys: { skills: new Set(['my skill']) } }) as Record<string, unknown>;
    expect(out.skills).toEqual({ 'my skill': { 'REDACTED:SKILLS': 1 } });
  });

  it('keeps a real skill name and the empty name of an event that is not a skill call', () => {
    expect((reduceHookEvent({ skill_name: 'codemie:msgraph' }) as Record<string, unknown>).skill_name).toBe('codemie:msgraph');
    expect((reduceHookEvent({ skill_name: '' }) as Record<string, unknown>).skill_name).toBe('');
  });
});

describe('reducePrompt: commands and refs (CR-009, CR-006)', () => {
  it('does not read a path as a command when the adapter reports no command', () => {
    expect(reducePrompt('/tmp is full', { commandName: '' })).toBe('Chatted with the agent');
    expect(reducePrompt('/usr/bin/node run it', { commandName: '' })).toBe('Chatted with the agent');
  });
  it('still derives the command itself when no adapter value is supplied', () => {
    expect(reducePrompt('/review-pr !456 secret')).toBe('/review-pr !456 · Put review-pr on the job');
  });
  it('keeps short tracker prefixes and org/repo refs, not long bare words', () => {
    expect(reducePrompt('see AB#123 and org/repo#7 and #9', { commandName: '' })).toBe('AB#123 repo#7 #9 · Chatted with the agent');
    expect(reducePrompt('call secretproject#5 now', { commandName: '' })).toBe('Chatted with the agent');
  });
});

describe('nested undefined (CR-039)', () => {
  it('keeps an undefined value inside a kept container instead of turning it into a redacted string', () => {
    const out = reduceRecord({ tools: { Bash: { calls: 2, errors: undefined } } }, HOOK_EVENT_KEEP_LIST);
    expect(out.tools).toEqual({ Bash: { calls: 2, errors: undefined } });
  });
});

describe('reducePrompt phrases', () => {
  const commandPhrases = (name: string): string[] => COMMAND_PHRASES.map((phrase) => phrase(name));

  it('names the command without its plugin prefix in one of the command phrases', () => {
    const out = reducePrompt('/superpowers:brainstorming a new caching idea', { sessionId: 'session-1' });
    const [kept, phrase] = out.split(' · ');
    expect(kept).toBe('/superpowers:brainstorming');
    expect(commandPhrases('brainstorming')).toContain(phrase);
  });

  it('keeps one wording for every command prompt of a session', () => {
    const phraseOf = (raw: string): string => reducePrompt(raw, { sessionId: 'session-42' }).split(' · ')[1];
    const first = COMMAND_PHRASES.findIndex((phrase) => phrase('sdlc-standard') === phraseOf('/sdlc-factory:sdlc-standard EPMCDME-1 fix it'));
    expect(first).toBeGreaterThanOrEqual(0);
    expect(phraseOf('/sdlc-factory:code-review !4 look at auth')).toBe(COMMAND_PHRASES[first]('code-review'));
    expect(phraseOf('/review-pr and some other words')).toBe(COMMAND_PHRASES[first]('review-pr'));
  });

  it('picks the phrase from the session id, never from the removed text', () => {
    const a = reducePrompt('/sdlc-factory:sdlc-standard EPMCDME-1 the acme bank migration', { sessionId: 'session-7' });
    const b = reducePrompt('/sdlc-factory:sdlc-standard EPMCDME-1 something else entirely', { sessionId: 'session-7' });
    expect(a).toBe(b);
  });

  it('uses every command phrase across sessions', () => {
    const seen = new Set(
      Array.from({ length: 50 }, (_, i) => reducePrompt('/review-pr check auth', { sessionId: `session-${i}` }))
    );
    expect(seen).toEqual(new Set(commandPhrases('review-pr').map((phrase) => `/review-pr · ${phrase}`)));
  });

  it('uses the first command phrase when there is no session id', () => {
    expect(reducePrompt('/review-pr check auth')).toBe(`/review-pr · ${COMMAND_PHRASES[0]('review-pr')}`);
    expect(reducePrompt('/review-pr check auth', { sessionId: '' })).toBe(`/review-pr · ${COMMAND_PHRASES[0]('review-pr')}`);
  });

  it('always says it chatted with the agent when there is no command, whatever the session', () => {
    for (const sessionId of ['session-1', 'session-2', 'session-3', undefined]) {
      expect(reducePrompt('refactor the payment module', { sessionId })).toBe(CHATTED_PHRASE);
      expect(reducePrompt('see EPMCDME-5 please', { sessionId })).toBe(`EPMCDME-5 · ${CHATTED_PHRASE}`);
    }
  });

  it('bounds a phrase for a very long command name to 200 characters', () => {
    const out = reducePrompt(`/${'x'.repeat(300)} do it`, {});
    expect(out.length).toBeLessThanOrEqual(200);
    expect(out).not.toContain('do it');
  });
});
