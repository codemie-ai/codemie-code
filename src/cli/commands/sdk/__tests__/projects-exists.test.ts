import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ApiError } from 'codemie-sdk';

const getProjectDetail = vi.hoisted(() => vi.fn());

vi.mock('@/cli/commands/sdk/utils/cli-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/cli/commands/sdk/utils/cli-utils.js')>();
  return { ...actual, getSdkClient: vi.fn(async () => ({ projects: { getProjectDetail } })) };
});
vi.mock('ora', () => ({
  default: () => ({ start() { return this; }, stop() { return this; }, succeed() { return this; }, fail() { return this; } }),
}));

const { createProjectsSubcommand, PROJECT_NOT_FOUND_EXIT_CODE } = await import('../projects.js');

describe('sdk projects exists: HTTP status mapping', () => {
  let stderr: string[];
  let stdout: string[];
  let exitCodes: Array<number | undefined>;
  let onExit: () => void;
  let exited: Promise<void>;

  beforeEach(() => {
    stderr = [];
    stdout = [];
    exitCodes = [];
    exited = new Promise<void>((resolve) => (onExit = resolve));
    vi.spyOn(console, 'error').mockImplementation((...a) => void stderr.push(a.join(' ')));
    vi.spyOn(console, 'log').mockImplementation((...a) => void stdout.push(a.join(' ')));
    // The 404 path exits from the stdout write callback, so run that callback.
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown, cb?: () => void) => {
      stdout.push(String(chunk));
      setImmediate(() => cb?.());
      return true;
    }) as typeof process.stdout.write);
    // Real process.exit never returns; the 404 path then parks on a pending promise.
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      exitCodes.push(code);
      onExit();
    }) as typeof process.exit);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    getProjectDetail.mockReset();
  });

  async function exists(args: string[] = []): Promise<void> {
    const parsed = createProjectsSubcommand().parseAsync(['exists', 'proj', ...args], { from: 'user' });
    await Promise.race([parsed, exited]);
  }

  it('404 exits with the not-found code and reports exists:false', async () => {
    getProjectDetail.mockRejectedValue(new ApiError('Not found', 404));
    await exists(['--json']);
    expect(exitCodes).toEqual([PROJECT_NOT_FOUND_EXIT_CODE]);
    expect(stderr.join('\n')).toContain("Project 'proj' not found or not accessible");
    expect(stdout.join('')).toContain('"exists":false');
  });

  it('403 is a normal error (exit 1), never reported as not found', async () => {
    getProjectDetail.mockRejectedValue(new ApiError('Forbidden', 403));
    await exists();
    expect(exitCodes).toEqual([1]);
    expect(stderr.join('\n')).not.toContain('not found or not accessible');
  });
});
