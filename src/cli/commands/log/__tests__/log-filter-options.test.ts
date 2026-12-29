/**
 * `codemie log` filters: an invalid or impossible `--from`, `--to` or `--last` stops the command
 * with exit 1 and a message naming the option and the value, on `log`, `log debug` and
 * `log list-sessions` alike; valid values reach the readers.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const readLogsMock = vi.fn();
const listSessionsMock = vi.fn();
vi.mock('../reader.js', () => ({
  LogReader: class {
    readLogs = readLogsMock;
    getMostRecentLogFile = vi.fn();
  },
  SessionReader: class {
    listSessions = listSessionsMock;
    readSession = vi.fn();
    readSessionConversation = vi.fn();
  },
}));
const loggerErrorMock = vi.fn();
vi.mock('../../../../utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: (...a: unknown[]) => loggerErrorMock(...a) },
}));

const NOW = Date.UTC(2026, 11, 17, 12, 0);

let exit: ReturnType<typeof vi.spyOn>;
let error: ReturnType<typeof vi.spyOn>;
let log: ReturnType<typeof vi.spyOn>;
let savedDebug: string | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  savedDebug = process.env.CODEMIE_DEBUG;
  delete process.env.CODEMIE_DEBUG;
  readLogsMock.mockResolvedValue([]);
  listSessionsMock.mockReturnValue([]);
  exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  error = vi.spyOn(console, 'error').mockImplementation(() => {});
  log = vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (savedDebug === undefined) delete process.env.CODEMIE_DEBUG;
  else process.env.CODEMIE_DEBUG = savedDebug;
});

async function run(args: string[]): Promise<void> {
  const { createLogCommand } = await import('../index.js');
  await createLogCommand().parseAsync(args, { from: 'user' });
}

const invalid: Array<[string[], string]> = [
  [['--from', '2026-02-30', '--to', '2026-02-30'], 'Invalid --from date "2026-02-30"'],
  [['--from', '2026-13-01'], 'Invalid --from date "2026-13-01"'],
  [['--from', '2026-02-30T10:00'], 'Invalid --from date "2026-02-30T10:00"'],
  [['--to', '2026-04-31T00:00Z'], 'Invalid --to date "2026-04-31T00:00Z"'],
  [['--last', '3x'], 'Invalid --last duration "3x"'],
  [['--last', '0d'], 'Invalid --last duration "0d"'],
  [['--last', '99999999999d'], 'Invalid --last duration "99999999999d"'],
];

describe.each([[[]], [['debug']], [['list-sessions']]])('codemie log %j with an invalid filter', (subcommand) => {
  it.each(invalid)('%j exits 1 naming the option and the value', async (args, message) => {
    await run([...subcommand, ...args]);

    expect(exit).toHaveBeenCalledWith(1);
    expect(error.mock.calls.map((c) => String(c[0])).join('')).toContain(message);
    expect(log).not.toHaveBeenCalled();
    expect(readLogsMock).not.toHaveBeenCalled();
    expect(listSessionsMock).not.toHaveBeenCalled();
    expect(loggerErrorMock).toHaveBeenCalledTimes(1);
    expect(loggerErrorMock).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ message: expect.stringContaining(message) }));
  });
});

describe('codemie log with a valid filter', () => {
  it.each([
    [['--from', '2024-02-29'], '2024-02-29T00:00:00.000Z'],
    [['--from', '2024-02-29T12:00Z'], '2024-02-29T12:00:00.000Z'],
    [['--last', '7d'], '2026-12-10T12:00:00.000Z'],
  ])('%j reads the logs from %s', async (args, fromDate) => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });

    await run(args);

    expect(exit).not.toHaveBeenCalled();
    expect(readLogsMock).toHaveBeenCalledWith(expect.objectContaining({ fromDate: new Date(fromDate) }), 50);
  });

  it('list-sessions --last 7d filters the sessions from seven days ago', async () => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });

    await run(['list-sessions', '--last', '7d']);

    expect(exit).not.toHaveBeenCalled();
    expect(listSessionsMock).toHaveBeenCalledWith(expect.objectContaining({ fromDate: new Date('2026-12-10T12:00:00.000Z') }));
  });

  it('debug --level error reaches the log reader', async () => {
    await run(['debug', '--level', 'error']);

    expect(exit).not.toHaveBeenCalled();
    expect(readLogsMock).toHaveBeenCalledWith(expect.objectContaining({ level: 'error' }), 50);
  });
});
