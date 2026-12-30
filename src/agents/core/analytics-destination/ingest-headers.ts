/**
 * The static request headers of a credential-less ingest destination (`--ingest-header "<Name>: <value>"`): parsing,
 * validation and the merge into the sender's client headers. The header names may be shown; a value never is, so no
 * reason below carries one. The CLI assigns no meaning to any header: what the receiver's gateway does with it is the
 * deployment's business.
 */

/** Header name to value, as stored in the ingest record. */
export type IngestHeaders = Record<string, string>;

export type ParsedIngestHeaders = { ok: true; headers: IngestHeaders } | { ok: false; reason: string };

/** RFC 9110 token characters. */
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
/** Control characters other than tab, and DEL: a value with one could split the request. */
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000a-\u001f\u007f]/;
/** Headers the daemon's request must not take from the command line (lower case). */
const FORBIDDEN: ReadonlySet<string> = new Set(['cookie', 'set-cookie', 'host', 'content-length', 'transfer-encoding', 'content-type']);

/** Reserved protocol/attribution header prefix that `--ingest-header` must not override. */
const RESERVED_PREFIX = 'x-codemie-';

/** Why `name: value` cannot be a header, naming the name only; `null` when it can. */
function problemWith(name: string, value: string): string | null {
  if (!TOKEN.test(name)) return 'the header name must be made of letters, digits and !#$%&\'*+-.^_`|~ only';
  const lower = name.toLowerCase();
  if (FORBIDDEN.has(lower) || lower.startsWith(RESERVED_PREFIX)) return `${name} cannot be set`;
  if (value.trim() === '') return `${name} has an empty value`;
  if (CONTROL.test(value)) return `${name} has a value with a control character`;
  return null;
}

/** The `--ingest-header` values as typed; a reason names the header (or the argument's position), never a value. */
export function parseIngestHeaders(raw: readonly string[]): ParsedIngestHeaders {
  const headers: IngestHeaders = {};
  const seen = new Set<string>();
  for (const [index, entry] of raw.entries()) {
    const at = entry.indexOf(':');
    const where = `--ingest-header #${index + 1}`;
    if (at < 0) return { ok: false, reason: `${where} must be "<Name>: <value>"` };
    const name = entry.slice(0, at).trim();
    const value = entry.slice(at + 1).trim();
    const problem = name === '' ? 'the header name is empty' : problemWith(name, value);
    if (problem) return { ok: false, reason: `${where}: ${problem}` };
    if (seen.has(name.toLowerCase())) return { ok: false, reason: `--ingest-header ${name} is given twice` };
    seen.add(name.toLowerCase());
    headers[name] = value;
  }
  return { ok: true, headers };
}

/** Whether `v` is a stored header object: every name and value valid, no name twice in another case. */
export function validIngestHeaders(v: unknown): v is IngestHeaders {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const seen = new Set<string>();
  for (const [name, value] of Object.entries(v)) {
    if (typeof value !== 'string' || problemWith(name, value) !== null) return false;
    if (seen.has(name.toLowerCase())) return false;
    seen.add(name.toLowerCase());
  }
  return true;
}

/** `base` with `extra` added; a base header of the same name (any case) is replaced. Always a new object. */
export function mergeIngestHeaders(base: Record<string, string>, extra: IngestHeaders | undefined): Record<string, string> {
  if (!extra) return { ...base };
  const replaced = new Set(Object.keys(extra).map((n) => n.toLowerCase()));
  const kept = Object.entries(base).filter(([name]) => !replaced.has(name.toLowerCase()));
  return { ...Object.fromEntries(kept), ...extra };
}

/** The header names, for status and doctor; never a value. */
export function ingestHeaderNames(headers: IngestHeaders | undefined): string[] {
  return headers ? Object.keys(headers) : [];
}
