/**
 * SSO credential boundary: only the SSO auth module (and the credential store itself) reads or
 * writes stored SSO credentials. Everything else resolves them through `resolveSSOAuth` & co.
 *
 * Two guards keep that true: the ESLint `no-restricted-syntax` rule in eslint.config.mjs, and the
 * absence of any other code that builds paths to the encrypted credential files directly. The
 * Claude statusline is the one accepted exception: it runs as a standalone script outside the CLI
 * process and applies the shared `selectRecord`/`toSSOAuth` to what it reads.
 *
 * The scan covers every non-test source file under src/ (.ts, .js, .mjs, .cjs), which includes the
 * standalone scripts kept there (the statusline, the skill scripts). Comments are removed with the
 * TypeScript parser, so a path in a comment is ignored while code on any line is scanned, and each
 * file is matched as a whole, so a path built across lines is still found.
 */

import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import ts from 'typescript';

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

/** The TypeScript parser's script kind for a source file name (JavaScript for .js, .mjs and .cjs). */
function scriptKindOf(fileName: string): ts.ScriptKind {
  return fileName.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS;
}

/**
 * Every comment in `code`, found from the parsed syntax tree: the trivia in front of each token is
 * read with `getLeadingCommentRanges` (comments after a line break) and `getTrailingCommentRanges`
 * (comments before it). The parser decides what a `/` starts, so a `//` or `/*` inside a string,
 * template literal or regular expression literal is never taken for a comment.
 */
function commentRanges(code: string, fileName: string): ts.CommentRange[] {
  const sourceFile = ts.createSourceFile(fileName, code, ts.ScriptTarget.Latest, true, scriptKindOf(fileName));
  const ranges = new Map<number, ts.CommentRange>();
  const collect = (pos: number): void => {
    for (const range of [
      ...(ts.getLeadingCommentRanges(code, pos) ?? []),
      ...(ts.getTrailingCommentRanges(code, pos) ?? []),
    ]) {
      ranges.set(range.pos, range);
    }
  };
  const visit = (node: ts.Node): void => {
    // JSDoc nodes describe a comment's inside; the comment itself is the trivia of the next token.
    if (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode) return;
    const children = node.getChildren(sourceFile);
    if (children.length === 0) collect(node.pos);
    else children.forEach(visit);
  };
  visit(sourceFile);
  return [...ranges.values()];
}

/**
 * `code` with every comment removed. Each comment is replaced by its own line breaks (the rest
 * blanked to spaces), so a match offset in the result maps to the same line and column as before.
 */
function stripComments(code: string, fileName: string): string {
  let result = code;
  for (const { pos, end } of commentRanges(code, fileName)) {
    result = result.slice(0, pos) + code.slice(pos, end).replace(/[^\r\n]/g, ' ') + result.slice(end);
  }
  return result;
}

/**
 * Code that names the credential store's files:
 * - a string or template literal with `credentials` as a whole path segment, between a quote, `/`
 *   or `\` on both sides: `'credentials'`, `"/credentials/"`, `` `${home}/credentials/${key}.enc` ``,
 *   however the surrounding call or concatenation is nested or split across lines; or
 * - an `.enc` file name built from the URL storage key or the `jwt-` / `sso-credentials` /
 *   `jwt-credentials` names the store uses.
 * Other files that live in that directory under their own names (the owner records
 * `owner-<hash>.enc` in src/providers/core/credential-owner.ts) are not credential-store files: a
 * `credentials` segment directly followed by an `owner-` segment (the next path argument, or the
 * next segment in the same literal) is skipped.
 */
