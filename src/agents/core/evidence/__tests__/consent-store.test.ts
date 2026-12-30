import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, parse } from 'node:path';
import {
  consentStatus,
  consentStorePath,
  disconnectAllFolders,
  disconnectFolder,
  listConsents,
  lookupConsent,
  resolveConsent,
} from '../consent-store.js';
import { projectConsentPath, writeAnswer } from '../project-consent.js';
import { connectAllFolders, connectFolder } from './work-consent-seed.js';
import { RECEIVER_OWNER_HASH, apiIdentity, ownerHash } from '../api-identity.js';
import { writeIngestDestination } from '@/cli/commands/shared/analytics-collection/stored-destination.js';

let home: string;
let work: string;
let prev: string | undefined;
const scope = { owner_hash: 'o'.repeat(64), api_identity: 'https://api.example.com', project: 'Proj-A' };

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'consent-'));
  prev = process.env.CODEMIE_HOME;
  process.env.CODEMIE_HOME = join(home, '.codemie');
  work = join(home, 'repo');
  mkdirSync(join(work, 'sub', 'deep'), { recursive: true });
});
afterEach(() => {
  if (prev === undefined) delete process.env.CODEMIE_HOME; else process.env.CODEMIE_HOME = prev;
  rmSync(home, { recursive: true, force: true });
});

