import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigurationError } from '@/utils/errors.js';
import { apiIdentity, ownerHash } from '../api-identity.js';
import { consentRef } from '../consent-store.js';
import {
  answerKeyOf,
  answerRef,
  listAnswers,
  projectConsentPath,
  readAnswer,
  writeAnswer,
} from '../project-consent.js';

let home: string;
let prev: string | undefined;
const key = { owner_hash: ownerHash('user@example.com'), api_identity: apiIdentity('https://codemie.example.com/api'), project: 'Proj-A' };

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'project-consent-'));
  prev = process.env.CODEMIE_HOME;
  process.env.CODEMIE_HOME = join(home, '.codemie');
});
afterEach(() => {
  if (prev === undefined) delete process.env.CODEMIE_HOME; else process.env.CODEMIE_HOME = prev;
  rmSync(home, { recursive: true, force: true });
});

describe('project consent answers', () => {
  it('reads none when the file is missing', async () => {
    expect(await readAnswer(key)).toBe('none');
    expect(await listAnswers({ owner_hash: key.owner_hash, api_identity: key.api_identity })).toEqual([]);
  });

  it('lives under the CodeMie home as project-consent.json', () => {
    expect(projectConsentPath()).toBe(join(home, '.codemie', 'project-consent.json'));
  });

  it('writes exactly version 1 plus an answers array of the answer keys, mode 0600', async () => {
    const before = Date.now();
    const a = await writeAnswer(key, 'yes');
    const raw = JSON.parse(readFileSync(projectConsentPath(), 'utf-8')) as Record<string, unknown>;
    expect(Object.keys(raw).sort()).toEqual(['answers', 'version']);
    expect(raw.version).toBe(1);
    const answers = raw.answers as Array<Record<string, unknown>>;
    expect(answers).toHaveLength(1);
    expect(Object.keys(answers[0]).sort()).toEqual(['answer', 'answered_at', 'api_identity', 'id', 'owner_hash', 'project']);
    expect(a).toMatchObject({ ...key, answer: 'yes', id: expect.stringMatching(/^[0-9a-f]{16}$/) });
    expect(a.answered_at).toBeGreaterThanOrEqual(before);
    if (process.platform !== 'win32') expect(statSync(projectConsentPath()).mode & 0o777).toBe(0o600);
    expect(await readAnswer(key)).toEqual(a);
  });

  it('a project differing only by case or surrounding whitespace is the same key', async () => {
    await writeAnswer({ ...key, project: '  proj-a ' }, 'yes');
    expect(await readAnswer({ ...key, project: 'PROJ-A' })).toMatchObject({ answer: 'yes', project: 'proj-a' });
    await writeAnswer({ ...key, project: 'Proj-A' }, 'no');
    const listed = await listAnswers({ owner_hash: key.owner_hash, api_identity: key.api_identity });
    expect(listed).toHaveLength(1);
    expect(await readAnswer({ ...key, project: ' proj-A' })).toMatchObject({ answer: 'no' });
  });

  it('another owner or environment on the same project gets no answer', async () => {
    await writeAnswer(key, 'yes');
    expect(await readAnswer({ ...key, owner_hash: ownerHash('other@example.com') })).toBe('none');
    expect(await readAnswer({ ...key, api_identity: apiIdentity('https://other.example.com') })).toBe('none');
    expect(await readAnswer({ ...key, project: 'Proj-B' })).toBe('none');
  });

  it('a repeated yes keeps its id and ref; a no replaces the yes and a later yes is a new one', async () => {
    const first = await writeAnswer(key, 'yes');
    const second = await writeAnswer(key, 'yes');
    expect(second).toEqual(first);
    expect(answerRef(first)).toMatch(/^[0-9a-f]{16}$/);
    const no = await writeAnswer(key, 'no');
    expect(await readAnswer(key)).toEqual(no);
    const again = await writeAnswer(key, 'yes');
    expect(again.id).not.toBe(first.id);
    expect(answerRef(again)).not.toBe(answerRef(first));
  });

  it.skipIf(process.platform === 'win32')('creates a missing CodeMie home with mode 0700', async () => {
    await writeAnswer(key, 'yes');
    expect(statSync(join(home, '.codemie')).mode & 0o777).toBe(0o700);
  });

  it('answerRef is in a different domain from consentRef for the same parts', async () => {
    const a = await writeAnswer(key, 'yes');
    const asEntry = { owner_hash: a.owner_hash, api_identity: a.api_identity, project: a.project, folder: '*', id: a.id, all_folders: true as const };
    expect(answerRef(a)).not.toBe(consentRef(asEntry));
  });

  it('lists only the answers of one owner and environment', async () => {
    await writeAnswer(key, 'yes');
    await writeAnswer({ ...key, project: 'Proj-B' }, 'no');
    await writeAnswer({ ...key, owner_hash: ownerHash('other@example.com') }, 'yes');
    const listed = await listAnswers({ owner_hash: key.owner_hash, api_identity: key.api_identity });
    expect(listed === 'unreadable' ? listed : listed.map((a) => [a.project, a.answer])).toEqual([['Proj-A', 'yes'], ['Proj-B', 'no']]);
  });

  it.each([
    ['garbage', 'not json'],
    ['unknown version', JSON.stringify({ version: 2, answers: [] })],
    ['bad answer', JSON.stringify({ version: 1, answers: [{ ...key, answer: 'maybe', id: '0123456789abcdef', answered_at: 1 }] })],
    ['bad id', JSON.stringify({ version: 1, answers: [{ ...key, answer: 'yes', id: 'x', answered_at: 1 }] })],
  ])('an unreadable file (%s) reads unreadable and is never overwritten', async (_name, content) => {
    mkdirSync(join(home, '.codemie'), { recursive: true });
    writeFileSync(projectConsentPath(), content);
    expect(await readAnswer(key)).toBe('unreadable');
    expect(await listAnswers({ owner_hash: key.owner_hash, api_identity: key.api_identity })).toBe('unreadable');
    const err = await writeAnswer(key, 'yes').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigurationError);
    expect((err as Error).message).toContain(projectConsentPath());
    expect(readFileSync(projectConsentPath(), 'utf-8')).toBe(content);
  });

  it('refuses a non-canonical owner or environment and an empty project', async () => {
    await expect(writeAnswer({ ...key, owner_hash: 'user@example.com' }, 'yes')).rejects.toBeInstanceOf(ConfigurationError);
    await expect(writeAnswer({ ...key, api_identity: 'https://CodeMie.example.com/api/' }, 'yes')).rejects.toBeInstanceOf(ConfigurationError);
    await expect(writeAnswer({ ...key, project: '  ' }, 'yes')).rejects.toBeInstanceOf(ConfigurationError);
  });

  it('answerKeyOf builds the canonical key from a destination', () => {
    expect(answerKeyOf({ project: ' Proj-A ', environmentUrl: 'https://CodeMie.example.com/api/', owner: ' User@Example.com' })).toEqual({
      owner_hash: key.owner_hash,
      api_identity: key.api_identity,
      project: 'Proj-A',
    });
  });
});