const CREDENTIAL_FILE_REFERENCE =
  /(?<=['"`/\\])credentials(?=['"`/\\])(?![/\\]owner-|['"`]\s*,\s*['"`]owner-)|(?:jwt-|sso-credentials|jwt-credentials)[^'"`\n]*\.enc|\$\{(?:jwtPrefix|derive(?:Legacy)?UrlStorageKey\([^)]*\)|storageKey)\}\.enc/g;

/** 1-based line number of every credential-file reference in `code`, outside comments. */
function referenceLines(code: string, fileName: string): number[] {
  const text = stripComments(code, fileName);
  return [...text.matchAll(CREDENTIAL_FILE_REFERENCE)].map((match) => text.slice(0, match.index).split('\n').length);
}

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

/**
 * Matches that are not paths at all, each pinned to its file and line text so nothing else in the
 * file is exempt. The test fails when one stops matching, so a stale entry is removed.
 */
const NOT_A_PATH = [
  {
    file: 'src/agents/plugins/claude-code-otlp/event-fields/tool-fields.ts',
    line: "'id_dsa', 'credentials', 'secrets.'",
    // A file-name prefix in the sensitive-file list (`credentials.json`), compared to names of
    // files the user reads; it builds no path into the credential store.
    reason: 'sensitive file-name prefix, not a credential-store path',
  },
];

interface Reference {
  file: string;
  line: number;
  text: string;
}

function isAllowed(file: string): boolean {
  return ALLOWED.some((allowed) => (allowed.endsWith('/') ? file.startsWith(allowed) : file === allowed));
}

function isNotAPath(ref: Reference): boolean {
  return NOT_A_PATH.some((entry) => entry.file === ref.file && ref.text.includes(entry.line));
}

/** Every credential-file reference in a source file outside its comments. */
function credentialReferences(file: string): Reference[] {
  const rel = relative(REPO_ROOT, file).split(sep).join('/');
  const code = readFileSync(file, 'utf-8');
  const lines = code.split('\n');
  return referenceLines(code, file).map((line) => ({ file: rel, line, text: lines[line - 1] }));
}

const location = (ref: Reference): string => `${ref.file}:${ref.line}`;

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
    // Each sample is scanned as every source kind the scan reads; the value is the matched lines.
    const samples: Array<[string, number[]]> = [
      // Found: a path segment in a literal, however it is built.
      ['const dir = home + "/credentials/" + key;', [1]],
      ['const file = `${home}/credentials/${key}.enc`;', [1]],
      ["const dir = join(getCodemieHome(), 'credentials');", [1]],
      ['const dir = join(dirname(getCodemieHome(resolveHome(x))), "credentials");', [1]],
      ["const dir = path.resolve(\n  getCodemieHome(),\n  'credentials',\n  name,\n);", [3]],
      ["const file = getCodemiePath('credentials', `${key}.enc`);", [1]],
      ['const file = `jwt-${key}.enc`;', [1]],
      ['const file = `${storageKey}.enc`;', [1]],
      // Found: code on a line that starts with `*` is code, not a comment.
      ["const area = width\n  * height; const dir = join(home, 'credentials');", [2]],
      // Found: `//` and `/*` inside strings, template literals and regex literals start no comment.
      ["const url = 'https://host.example.com/x'; const dir = join(home, 'credentials');", [1]],
      ["const url = `${base}//${p}/*`; const dir = join(home, 'credentials');", [1]],
      ["const re = /[/*]/; const dir = join(home, 'credentials');", [1]],
      ["const re = /\\/\\//g; const dir = join(home, 'credentials');", [1]],
      // Not found: the owner records, which are not credential-store files.
      ["const file = getCodemiePath('credentials', `owner-${key}.enc`);", []],
      ['const file = `${home}/credentials/owner-${key}.enc`;', []],
      // Not found: a path in a line comment, also after a division a lexer could misread as a regex.
      ["const x = 1; // join(home, 'credentials')", []],
      ["const r = a / b; // join(home, 'credentials')", []],
      // Not found: a path in a block comment whose lines do not start with `*`.
      ["/*\n  const dir = join(home, 'credentials');\n  old code\n*/\nconst x = 1;", []],
      ["/** Reads `credentials` from join(home, 'credentials'). */\nconst x = 1;", []],
      // Not found: the word outside a literal.
      ["const opts = { credentials: 'include' }; const c = user.credentials;", []],
    ];
    for (const [code, lines] of samples) {
      for (const fileName of ['sample.ts', 'sample.js', 'sample.mjs', 'sample.cjs']) {
        expect(referenceLines(code, fileName), `${fileName}: ${code}`).toEqual(lines);
      }
    }

    const references = listSourceFiles(SRC_DIR).flatMap(credentialReferences);

    // The scan must see the store itself, or it proves nothing.
    expect(references.map((ref) => ref.file)).toContain('src/utils/security.ts');
    // Every NOT_A_PATH entry still matches: a stale entry must be removed.
    for (const entry of NOT_A_PATH) {
      expect(references.some((ref) => isNotAPath(ref) && ref.file === entry.file), entry.file).toBe(true);
    }

    const violations = references.filter((ref) => !isAllowed(ref.file) && !isNotAPath(ref));
    // No file outside the boundary other than a known defect.
    expect(violations.filter((ref) => !KNOWN_DEFECT.includes(ref.file)).map(location)).toEqual([]);
    // Every known defect is still violating: a fix must remove its entry above.
    expect([...new Set(violations.map((ref) => ref.file))].sort()).toEqual([...KNOWN_DEFECT].sort());
  });
});