describe('consent-store', () => {
  it('grants consent to the folder and its descendants only for the same owner, backend and project', async () => {
    await connectFolder(scope, work);
    expect(await resolveConsent(scope, join(work, 'sub', 'deep'))).toBeTruthy();
    expect(await resolveConsent({ ...scope, project: 'proj-a' }, work)).toBeTruthy(); // case-insensitive project
    expect(await resolveConsent({ ...scope, project: 'other' }, work)).toBeUndefined();
    expect(await resolveConsent({ ...scope, owner_hash: 'p'.repeat(64) }, work)).toBeUndefined();
    expect(await resolveConsent({ ...scope, api_identity: 'https://other.example.com' }, work)).toBeUndefined();
    expect(await resolveConsent(scope, join(home, 'moved'))).toBeUndefined();
    expect(await resolveConsent({ ...scope, project: ' ' }, work)).toBeUndefined();
  });

  it('without a known folder only the all-folders entry grants consent', async () => {
    await connectFolder(scope, work);
    expect(await lookupConsent(scope, undefined)).toEqual({ kind: 'none' });
    await connectAllFolders(scope);
    const any = await lookupConsent(scope, undefined);
    expect(any).toMatchObject({ kind: 'found', ref: expect.stringMatching(/^[0-9a-f]{16}$/) });
    // A known folder still prefers its folder-bound entry.
    const inFolder = await lookupConsent(scope, join(work, 'sub', 'deep'));
    expect(inFolder).toMatchObject({ kind: 'found' });
    expect(inFolder).not.toEqual(any);
  });

  it('a cloned .codemie workspace config grants nothing', async () => {
    mkdirSync(join(work, '.codemie'));
    writeFileSync(join(work, '.codemie', 'codemie-cli.config.json'), JSON.stringify({ codeMieProject: 'Proj-A', workConsent: true }));
    expect(await resolveConsent(scope, work)).toBeUndefined();
  });

  it('an old entry for a filesystem root or the home directory still reads as the consent it was', async () => {
    // This CLI adds no entry; one an older CLI left keeps covering the folders below it until it is revoked.
    await connectFolder(scope, parse(work).root);
    expect(await resolveConsent(scope, join(work, 'sub'))).toBeTruthy();
    expect(await disconnectFolder(scope, parse(work).root)).toBe(1);
    expect(await resolveConsent(scope, join(work, 'sub'))).toBeUndefined();
  });

  it('a corrupt or unknown-version store is no consent, and a disconnect will not overwrite it', async () => {
    await connectFolder(scope, work);
    writeFileSync(consentStorePath(), '{"version":1,"entries":[{"x":1}]}');
    expect(await resolveConsent(scope, work)).toBeUndefined();
    writeFileSync(consentStorePath(), '{"version":2,"entries":[]}');
    expect(await resolveConsent(scope, work)).toBeUndefined();
    writeFileSync(consentStorePath(), 'garbage');
    expect(await resolveConsent(scope, work)).toBeUndefined();
    await expect(disconnectFolder(scope, work)).rejects.toThrow(/unreadable/);
    expect(readFileSync(consentStorePath(), 'utf-8')).toBe('garbage');
  });

  it('disconnect removes consent, and a frozen reference stops holding', async () => {
    await connectFolder(scope, work);
    const ref = (await resolveConsent(scope, work))!;
    expect(await consentStatus(ref, scope, join(work, 'sub'))).toBe('holds');
    expect(await consentStatus(ref, scope, join(home, 'elsewhere'))).toBe('revoked');
    expect(await disconnectFolder(scope, work)).toBe(1);
    expect(await resolveConsent(scope, work)).toBeUndefined();
    expect(await consentStatus(ref, scope)).toBe('revoked');
  });

  it('repeated connect keeps the reference; disconnect then reconnect issues a new one that the old reference never matches', async () => {
    await connectFolder(scope, work);
    const first = (await resolveConsent(scope, work))!;
    await connectFolder(scope, work);
    expect(await resolveConsent(scope, work)).toBe(first);
    await disconnectFolder(scope, work);
    await connectFolder(scope, work);
    const second = (await resolveConsent(scope, work))!;
    expect(second).not.toBe(first);
    expect(await consentStatus(first, scope)).toBe('revoked');
    expect(await consentStatus(second, scope)).toBe('holds');
  });

  it('an entry without an incarnation is rejected and cannot authorize its old frozen reference', async () => {
    const other = join(home, 'other');
    mkdirSync(other);
    await connectFolder(scope, other);
    const otherRef = (await resolveConsent(scope, other))!;
    const raw = JSON.parse(readFileSync(consentStorePath(), 'utf-8')) as { entries: Array<Record<string, unknown>> };
    delete raw.entries[0].id;
    writeFileSync(consentStorePath(), JSON.stringify(raw));
    expect(await resolveConsent(scope, other)).toBeUndefined();
    expect(await consentStatus(otherRef, scope)).toBe('unknown');
    await expect(disconnectFolder(scope, other)).rejects.toThrow(/unreadable/);
  });

  it('a malformed entry id makes the store unreadable (no consent)', async () => {
    await connectFolder(scope, work);
    const raw = JSON.parse(readFileSync(consentStorePath(), 'utf-8')) as { entries: Array<Record<string, unknown>> };
    raw.entries[0].id = 7;
    writeFileSync(consentStorePath(), JSON.stringify(raw));
    expect(await resolveConsent(scope, work)).toBeUndefined();
  });

  it('the store lives under the CodeMie home, outside any repository', () => {
    expect(consentStorePath().startsWith(join(home, '.codemie'))).toBe(true);
    expect(consentStorePath().startsWith(work)).toBe(false);
  });

  it('concurrent disconnects of different folders never lose an update (serialized read-modify-save)', async () => {
    const folders = [1, 2, 3, 4, 5, 6].map((n) => { const f = join(home, `f${n}`); mkdirSync(f); return f; });
    for (const f of folders) await connectFolder(scope, f);
    await Promise.all(folders.slice(0, 5).map((f) => disconnectFolder(scope, f)));
    for (const f of folders.slice(0, 5)) expect(await resolveConsent(scope, f)).toBeUndefined(); // no revoke is restored by a racing one
    expect(await resolveConsent(scope, folders[5])).toBeTruthy();
  });

  it('a subfolder disconnect leaves the parent entry in force', async () => {
    await connectFolder(scope, work);
    const sub = join(work, 'sub');
    expect(await disconnectFolder(scope, sub)).toBe(0);
    expect(await resolveConsent(scope, sub)).toBeTruthy();
    expect(await disconnectFolder(scope, work)).toBe(1);
    expect(await resolveConsent(scope, sub)).toBeUndefined();
  });
  it('lists only the signed-in owner and backend entries, and keeps an unreadable store apart from none', async () => {
    await connectFolder(scope, work);
    await connectFolder({ ...scope, owner_hash: 'p'.repeat(64) }, join(work, 'sub'));
    await connectFolder({ ...scope, api_identity: 'https://other.example.com' }, join(work, 'sub', 'deep'));
    const owner = { owner_hash: scope.owner_hash, api_identity: scope.api_identity };

    const listed = await listConsents(owner);
    expect(listed.kind === 'ok' ? listed.entries.map((e) => e.project) : listed).toEqual(['Proj-A']);
    expect(listed.kind === 'ok' && listed.entries[0].owner_hash).toBe(scope.owner_hash);

    writeFileSync(consentStorePath(), '{ not json');
    expect(await listConsents(owner)).toEqual({ kind: 'unreadable' });
  });
});

