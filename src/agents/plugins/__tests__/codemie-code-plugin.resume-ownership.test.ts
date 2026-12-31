/**
 * CodeMieCodePlugin.resolveResumeOwnership maps the CodeMie session UUID shown in the startup
 * banner to the opencode `ses_` id of the run it names, read from a real opencode.db through a
 * temp CODEMIE_HOME — so `codemie-code --resume <uuid-from-banner>` resumes the session (#724).
 *
 * @group unit
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { Session } from '../../core/session/types.js';
import { writeDb } from '../opencode/__tests__/opencode-db.js';

vi.mock('@/utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), success: vi.fn(), isDebugMode: () => false },
}));

// The plugin resolves the binary at module load; keep it off the real filesystem.
vi.mock('../codemie-code-binary.js', () => ({
  resolveCodemieOpenCodeBinary: vi.fn(() => '/mock/bin/codemie'),
  getPlatformPackage: vi.fn(() => '@codemieai/codemie-opencode-darwin-arm64'),
}));

const { CodeMieCodePlugin } = await import('../codemie-code.plugin.js');
const { isSqliteAvailable } = await import('../opencode/opencode.sqlite-reader.js');
const sqliteAvailable = await isSqliteAvailable();

const SECOND = 1000;
// Recent: a record file older than its own start is never scanned as a later record
const T0 = Date.now() - 10 * 60 * SECOND;

let root: string;
let project: string;
const previousHome = process.env.CODEMIE_HOME;

const sessionsDir = () => join(root, 'sessions');
const dbPath = () => join(root, 'opencode-storage', 'opencode', 'opencode.db');

function writeRecord(sessionId: string): void {
  const record: Session = {
    sessionId,
    agentName: 'codemie-code',
    provider: 'ai-run-sso',
    startTime: T0,
    workingDirectory: project,
    status: 'active',
    activeDurationMs: 0,
    // ensure-session seeds the placeholder: the record's native id is the CodeMie UUID itself
    correlation: { status: 'matched', retryCount: 0, agentSessionId: sessionId },
  };
  writeFileSync(join(sessionsDir(), `${sessionId}.json`), JSON.stringify(record));
}

async function writeDbSession(id: string, created: number, updated: number): Promise<void> {
  await writeDb(dbPath(), `
    CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT, slug TEXT, directory TEXT, title TEXT, version TEXT, time_created INTEGER, time_updated INTEGER, parent_id TEXT);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
    INSERT INTO session VALUES ('${id}', 'p', 's', '${project}', 't', '1.0.0', ${created}, ${updated}, NULL);
  `);
}

function resolve(resumeId: string): ReturnType<CodeMieCodePlugin['resolveResumeOwnership']> {
  return new CodeMieCodePlugin().resolveResumeOwnership({
    resumeId,
    cwd: process.cwd(),
    env: process.env,
  });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'codemie-code-resume-'));
  project = join(root, 'project');
  mkdirSync(project);
  process.env.CODEMIE_HOME = root;
  mkdirSync(sessionsDir(), { recursive: true });
  mkdirSync(join(root, 'opencode-storage', 'opencode'), { recursive: true });
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.CODEMIE_HOME;
  else process.env.CODEMIE_HOME = previousHome;
  rmSync(root, { recursive: true, force: true });
});

describe('CodeMieCodePlugin.resolveResumeOwnership', () => {
  it.skipIf(!sqliteAvailable)('maps the banner UUID to the ses_ id of the run it names', async () => {
    const uuid = '2a54c729-deb5-4bf6-85cc-020c7001b022';
    writeRecord(uuid);
    await writeDbSession('ses_e76f97506ffe', T0 + SECOND, T0 + 2 * SECOND);

    const result = await resolve(uuid);

    expect(result).toEqual({
      supported: true,
      owned: true,
      nativeResumeId: 'ses_e76f97506ffe',
      fallbackResumeCommand: 'codemie-code --session ses_e76f97506ffe',
      auditData: {
        nativeAgent: 'codemie-code',
        nativeResumeId: 'ses_e76f97506ffe',
        codemieSessionId: uuid,
      },
    });
  });

  it('passes a bare ses_ id through as the native id', async () => {
    const result = await resolve('ses_e76f97506ffe');

    expect(result).toEqual({
      supported: true,
      owned: true,
      nativeResumeId: 'ses_e76f97506ffe',
      fallbackResumeCommand: 'codemie-code --session ses_e76f97506ffe',
      auditData: {
        nativeAgent: 'codemie-code',
        nativeResumeId: 'ses_e76f97506ffe',
      },
    });
  });

  it('reports an unknown id as not owned, with the fallback command using the given id', async () => {
    const result = await resolve('nope');

    expect(result).toEqual({
      supported: true,
      owned: false,
      nativeResumeId: undefined,
      fallbackResumeCommand: 'codemie-code --session nope',
      auditData: {
        nativeAgent: 'codemie-code',
        nativeResumeId: 'nope',
      },
    });
  });
});