/**
 * SSO credential boundary: only the SSO auth module (and the credential store itself) reads or
 * writes stored SSO credentials. Everything else resolves them through `resolveSSOAuth` & co.
 *
 * Two guards keep that true: the ESLint `no-restricted-syntax` rule in eslint.config.mjs, and the
 * absence of any other code that builds paths to the encrypted credential files directly. The
 * Claude statusline is the one accepted exception: it runs as a standalone script outside the CLI
 * process and applies the shared `selectRecord`/`toSSOAuth` to what it reads.
 *
 * The scan covers TypeScript and the standalone JavaScript scripts (.ts, .js, .mjs, .cjs) and reads
 * each file as a whole, so a path call split across lines is still found.
 */

import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';

const REPO_ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../../../../..');
const SRC_DIR = join(REPO_ROOT, 'src');

/** Lint a snippet as if it were the given existing source file (the config is type-aware, so the path must be in tsconfig). */
async function lintAs(code: string, filePath: string): Promise<ESLint.LintResult> {
  // With CI=true, typescript-estree's single-run inference lints the on-disk file instead of the snippet.
  const eslint = new ESLint({
    cwd: REPO_ROOT,
    overrideConfig: { languageOptions: { parserOptions: { disallowAutomaticSingleRunInference: true } } },
  });
  const [result] = await eslint.lintText(code, { filePath: join(REPO_ROOT, filePath) });
  return result;
}

const STORE_READ_SNIPPET = [
  "import { CredentialStore } from '../utils/security.js';",
  '',
  'export async function readStoredJwt(): Promise<unknown> {',
  "  return CredentialStore.getInstance().retrieveJWTCredentials('https://example.com');",
  '}',
  '',
].join('\n');

const SSO_AUTH_MESSAGE =
  'Resolve SSO credentials via @/providers/plugins/sso/auth (resolveSSOAuth & co); do not inspect credential shape outside the SSO auth module.';

const SOURCE_EXTENSION = /\.(?:ts|js|mjs|cjs)$/;
const TEST_FILE = /\.(?:test|spec)\.(?:ts|js|mjs|cjs)$/;
const EXCLUDED_DIRS = new Set(['__tests__', 'tests', 'node_modules']);

function listSourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      return EXCLUDED_DIRS.has(entry.name) ? [] : listSourceFiles(full);
    }
    const name = entry.name;
    return SOURCE_EXTENSION.test(name) && !TEST_FILE.test(name) && !name.endsWith('.d.ts') ? [full] : [];
  });
}

function isCommentLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*');
}

/**
 * Code that names the credential store's files: the `credentials` directory itself (a `join`,
 * `resolve` or `getCodemiePath` call with a `'credentials'` segment, whose other arguments may be
 * calls such as `getCodemieHome()` and may span lines), or an `.enc` file name built from the URL
 * storage key or the `jwt-` / `sso-credentials` / `jwt-credentials` names the store uses. Other files
 * that merely live in that directory under their own names (the owner records `owner-<hash>.enc`,
 * named by a literal `owner-` segment right after `'credentials'`) are not credential-store files.
 */
const CREDENTIAL_FILE_REFERENCE =
  /\b(?:getCodemiePath|join|resolve)\((?:[^()]|\([^()]*\))*?['"`]credentials['"`]\s*(?:\)|,(?!\s*['"`]owner-))|(?:jwt-|sso-credentials|jwt-credentials)[^'"`\n]*\.enc|\$\{(?:jwtPrefix|derive(?:Legacy)?UrlStorageKey\([^)]*\)|storageKey)\}\.enc/g;

const ALLOWED = [
  'src/utils/security.ts',
  'src/providers/plugins/sso/auth/',
  'src/providers/plugins/jwt/',
  'src/agents/plugins/claude/plugin/statusline.ts',
];

/**
 * Files that read the credential store directly and are NOT accepted: each is a known defect, kept
 * here so the scan stays green for everything else. The test fails when one stops reading the files,
 * so the entry is removed (or moved to ALLOWED by decision) together with the fix.
 */
const KNOWN_DEFECT = [
  // The JWT-only analytics-skill defect: reads only the cookie record, never the JWT record.
  'src/agents/plugins/claude/plugin/skills/codemie-analytics/scripts/analytics-cli.js',
];

function isAllowed(file: string): boolean {
  return ALLOWED.some((allowed) => (allowed.endsWith('/') ? file.startsWith(allowed) : file === allowed));
}

/** File text with comment lines blanked; line breaks are kept so match offsets map to line numbers. */
function codeText(file: string): string {
  return readFileSync(file, 'utf-8')
    .split('\n')
    .map((line) => (isCommentLine(line) ? '' : line))
    .join('\n');
}

/** `<repo-relative path>:<line>` of every credential-file reference outside comment lines. */
function credentialReferences(file: string): string[] {
  const rel = relative(REPO_ROOT, file).split(sep).join('/');
  const text = codeText(file);
  return [...text.matchAll(CREDENTIAL_FILE_REFERENCE)].map(
    (match) => `${rel}:${text.slice(0, match.index).split('\n').length}`
  );
}

function fileOf(match: string): string {
  return match.slice(0, match.lastIndexOf(':'));
}

describe('SSO credential boundary', () => {
  // @case sso-plugin-authenticate-requests-with_TC_004
  it('the lint rule rejects a credential-store read outside the SSO auth module and allows it inside', async () => {
    const outside = await lintAs(STORE_READ_SNIPPET, 'src/utils/sdk-client.ts');
    const inside = await lintAs(STORE_READ_SNIPPET, 'src/providers/plugins/sso/auth/resolver.ts');

    const outsideRestricted = outside.messages.filter((m) => m.ruleId === 'no-restricted-syntax');
    expect(outsideRestricted).toHaveLength(1);
    expect(outsideRestricted[0].severity).toBe(2);
    expect(outsideRestricted[0].message).toBe(SSO_AUTH_MESSAGE);
    expect(outside.messages.filter((m) => m.fatal)).toEqual([]);

    expect(inside.messages.filter((m) => m.ruleId === 'no-restricted-syntax')).toEqual([]);
    expect(inside.messages.filter((m) => m.fatal)).toEqual([]);
  }, 60_000);

  // @case sso-plugin-authenticate-requests-with_TC_004
  it('only the credential store, the SSO auth module, the JWT provider and the statusline name the credential files', () => {
    const matches = listSourceFiles(SRC_DIR).flatMap(credentialReferences);
    const files = [...new Set(matches.map(fileOf))];

    // The scan must see the store itself, or it proves nothing.
    expect(files).toContain('src/utils/security.ts');
    // Nested calls and calls split across lines must be found, or those forms escape the scan.
    for (const sample of [
      "join(getCodemieHome(), 'credentials')",
      "path.resolve(\n  getCodemieHome(),\n  'credentials',\n  name,\n)",
      "getCodemiePath('credentials', `${key}.enc`)",
    ]) {
      expect([...sample.matchAll(CREDENTIAL_FILE_REFERENCE)], sample).toHaveLength(1);
    }
    expect([..."getCodemiePath('credentials', `owner-${key}.enc`)".matchAll(CREDENTIAL_FILE_REFERENCE)]).toHaveLength(0);

    const violations = matches.filter((m) => !isAllowed(fileOf(m)));
    // No file outside the boundary other than a known defect.
    expect(violations.filter((m) => !KNOWN_DEFECT.includes(fileOf(m)))).toEqual([]);
    // Every known defect is still violating: a fix must remove its entry above.
    expect([...new Set(violations.map(fileOf))].sort()).toEqual([...KNOWN_DEFECT].sort());
  });
});