describe('consent-store: all-folders entry', () => {
  const owner = { owner_hash: scope.owner_hash, api_identity: scope.api_identity };
  type Raw = { version: number; entries: Array<Record<string, unknown>> };
  const readRaw = (): Raw => JSON.parse(readFileSync(consentStorePath(), 'utf-8')) as Raw;

  it('covers two unrelated folders and any project of the same owner and backend', async () => {
    const other = join(home, 'elsewhere');
    mkdirSync(other);
    await connectAllFolders(owner);
    const a = await resolveConsent(scope, work);
    const b = await resolveConsent({ ...scope, project: 'Another-Project' }, other);
    expect(a).toBeTruthy();
    expect(b).toBe(a);
    expect(await resolveConsent({ ...scope, owner_hash: 'p'.repeat(64) }, work)).toBeUndefined();
    expect(await resolveConsent({ ...scope, api_identity: 'https://other.example.com' }, work)).toBeUndefined();
    expect(await resolveConsent({ ...scope, project: ' ' }, work)).toBeUndefined();
  });

  it('does not cover a project whose name is not Latin-1, and still covers a Latin-1 one', async () => {
    await connectAllFolders(owner);
    expect(await resolveConsent({ ...scope, project: 'Проект' }, work)).toBeUndefined();
    expect(await resolveConsent({ ...scope, project: 'Projekt-é' }, work)).toBeTruthy();
  });

  it('a frozen reference keeps holding in another cwd', async () => {
    await connectAllFolders(owner);
    const ref = (await resolveConsent(scope, work))!;
    expect(await consentStatus(ref, scope, join(home, 'moved'))).toBe('holds');
    expect(await consentStatus(ref, scope)).toBe('holds');
    expect(await disconnectAllFolders(owner)).toBe(1);
    expect(await consentStatus(ref, scope, work)).toBe('revoked');
  });

  it('a folder-bound match wins over the all-folders entry', async () => {
    await connectAllFolders(owner);
    const allRef = (await resolveConsent(scope, work))!;
    await connectFolder(scope, work);
    const folderRef = await resolveConsent(scope, join(work, 'sub'));
    expect(folderRef).toBeTruthy();
    expect(folderRef).not.toBe(allRef);
    expect(await resolveConsent(scope, join(home, 'unrelated'))).toBe(allRef);
  });

  it('is idempotent: a repeated connect keeps the reference', async () => {
    await connectAllFolders(owner);
    const first = (await resolveConsent(scope, work))!;
    await connectAllFolders(owner);
    expect(await resolveConsent(scope, work)).toBe(first);
    expect(readRaw().entries).toHaveLength(1);
  });

  it('disconnectFolder never removes it, disconnectAllFolders removes only it', async () => {
    await connectAllFolders(owner);
    await connectFolder(scope, work);
    expect(await disconnectFolder(owner, work)).toBe(1);
    expect(readRaw().entries.map((e) => e.all_folders)).toEqual([true]);
    await connectFolder(scope, work);
    expect(await disconnectAllFolders(owner)).toBe(1);
    expect(readRaw().entries.every((e) => e.all_folders !== true)).toBe(true);
    expect(readRaw().entries).toHaveLength(1);
    expect(await disconnectAllFolders(owner)).toBe(0);
  });

  it('is listed for its owner only', async () => {
    await connectAllFolders(owner);
    const listed = await listConsents(owner);
    expect(listed.kind === 'ok' ? listed.entries.map((e) => e.all_folders) : listed).toEqual([true]);
    const other = await listConsents({ ...owner, owner_hash: 'p'.repeat(64) });
    expect(other.kind === 'ok' && other.entries).toEqual([]);
  });

  it('an all_folders entry without both sentinels makes the store unreadable', async () => {
    await connectAllFolders(owner);
    const raw = readRaw();
    raw.entries[0].folder = '/some/folder';
    writeFileSync(consentStorePath(), JSON.stringify(raw));
    expect(await resolveConsent(scope, work)).toBeUndefined();
  });

  it('refuses to overwrite an unreadable store', async () => {
    mkdirSync(dirname(consentStorePath()), { recursive: true });
    writeFileSync(consentStorePath(), '{ not json');
    await expect(disconnectAllFolders(owner)).rejects.toThrow(/unreadable/);
  });

  it('compat (a): an older build still loads the store, never matches the entry, and keeps it', async () => {
    await connectAllFolders(owner);
    const raw = readRaw();
    // Verbatim copy of the previous validEntry and project match.
    const oldValid = (v: unknown): boolean => {
      if (!v || typeof v !== 'object') return false;
      const e = v as Record<string, unknown>;
      if (typeof e.id !== 'string' || !/^[0-9a-f]{16}$/.test(e.id)) return false;
      return ['owner_hash', 'api_identity', 'project', 'folder'].every((k) => typeof e[k] === 'string' && (e[k] as string).length > 0);
    };
    expect(raw.version).toBe(1);
    expect(raw.entries.every(oldValid)).toBe(true);
    const oldMatches = (e: Record<string, unknown>, s: typeof scope): boolean =>
      e.owner_hash === s.owner_hash && e.api_identity === s.api_identity && String(e.project).trim().toLowerCase() === s.project.trim().toLowerCase();
    expect(raw.entries.some((e) => oldMatches(e, scope))).toBe(false);
    // An old-style connect (folder entry written beside it) keeps the all-folders entry, extra field included.
    await connectFolder(scope, work);
    expect(readRaw().entries.filter((e) => e.all_folders === true)).toHaveLength(1);
  });

  it('compat (b): a store written by an older build loads and behaves unchanged', async () => {
    const canonical = await connectFolder(scope, work);
    // The oldest shape: no connected_at, no all_folders.
    writeFileSync(
      consentStorePath(),
      JSON.stringify({
        version: 1,
        entries: [{ owner_hash: scope.owner_hash, api_identity: scope.api_identity, project: scope.project, folder: canonical, id: '0123456789abcdef' }],
      })
    );
    expect(await resolveConsent(scope, join(work, 'sub'))).toBeTruthy();
    expect(await resolveConsent(scope, join(home, 'elsewhere'))).toBeUndefined();
    expect(await disconnectFolder(owner, work)).toBe(1);
    expect(await disconnectAllFolders(owner)).toBe(0);
  });
});

