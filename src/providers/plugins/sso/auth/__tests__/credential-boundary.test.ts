/**
 * SSO credential boundary: only the SSO auth module (and the credential store itself) reads or
 * writes stored SSO credentials. Everything else resolves them through `resolveSSOAuth` & co.
 *
 * Two guards keep that true: the ESLint `no-restricted-syntax` rule in eslint.config.mjs, and the
 * absence of any other code that builds paths to the encrypted credential files directly. The
 * Claude statusline is the one accepted exception: it runs as a standalone script outside the CLI
 * process and applies the shared `selectRecord`/`toSSOAuth` to what it reads.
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

function listSourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      return entry.name === '__tests__' ? [] : listSourceFiles(full);
    }
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') && !entry.name.endsWith('.d.ts') ? [full] : [];
  });
}

function isCommentLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*');
}

/**
 * Code that names the credential store's files: the `credentials` directory itself (a path that ends
 * there), or an `.enc` file name built from the URL storage key or the `jwt-` / `sso-credentials` /
 * `jwt-credentials` names the store uses. Other files that merely live in that directory under their
 * own names (the owner records `owner-<hash>.enc`) are not credential-store files.
 */
const CREDENTIAL_FILE_REFERENCE =
  /(?:getCodemiePath|join)\([^)]*['"`]credentials['"`]\s*\)|(?:jwt-|sso-credentials|jwt-credentials)[^'"`\n]*\.enc|\$\{(?:jwtPrefix|derive(?:Legacy)?UrlStorageKey\([^)]*\)|storageKey)\}\.enc/;

const ALLOWED = [
  'src/utils/security.ts',
  'src/providers/plugins/sso/auth/',
  'src/providers/plugins/jwt/',
  'src/agents/plugins/claude/plugin/statusline.ts',
];

function isAllowed(file: string): boolean {
  return ALLOWED.some((allowed) => (allowed.endsWith('/') ? file.startsWith(allowed) : file === allowed));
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
    const matches = listSourceFiles(SRC_DIR).flatMap((file) => {
      const rel = relative(REPO_ROOT, file).split(sep).join('/');
      return readFileSync(file, 'utf-8')
        .split('\n')
        .map((line, index) => ({ rel, line, index }))
        .filter(({ line }) => !isCommentLine(line) && CREDENTIAL_FILE_REFERENCE.test(line))
        .map(({ rel: r, index }) => `${r}:${index + 1}`);
    });
    const files = [...new Set(matches.map((m) => m.slice(0, m.lastIndexOf(':'))))];

    // The scan must see the store itself, or it proves nothing.
    expect(files).toContain('src/utils/security.ts');
    expect(matches.filter((m) => !isAllowed(m.slice(0, m.lastIndexOf(':'))))).toEqual([]);
  });
});
