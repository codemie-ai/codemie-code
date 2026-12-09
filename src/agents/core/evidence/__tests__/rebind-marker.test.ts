/**
 * EPMCDME-18473: the rebind sidecar and the lookup of a moved session's previous destination record.
 * @group unit
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recordKey, createOrRead, evidenceDir, type EvidenceFields } from '../record-store.js';
import { otherDestinationRecord, markRebind, readRebind, clearRebind } from '../rebind-marker.js';

let home: string;
let saved: string | undefined;

function fields(sessionId: string, over: Partial<EvidenceFields> = {}): EvidenceFields {
  return {
    session_id: sessionId, launch_mode: 'native', routed_via_codemie: false, routing_proof: 'proven',
    organization: 'Org', project: 'proj', project_source: 'profile', repo_key: 'h/a/b',
    api_identity: 'https://api.example.com', owner_hash: 'a'.repeat(64), profile: 'p', ...over,
  };
}
const keyOf = (f: EvidenceFields) => recordKey(f.api_identity, f.owner_hash, f.session_id);
const file = (key: string) => join(evidenceDir(), `${key}.json`);
function setCreated(key: string, ms: number): void {
  const r = JSON.parse(readFileSync(file(key), 'utf-8'));
  r.created = ms;
  writeFileSync(file(key), JSON.stringify(r));
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'rebind-marker-'));
  saved = process.env.CODEMIE_HOME;
  process.env.CODEMIE_HOME = home;
});
afterEach(() => {
  if (saved === undefined) delete process.env.CODEMIE_HOME; else process.env.CODEMIE_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

describe('otherDestinationRecord (EPMCDME-18473)', () => {
  const env1 = fields('s1', { api_identity: 'https://one.example.com', owner_hash: 'a'.repeat(64), project: 'proj-a' });
  const env2 = fields('s1', { api_identity: 'https://two.example.com', owner_hash: 'b'.repeat(64), project: 'proj-b' });
  const env3 = fields('s1', { api_identity: 'https://three.example.com', owner_hash: 'c'.repeat(64), project: 'proj-c' });

  it("returns the session's validated record made under another destination", async () => {
    await createOrRead(keyOf(env1), env1);
    await createOrRead(keyOf(env2), env2);
    const r = await otherDestinationRecord('s1', keyOf(env2));
    expect(r).toMatchObject({ api_identity: 'https://one.example.com', owner_hash: 'a'.repeat(64), project: 'proj-a' });
  });

  it('after two moves it returns the most recent previous record, whatever the directory order', async () => {
    await createOrRead(keyOf(env1), env1);
    await createOrRead(keyOf(env2), env2);
    await createOrRead(keyOf(env3), env3);
    setCreated(keyOf(env1), 1_000);
    setCreated(keyOf(env2), 2_000);
    expect((await otherDestinationRecord('s1', keyOf(env3)))?.project).toBe('proj-b');
    setCreated(keyOf(env1), 3_000);
    expect((await otherDestinationRecord('s1', keyOf(env3)))?.project).toBe('proj-a');
  });

  it('is undefined when only the excepted key holds a record for the session', async () => {
    await createOrRead(keyOf(env2), env2);
    await createOrRead(keyOf(fields('s2')), fields('s2'));
    expect(await otherDestinationRecord('s1', keyOf(env2))).toBeUndefined();
  });

  it('is undefined for a file whose content does not match its key', async () => {
    await createOrRead(keyOf(env1), env1);
    const forged = recordKey('https://forged.example.com', 'c'.repeat(64), 's1');
    writeFileSync(file(forged), readFileSync(file(keyOf(env1)), 'utf-8'));
    writeFileSync(file(keyOf(env1)), '{not json');
    expect(await otherDestinationRecord('s1', keyOf(env2))).toBeUndefined();
  });
});

describe('the rebind marker (EPMCDME-18473)', () => {
  const key = 'f'.repeat(64);

  it('is written once, read back until cleared, and reports a successful write', async () => {
    expect(await markRebind(key, { from: 'dest-1', fields: { project: 'a' } })).toBe(true);
    expect(await markRebind(key, { from: 'dest-2', fields: { project: 'b' } })).toBe(true); // a concurrent hook's marker wins
    expect(await readRebind(key)).toEqual({ from: 'dest-1', fields: { project: 'a' } });
    await clearRebind(key);
    expect(await readRebind(key)).toBeUndefined();
  });

  it('reports false, never a throw, when the marker cannot be written', async () => {
    writeFileSync(join(home, 'analytics'), 'not a directory'); // the evidence directory cannot be created
    expect(await markRebind(key, { from: 'dest-1', fields: {} })).toBe(false);
  });
});