describe('consent-store: the chosen project (proxyProject) with no answer', () => {
  const proxy = { ...scope, project: 'Proxy-P', proxyProject: true };
  const owner = { owner_hash: scope.owner_hash, api_identity: scope.api_identity };

  it('an all-folders entry covers it in any folder and without a folder', async () => {
    await connectAllFolders(owner);
    const ref = await resolveConsent(proxy, join(work, 'sub'));
    expect(ref).toBeTruthy();
    expect(await lookupConsent(proxy, undefined)).toMatchObject({ kind: 'found', ref });
    expect(await consentStatus(ref!, proxy, join(home, 'moved'))).toBe('holds');
    expect(await resolveConsent({ ...proxy, owner_hash: 'p'.repeat(64) }, work)).toBeUndefined();
    expect(await resolveConsent({ ...proxy, api_identity: 'https://other.example.com' }, work)).toBeUndefined();
    expect(await resolveConsent({ ...proxy, project: ' ' }, work)).toBeUndefined();
  });

  it('a folder-only entry gives a new session no consent, and its frozen reference holds for the chosen project itself', async () => {
    await connectFolder(scope, work);
    await connectFolder({ ...scope, project: 'Proxy-P' }, join(work, 'sub'));
    expect(await lookupConsent(proxy, join(work, 'sub', 'deep'))).toEqual({ kind: 'none' });
    const folderRef = (await resolveConsent({ ...scope, project: 'Proxy-P' }, join(work, 'sub')))!;
    expect(await consentStatus(folderRef, proxy, join(work, 'sub'))).toBe('holds');
    // The same entries still cover a non-proxy scope as today.
    expect(await resolveConsent({ ...proxy, proxyProject: false }, join(work, 'sub'))).toBe(folderRef);
  });

  it('the all-folders entry never covers a chosen project whose name is not Latin-1', async () => {
    await connectAllFolders(owner);
    expect(await resolveConsent({ ...proxy, project: 'Проект' }, work)).toBeUndefined();
    expect(await resolveConsent({ ...proxy, project: 'Projekt-é' }, work)).toBeTruthy();
  });
});

