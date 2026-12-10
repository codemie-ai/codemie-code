/**
 * `confirmClaudeCodeOtlp`: the consent question is put only when no answer is stored for the destination and no old
 * all-folders agreement carries over; what connect then records (a yes, a no, or nothing).
 * @group unit
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const promptMock = vi.hoisted(() => vi.fn());
const consentMock = vi.hoisted(() => vi.fn());
const noticeMock = vi.hoisted(() => vi.fn());

vi.mock('@/agents/plugins/claude-code-otlp/claude-code-otlp.allowlist.js', () => ({
  readAllowlistState: vi.fn(async () => ({ kind: 'absent' })),
}));
vi.mock('@/utils/project-root.js', () => ({ resolveProjectRoot: () => '/work/repo' }));
vi.mock('@/utils/processes.js', () => ({ resolveRepositoryName: vi.fn(async () => 'repo') }));
vi.mock('../connectors/claude-code-otlp.js', () => ({ writeClaudeCodeOtlpConfig: vi.fn(), CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE: 'status' }));
vi.mock('../prompts/analytics-confirmation.js', () => ({
  buildAnalyticsDetailLines: vi.fn(() => []),
  promptAnalyticsConfirmation: promptMock,
}));
vi.mock('../connect-consent.js', () => ({ readConnectConsent: consentMock, CONSENT_GRANT_COMMAND: 'codemie proxy analytics consent grant' }));
vi.mock('../session-analytics-notice.js', () => ({ printPlainNotice: noticeMock }));

const display = { profile: 'default' };
const key = { owner_hash: 'a'.repeat(64), api_identity: 'https://api.example.com', project: 'P' };

describe('confirmClaudeCodeOtlp consent', () => {
  beforeEach(() => {
    promptMock.mockReset().mockResolvedValue('enable');
    consentMock.mockReset().mockResolvedValue({ kind: 'none', carryOver: false });
    noticeMock.mockReset();
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  const questionAsked = (): boolean => 'workConsentQuestion' in (promptMock.mock.calls[0][0] as object);
  const run = async (opts: { scope?: 'user' | 'project'; yes?: boolean; flag?: boolean } = {}) => {
    const { confirmClaudeCodeOtlp } = await import('../claude-code-otlp-flow.js');
    return confirmClaudeCodeOtlp(opts.scope ?? 'user', false, Boolean(opts.yes), display, key, Boolean(opts.flag));
  };

  it.each(['user', 'project'] as const)('no answer (%s scope): the question is asked; Decline records a no', async (scope) => {
    const result = await run({ scope });
    expect(consentMock).toHaveBeenCalledWith(key);
    expect(questionAsked()).toBe(true);
    expect(result).toEqual({ answer: 'no', storedNo: false });
  });

  it('no answer: Confirm on the question records a yes', async () => {
    promptMock.mockResolvedValue('enable-with-consent');
    expect(await run()).toEqual({ answer: 'yes', storedNo: false });
  });

  it('a cancelled prompt is a decline of the whole analytics step', async () => {
    promptMock.mockResolvedValue('cancel');
    expect(await run()).toBe(false);
  });

  it.each([
    ['yes', { answer: undefined, storedNo: false }],
    ['no', { answer: undefined, storedNo: true }],
    ['unreadable', { answer: undefined, storedNo: false }],
  ] as const)('a stored %s: no question, nothing recorded', async (kind, expected) => {
    consentMock.mockResolvedValue({ kind });
    expect(await run()).toEqual(expected);
    expect(questionAsked()).toBe(false);
  });

  it.each([false, true])('an all-folders carry-over records a yes without asking (--yes %s)', async (yes) => {
    consentMock.mockResolvedValue({ kind: 'none', carryOver: true });
    expect(await run({ yes })).toEqual({ answer: 'yes', storedNo: false });
    if (!yes) expect(questionAsked()).toBe(false);
    else expect(promptMock).not.toHaveBeenCalled();
  });

  it.each(['user', 'project'] as const)('the flag with no answer records a yes for the destination (%s scope), no question', async (scope) => {
    expect(await run({ scope, flag: true })).toEqual({ answer: 'yes', storedNo: false });
    expect(questionAsked()).toBe(false);
  });

  it('the flag with --yes records a yes', async () => {
    expect(await run({ flag: true, yes: true })).toEqual({ answer: 'yes', storedNo: false });
    expect(promptMock).not.toHaveBeenCalled();
  });

  it('--yes alone records nothing and asks nothing', async () => {
    expect(await run({ yes: true })).toEqual({ answer: undefined, storedNo: false });
    expect(promptMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('a stored no stands against the flag (--yes %s): nothing recorded, the notice names the no and grant', async (yes) => {
    consentMock.mockResolvedValue({ kind: 'no' });
    expect(await run({ flag: true, yes })).toEqual({ answer: undefined, storedNo: true });
    expect(noticeMock).toHaveBeenCalledTimes(1);
    expect(String(noticeMock.mock.calls[0][0])).toContain('"no"');
    expect(String(noticeMock.mock.calls[0][0])).toContain('codemie proxy analytics consent grant');
  });

  it('the flag with no stored no prints the per-project notice', async () => {
    await run({ flag: true, yes: true });
    expect(noticeMock).toHaveBeenCalledTimes(1);
    expect(String(noticeMock.mock.calls[0][0])).toContain('whole project');
  });

  it('without the flag no notice is printed here', async () => {
    await run({ yes: true });
    expect(noticeMock).not.toHaveBeenCalled();
  });
});
