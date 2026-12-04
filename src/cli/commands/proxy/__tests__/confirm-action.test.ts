/**
 * `confirmAction`: show what an action touches, then `--yes`, the unattended rule, or the Confirm / Decline question.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const promptMock = vi.fn();
const nonInteractiveMock = vi.fn();
const deprecateMock = vi.fn();

vi.mock('inquirer', () => ({ default: { prompt: promptMock } }));
vi.mock('@/utils/interactive.js', async (orig) => ({
  ...(await orig<typeof import('@/utils/interactive.js')>()),
  isNonInteractiveEnvironment: nonInteractiveMock,
}));
vi.mock('@/cli/deprecation.js', async (orig) => ({
  ...(await orig<typeof import('@/cli/deprecation.js')>()),
  deprecate: deprecateMock,
}));

const ENTRY = { kind: 'deprecated' as const, old: 'old form', replacement: 'new form' };

describe('confirmAction', () => {
  let out: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    promptMock.mockReset().mockResolvedValue({ confirm: true });
    nonInteractiveMock.mockReset().mockReturnValue(false);
    deprecateMock.mockReset();
    out = vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  const confirm = async (yes: boolean) => {
    const { confirmAction } = await import('../confirm-action.js');
    return confirmAction({ show: ['line one', 'line two'], question: 'Go on?', yes, unattended: ENTRY });
  };

  it('prints what it shows, asks the question and returns the answer', async () => {
    expect(await confirm(false)).toBe(true);
    expect(out.mock.calls.flat()).toEqual(['line one', 'line two']);
    expect(promptMock).toHaveBeenCalledWith([expect.objectContaining({ message: 'Go on?' })]);
    promptMock.mockResolvedValue({ confirm: false });
    expect(await confirm(false)).toBe(false);
    expect(deprecateMock).not.toHaveBeenCalled();
  });

  it('--yes: shows, asks nothing, goes on', async () => {
    expect(await confirm(true)).toBe(true);
    expect(out).toHaveBeenCalledWith('line one');
    expect(promptMock).not.toHaveBeenCalled();
    expect(deprecateMock).not.toHaveBeenCalled();
  });

  it('no terminal without --yes: shows, writes the deprecation notice and goes on', async () => {
    nonInteractiveMock.mockReturnValue(true);
    expect(await confirm(false)).toBe(true);
    expect(out).toHaveBeenCalledWith('line one');
    expect(promptMock).not.toHaveBeenCalled();
    expect(deprecateMock).toHaveBeenCalledWith(ENTRY);
  });
});