describe('consent-store: an answer in the project consent record', () => {
  const canon = { owner_hash: ownerHash('user@example.com'), api_identity: apiIdentity('https://codemie.example.com/api'), project: 'Proj-A' };
  const owner = { owner_hash: canon.owner_hash, api_identity: canon.api_identity };
  const chosen = { ...canon, proxyProject: true };
  const workConsentBytes = (): string => readFileSync(consentStorePath(), 'utf-8');

  it('a stored no wins over an all-folders entry and a folder entry: none and revoked', async () => {
    await connectAllFolders(owner);
    await connectFolder(canon, work);
    const allRef = (await resolveConsent(chosen, join(home, 'x')))!;
    const folderRef = (await resolveConsent(canon, work))!;
    await writeAnswer(canon, 'no');
    const before = workConsentBytes();
    for (const s of [chosen, canon]) {
      expect(await lookupConsent(s, work)).toEqual({ kind: 'none' });
      expect(await lookupConsent(s, undefined)).toEqual({ kind: 'none' });
      expect(await consentStatus(allRef, s, work)).toBe('revoked');
      expect(await consentStatus(folderRef, s, work)).toBe('revoked');
    }
    expect(workConsentBytes()).toBe(before);
  });

  it('a yes is found in any folder and without one; a repeated yes keeps the ref, so its sessions keep publishing', async () => {
    await writeAnswer(canon, 'yes');
    const first = await lookupConsent(chosen, undefined);
    expect(first).toMatchObject({ kind: 'found', ref: expect.stringMatching(/^[0-9a-f]{16}$/) });
    const ref1 = (first as { ref: string }).ref;
    expect(await resolveConsent({ ...chosen, project: ' proj-a ' }, join(home, 'anywhere'))).toBe(ref1);
    expect(await consentStatus(ref1, chosen, join(home, 'anywhere'))).toBe('holds');
    await writeAnswer(canon, 'yes');
    expect(await resolveConsent(chosen, work)).toBe(ref1);
    expect(await consentStatus(ref1, chosen)).toBe('holds');
  });

  it('a yes after a no is a new consent: the earlier yes no longer holds', async () => {
    await writeAnswer(canon, 'yes');
    const ref1 = (await resolveConsent(chosen, work))!;
    await writeAnswer(canon, 'no');
    await writeAnswer(canon, 'yes');
    const ref2 = (await resolveConsent(chosen, work))!;
    expect(ref2).not.toBe(ref1);
    expect(await consentStatus(ref1, chosen)).toBe('revoked');
    expect(await consentStatus(ref2, chosen)).toBe('holds');
  });

  it('a carried-over yes keeps the sessions that froze the all-folders agreement publishing (AC9)', async () => {
    await connectAllFolders(owner);
    const allRef = (await resolveConsent(chosen, work))!;
    await connectFolder(canon, work);
    const folderRef = (await resolveConsent(canon, work))!;
    await writeAnswer(canon, 'yes');
    expect(await resolveConsent(chosen, work)).not.toBe(allRef);
    expect(await consentStatus(allRef, chosen, work)).toBe('holds');
    expect(await consentStatus(allRef, chosen)).toBe('holds');
    // A folder agreement that is still stored holds too; a reference no entry has does not.
    expect(await consentStatus(folderRef, chosen, work)).toBe('holds');
    expect(await consentStatus('0'.repeat(16), chosen, work)).toBe('revoked');
    // Once the old agreement is removed, its reference no longer holds.
    expect(await disconnectAllFolders(owner)).toBe(1);
    expect(await consentStatus(allRef, chosen, work)).toBe('revoked');
  });

  it('another owner on the same project gets no answer and falls back to its own entries', async () => {
    await writeAnswer(canon, 'no');
    const other = { ...chosen, owner_hash: ownerHash('other@example.com') };
    await connectAllFolders({ owner_hash: other.owner_hash, api_identity: other.api_identity });
    expect(await lookupConsent(other, work)).toMatchObject({ kind: 'found' });
  });

  it('an answer for one project leaves another project as today', async () => {
    await writeAnswer(canon, 'no');
    await connectAllFolders(owner);
    expect(await lookupConsent({ ...chosen, project: 'Proj-B' }, work)).toMatchObject({ kind: 'found' });
  });

  it('an unreadable answers file is unknown, never a yes, even with an all-folders entry', async () => {
    await connectAllFolders(owner);
    const allRef = (await resolveConsent(chosen, work))!;
    writeFileSync(projectConsentPath(), '{"version":2,"answers":[]}');
    expect(await lookupConsent(chosen, work)).toEqual({ kind: 'unknown' });
    expect(await lookupConsent(canon, work)).toEqual({ kind: 'unknown' });
    expect(await consentStatus(allRef, chosen, work)).toBe('unknown');
    writeFileSync(projectConsentPath(), 'garbage');
    expect(await lookupConsent(chosen, undefined)).toEqual({ kind: 'unknown' });
  });

  it('reads never change work-consent.json', async () => {
    await connectAllFolders(owner);
    await connectFolder(canon, work);
    const folderRef = (await resolveConsent(canon, work))!;
    const before = workConsentBytes();
    await lookupConsent(chosen, work);
    await consentStatus(folderRef, chosen, work);
    await writeAnswer(canon, 'yes');
    const ref = (await resolveConsent(chosen, work))!;
    await consentStatus(ref, chosen, work);
    await consentStatus(folderRef, chosen, work);
    await writeAnswer(canon, 'no');
    await lookupConsent(canon, work);
    await consentStatus(folderRef, chosen, work);
    expect(workConsentBytes()).toBe(before);
  });
});

