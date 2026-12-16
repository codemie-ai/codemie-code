import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { ConfigurationError } from '@/utils/errors.js';
import { getCodemiePath } from '@/utils/paths.js';
import { acquirePidLock } from '@/utils/pid-lock.js';
import { apiIdentity, ownerHash } from './api-identity.js';
import { atomicReplace } from './record-store.js';

/*
 * Consent answers: one yes or no per project + environment + login owner, valid in every folder. User-local, in a
 * file older CLIs ignore (`work-consent.json` is never written here). An unreadable or unknown-version file is
 * `unreadable`: lookups treat it as unknown (never a yes), the writer never overwrites it. On the hook path: keep
 * imports light.
 */

const STORE_VERSION = 1;

export interface ConsentAnswer {
  owner_hash: string;
  api_identity: string;
  project: string;
  answer: 'yes' | 'no';
  /** Incarnation, random per recorded answer. A yes repeated over a yes keeps it; a yes after a no gets a new one. */
  id: string;
  answered_at: number;
}

export type AnswerKey = Pick<ConsentAnswer, 'owner_hash' | 'api_identity' | 'project'>;

type Loaded = ConsentAnswer[] | 'unreadable';

/** The consent answers' file (`project-consent.json` in the CodeMie home), for the store and for messages that name it. */
export function projectConsentPath(): string {
  return getCodemiePath('project-consent.json');
}

/** A project name differing only by case or surrounding whitespace is the same key. */
const projectKey = (p: string): string => p.trim().toLowerCase();

const sameKey = (a: AnswerKey, b: AnswerKey): boolean =>
  a.owner_hash === b.owner_hash && a.api_identity === b.api_identity && projectKey(a.project) === projectKey(b.project);

function validAnswer(v: unknown): v is ConsentAnswer {
  if (!v || typeof v !== 'object') return false;
  const a = v as Record<string, unknown>;
  return (
    ['owner_hash', 'api_identity', 'project'].every((k) => typeof a[k] === 'string' && (a[k] as string).trim().length > 0) &&
    (a.answer === 'yes' || a.answer === 'no') &&
    typeof a.id === 'string' &&
    /^[0-9a-f]{16}$/.test(a.id) &&
    typeof a.answered_at === 'number' &&
    Number.isFinite(a.answered_at)
  );
}

async function load(): Promise<Loaded> {
  let raw: string;
  try {
    raw = await readFile(projectConsentPath(), 'utf-8');
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? [] : 'unreadable';
  }
  try {
    const parsed = JSON.parse(raw) as { version?: unknown; answers?: unknown };
    if (parsed.version !== STORE_VERSION || !Array.isArray(parsed.answers) || !parsed.answers.every(validAnswer)) return 'unreadable';
    return (parsed.answers as ConsentAnswer[]).map(({ owner_hash, api_identity, project, answer, id, answered_at }) => ({
      owner_hash,
      api_identity,
      project,
      answer,
      id,
      answered_at,
    }));
  } catch {
    return 'unreadable';
  }
}

/** The answer for this owner, environment and project; `none` without one; `unreadable` when the file cannot be read. */
export async function readAnswer(key: AnswerKey): Promise<ConsentAnswer | 'none' | 'unreadable'> {
  const answers = await load();
  if (answers === 'unreadable') return answers;
  return answers.find((a) => sameKey(a, key)) ?? 'none';
}

/** The answers of one owner and environment, whatever the project. */
export async function listAnswers(scope: Omit<AnswerKey, 'project'>): Promise<ConsentAnswer[] | 'unreadable'> {
  const answers = await load();
  if (answers === 'unreadable') return answers;
  return answers.filter((a) => a.owner_hash === scope.owner_hash && a.api_identity === scope.api_identity);
}

function assertCanonical(key: AnswerKey): void {
  if (!/^[0-9a-f]{64}$/.test(key.owner_hash)) throw new ConfigurationError('A consent answer needs the canonical owner hash.');
  let canonical: string | undefined;
  try {
    canonical = apiIdentity(key.api_identity);
  } catch {
    canonical = undefined;
  }
  if (canonical !== key.api_identity) throw new ConfigurationError('A consent answer needs the canonical API identity.');
  if (!key.project.trim()) throw new ConfigurationError('A CodeMie project is required for a consent answer.');
}

/**
 * Records the answer, replacing any earlier one for the key. A yes over a stored yes changes nothing and returns the
 * stored one, so the sessions publishing under it keep their consent reference; any other write gets a new incarnation
 * id (a yes after a no is a new consent). Refuses to overwrite an unreadable or unknown-version file.
 */
export async function writeAnswer(key: AnswerKey, answer: 'yes' | 'no'): Promise<ConsentAnswer> {
  assertCanonical(key);
  const path = projectConsentPath();
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const lock = await acquirePidLock(`${path}.lock`, { mode: 'wait', budgetMs: 10_000 });
  if (!lock) throw new ConfigurationError('The project consent store is busy and was not changed. Retry in a moment.');
  try {
    const answers = await load();
    if (answers === 'unreadable') {
      throw new ConfigurationError(`The project consent record is unreadable and was not changed: ${path}. Fix or delete it, then retry.`);
    }
    const current = answers.find((a) => sameKey(a, key));
    if (answer === 'yes' && current?.answer === 'yes') return current;
    const written: ConsentAnswer = {
      owner_hash: key.owner_hash,
      api_identity: key.api_identity,
      project: key.project.trim(),
      answer,
      id: randomBytes(8).toString('hex'),
      answered_at: Date.now(),
    };
    await atomicReplace(path, JSON.stringify({ version: STORE_VERSION, answers: [...answers.filter((a) => !sameKey(a, key)), written] }, null, 2));
    return written;
  } finally {
    await lock.release();
  }
}

/** Stable, path-free reference of a yes, frozen into the evidence record; a domain apart from `consentRef`. */
export function answerRef(a: ConsentAnswer): string {
  const h = createHash('sha256');
  h.update('project-consent-answer|');
  for (const p of [a.api_identity, a.owner_hash, projectKey(a.project), a.id]) h.update(`${p.length}:${p}|`);
  return h.digest('hex').slice(0, 16);
}

/** The canonical key of a destination (project, environment address, signed-in owner email). */
export function answerKeyOf(destination: { project: string; environmentUrl: string; owner: string }): AnswerKey {
  let api: string;
  try {
    api = apiIdentity(destination.environmentUrl);
  } catch {
    throw new ConfigurationError('The background destination has an invalid environment address.');
  }
  return { owner_hash: ownerHash(destination.owner), api_identity: api, project: destination.project.trim() };
}