describe('consent-store: the re-check of a frozen folder reference', () => {
  const own = { owner_hash: ownerHash('user@example.com'), api_identity: apiIdentity('https://codemie.example.com/api'), project: 'Proxy-P' };
  const owner = { owner_hash: own.owner_hash, api_identity: own.api_identity };
  const proxy = { ...own, proxyProject: true };
  const other = { ...own, project: 'Other-Q' };
  const elsewhere = (): string => join(home, 'elsewhere');
  const anyFolder = (): Array<string | undefined> => [work, elsewhere(), undefined];
  /** The reference an older CLI froze: the folder entry of `s.project`, resolved in its folder by a non-proxy scope. */
  const freeze = async (s: typeof own, folder: string): Promise<string> => {
    await connectFolder(s, folder);
    return (await resolveConsent(s, folder))!;
  };
  const fileBytes = (path: string): string | undefined => (existsSync(path) ? readFileSync(path, 'utf-8') : undefined);
  const bothFiles = (): Array<string | undefined> => [fileBytes(consentStorePath()), fileBytes(projectConsentPath())];

  it('with no answer, holds for the own project inside the folder and without one, and is revoked outside it or once removed', async () => {
    const ref = await freeze(own, work);
    expect(await consentStatus(ref, proxy, work)).toBe('holds');
    expect(await consentStatus(ref, proxy, join(work, 'sub', 'deep'))).toBe('holds');
    expect(await consentStatus(ref, proxy)).toBe('holds');
    expect(await consentStatus(ref, proxy, elsewhere())).toBe('revoked');
    expect(await disconnectFolder(owner, work)).toBe(1);
    expect(await consentStatus(ref, proxy, work)).toBe('revoked');
    expect(await consentStatus(ref, proxy)).toBe('revoked');
  });

  it('under a yes, holds whatever project the entry names and in any folder, until the entry is removed or a no is stored', async () => {
    const side = join(home, 'side');
    mkdirSync(side);
    const ownRef = await freeze(own, work);
    const otherRef = await freeze(other, side);
    await writeAnswer(own, 'yes');
    for (const s of [proxy, own]) {
      for (const ref of [ownRef, otherRef]) {
        for (const cwd of anyFolder()) expect(await consentStatus(ref, s, cwd)).toBe('holds');
      }
    }
    expect(await disconnectFolder(owner, work)).toBe(1);
    expect(await consentStatus(ownRef, proxy, work)).toBe('revoked');
    expect(await consentStatus(otherRef, proxy, work)).toBe('holds');
    await writeAnswer(own, 'no');
    expect(await consentStatus(otherRef, proxy, side)).toBe('revoked');
    expect(await consentStatus(otherRef, own, side)).toBe('revoked');
  });

  it("with no answer, another project's folder reference holds beside an all-folders entry, and without it waits for the answer", async () => {
    const ref = await freeze(other, work);
    await connectAllFolders(owner);
    for (const cwd of anyFolder()) expect(await consentStatus(ref, proxy, cwd)).toBe('holds');
    expect(await disconnectAllFolders(owner)).toBe(1);
    for (const cwd of anyFolder()) expect(await consentStatus(ref, proxy, cwd)).toBe('unknown');
    expect(await consentStatus(ref, own, work)).toBe('unknown');
    await writeAnswer(own, 'yes');
    for (const cwd of anyFolder()) expect(await consentStatus(ref, proxy, cwd)).toBe('holds');
    await writeAnswer(own, 'no');
    for (const cwd of anyFolder()) expect(await consentStatus(ref, proxy, cwd)).toBe('revoked');
  });

  it("with no answer, another project's folder reference is revoked once its entry is removed", async () => {
    const ref = await freeze(other, work);
    expect(await consentStatus(ref, proxy, work)).toBe('unknown');
    expect(await disconnectFolder(owner, work)).toBe(1);
    expect(await consentStatus(ref, proxy, work)).toBe('revoked');
  });

  it('a session opened under a folder consent keeps it, while a new session of the chosen project gets none', async () => {
    const ref = await freeze(own, work);
    // A resumed session re-checks the reference its record kept; only a new session is looked up.
    expect(await lookupConsent(proxy, work)).toEqual({ kind: 'none' });
    expect(await consentStatus(ref, proxy, work)).toBe('holds');
    await writeAnswer(own, 'yes');
    for (const cwd of anyFolder()) expect(await consentStatus(ref, proxy, cwd)).toBe('holds');
  });

  it('an unreadable store is unknown, with and without a yes, and no read changes either file', async () => {
    const ref = await freeze(own, work);
    writeFileSync(consentStorePath(), 'garbage');
    expect(await consentStatus(ref, proxy, work)).toBe('unknown');
    await writeAnswer(own, 'yes');
    const before = bothFiles();
    expect(await consentStatus(ref, proxy, work)).toBe('unknown');
    expect(await consentStatus(ref, proxy)).toBe('unknown');
    expect(await lookupConsent(proxy, work)).toMatchObject({ kind: 'found' });
    expect(bothFiles()).toEqual(before);
  });

  it("an all-folders entry that cannot cover the project leaves another project's folder reference waiting", async () => {
    const ref = await freeze(other, work);
    await connectAllFolders(owner);
    const notLatin1 = { ...proxy, project: 'Проект' };
    for (const cwd of anyFolder()) expect(await consentStatus(ref, notLatin1, cwd)).toBe('unknown');
  });

  it('under a yes, a folder entry of another owner or another environment is revoked', async () => {
    const strangerRef = await freeze({ ...own, owner_hash: ownerHash('other@example.com') }, work);
    const foreignRef = await freeze({ ...own, api_identity: apiIdentity('https://other.example.com/api') }, work);
    await writeAnswer(own, 'yes');
    for (const s of [proxy, own]) {
      expect(await consentStatus(strangerRef, s, work)).toBe('revoked');
      expect(await consentStatus(foreignRef, s, work)).toBe('revoked');
    }
  });

  it('a deleted store revokes a frozen folder reference, with and without a yes', async () => {
    const ref = await freeze(own, work);
    rmSync(consentStorePath());
    expect(await consentStatus(ref, proxy, work)).toBe('revoked');
    await writeAnswer(own, 'yes');
    expect(await consentStatus(ref, proxy, work)).toBe('revoked');
  });
});

describe('consent-store — the receiver-owned scope reads the ingest record', () => {
  const INGEST_URL = 'https://ingest.example.com/api';
  const ingestScope = { owner_hash: RECEIVER_OWNER_HASH, api_identity: apiIdentity(INGEST_URL), project: 'Sandbox' };

  it('a recorded yes grants consent, frozen as a reference that holds', async () => {
    await writeIngestDestination({ ingestUrl: INGEST_URL, project: 'Sandbox', consent: 'yes', receiverAssignsOwner: true });
    const ref = await resolveConsent(ingestScope, work);
    expect(ref).toMatch(/^[0-9a-f]{16}$/);
    expect(await lookupConsent(ingestScope, undefined)).toMatchObject({ kind: 'found', ref });
    expect(await consentStatus(ref as string, ingestScope, work)).toBe('holds');
  });

  it('a recorded no, no consent, another project or another ingest URL give none', async () => {
    await writeIngestDestination({ ingestUrl: INGEST_URL, project: 'Sandbox', consent: 'no', receiverAssignsOwner: true });
    expect(await resolveConsent(ingestScope, work)).toBeUndefined();
    await writeIngestDestination({ ingestUrl: INGEST_URL, project: 'Sandbox', receiverAssignsOwner: true });
    expect(await resolveConsent(ingestScope, work)).toBeUndefined();
    await writeIngestDestination({ ingestUrl: INGEST_URL, project: 'Sandbox', consent: 'yes', receiverAssignsOwner: true });
    expect(await resolveConsent({ ...ingestScope, project: 'other' }, work)).toBeUndefined();
    expect(await resolveConsent({ ...ingestScope, api_identity: apiIdentity('https://other.example.com/api') }, work)).toBeUndefined();
  });

  it('never reads project-consent.json for that owner, and a withdrawn consent revokes the frozen reference', async () => {
    await writeIngestDestination({ ingestUrl: INGEST_URL, project: 'Sandbox', consent: 'yes', receiverAssignsOwner: true });
    const ref = (await resolveConsent(ingestScope, work)) as string;
    await writeAnswer(ingestScope, 'yes');
    expect(await resolveConsent(ingestScope, work)).toBe(ref);
    await writeIngestDestination({ ingestUrl: INGEST_URL, project: 'Sandbox', consent: 'no', receiverAssignsOwner: true });
    expect(await consentStatus(ref, ingestScope, work)).toBe('revoked');
  });

  it('re-saving the ingest record with unchanged URL, project, and consent (e.g. changing flushIntervalSeconds) keeps the frozen reference holding', async () => {
    await writeIngestDestination({ ingestUrl: INGEST_URL, project: 'Sandbox', consent: 'yes', receiverAssignsOwner: true });
    const ref = (await resolveConsent(ingestScope, work)) as string;
    await writeIngestDestination({ ingestUrl: `${INGEST_URL}/`, project: 'Sandbox', consent: 'yes', receiverAssignsOwner: true, flushIntervalSeconds: 15 });
    expect(await resolveConsent(ingestScope, work)).toBe(ref);
    expect(await consentStatus(ref, ingestScope, work)).toBe('holds');
  });

  it('disconnecting and reconnecting with the same ingest URL, project, and consent yes keeps the frozen reference holding', async () => {
    const { storedDestinationPath } = await import('@/agents/core/analytics-destination/stored-destination.js');
    const { rmSync } = await import('node:fs');
    await writeIngestDestination({ ingestUrl: INGEST_URL, project: 'Sandbox', consent: 'yes', receiverAssignsOwner: true });
    const ref = (await resolveConsent(ingestScope, work)) as string;

    // Simulate proxy disconnect removing background-destination.json, then connecting again later.
    rmSync(storedDestinationPath(), { force: true });
    await writeIngestDestination({ ingestUrl: INGEST_URL, project: 'Sandbox', consent: 'yes', receiverAssignsOwner: true });

    expect(await resolveConsent(ingestScope, work)).toBe(ref);
    expect(await consentStatus(ref, ingestScope, work)).toBe('holds');
  });

  it('switching from receiver A to B and back to A with consent yes keeps A frozen references holding', async () => {
    await writeIngestDestination({ ingestUrl: INGEST_URL, project: 'Sandbox', consent: 'yes', receiverAssignsOwner: true });
    const refA = (await resolveConsent(ingestScope, work)) as string;

    await writeIngestDestination({ ingestUrl: 'https://receiver-b.example.com/api', project: 'Other', consent: 'yes', receiverAssignsOwner: true });
    await writeIngestDestination({ ingestUrl: INGEST_URL, project: 'Sandbox', consent: 'yes', receiverAssignsOwner: true });

    expect(await resolveConsent(ingestScope, work)).toBe(refA);
    expect(await consentStatus(refA, ingestScope, work)).toBe('holds');
  });

  it('an explicit consent no permanently revokes pre-withdrawal references even after re-granting yes, while new sessions stay stable across reconnects', async () => {
    const { storedDestinationPath } = await import('@/agents/core/analytics-destination/stored-destination.js');
    const { rmSync } = await import('node:fs');
    await writeIngestDestination({ ingestUrl: INGEST_URL, project: 'Sandbox', consent: 'yes', receiverAssignsOwner: true });
    const beforeNo = (await resolveConsent(ingestScope, work)) as string;

    await writeIngestDestination({ ingestUrl: INGEST_URL, project: 'Sandbox', consent: 'no', receiverAssignsOwner: true });
    expect(await consentStatus(beforeNo, ingestScope, work)).toBe('revoked');

    await writeIngestDestination({ ingestUrl: INGEST_URL, project: 'Sandbox', consent: 'yes', receiverAssignsOwner: true });
    const afterYes = (await resolveConsent(ingestScope, work)) as string;
    expect(afterYes).not.toBe(beforeNo);
    expect(await consentStatus(beforeNo, ingestScope, work)).toBe('revoked');
    expect(await consentStatus(afterYes, ingestScope, work)).toBe('holds');

    // Subsequent disconnect + connect keeps the post-regrant reference holding.
    rmSync(storedDestinationPath(), { force: true });
    await writeIngestDestination({ ingestUrl: INGEST_URL, project: 'Sandbox', consent: 'yes', receiverAssignsOwner: true });
    expect(await resolveConsent(ingestScope, work)).toBe(afterYes);
    expect(await consentStatus(afterYes, ingestScope, work)).toBe('holds');
  });

  it('a login-keyed scope ignores the ingest record', async () => {
    await writeIngestDestination({ ingestUrl: INGEST_URL, project: 'Proj-A', consent: 'yes', receiverAssignsOwner: true });
    expect(await resolveConsent(scope, work)).toBeUndefined();
  });
});
