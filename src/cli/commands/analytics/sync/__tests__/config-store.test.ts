import { mkdtemp, readdir, readFile, stat, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { SyncConfigError } from '@/utils/errors.js';
import { getCodemiePath } from '@/utils/paths.js';

import {
  deleteSyncSettings,
  getSyncSettingsPath,
  hasAnyTarget,
  hasEmbeddedCredentials,
  loadSyncSettings,
  restoreSyncSettingsRaw,
  validateGitBranch,
  validateGitPath,
  validateGitRepoUrl,
  validateGitSettings,
  validateInstallOptions,
  writeSyncSettings
} from '../config-store.js';
import { validateTriggerUrl } from '../trigger-url.js';
import { encodeWebhook } from '../webhook-encoding.js';

const FAKE_URL = 'https://example.invalid/webhook?sig=FAKE';
const FAKE_GIT_REPO = 'https://example.invalid/team/analytics.git';
const FAKE_TRIGGER_URL = 'https://example.invalid/triggers/invoke?api-version=1&sig=FAKESIG';

describe('getSyncSettingsPath', () => {
  it('points at the collector-compatible analytics-sync.json under the CodeMie home', () => {
    expect(getSyncSettingsPath()).toBe(getCodemiePath('analytics-sync.json'));
  });
});

describe('hasEmbeddedCredentials', () => {
  it('returns false for a URL without credentials', () => {
    expect(hasEmbeddedCredentials('https://github.com/org/repo.git')).toBe(false);
    expect(hasEmbeddedCredentials('git@github.com:org/repo.git')).toBe(false);
  });

  it('returns true for an https URL with embedded credentials', () => {
    expect(hasEmbeddedCredentials('https://token@github.com/org/repo.git')).toBe(true);
    expect(hasEmbeddedCredentials('https://user:pass@github.com/org/repo.git')).toBe(true);
  });

  it('returns false for an ssh:// URL with username only', () => {
    expect(hasEmbeddedCredentials('ssh://git@github.com/org/repo.git')).toBe(false);
  });

  it('returns true for an ssh:// URL with username and password', () => {
    expect(hasEmbeddedCredentials('ssh://user:pass@github.com/org/repo.git')).toBe(true);
  });

  it('returns false for scp-style SSH with username only', () => {
    expect(hasEmbeddedCredentials('git@github.com:org/repo.git')).toBe(false);
  });

  it('returns true for scp-style SSH with username and password', () => {
    expect(hasEmbeddedCredentials('user:pass@github.com:org/repo.git')).toBe(true);
  });
});

describe('validateGitRepoUrl', () => {
  it('returns undefined for undefined or blank input', () => {
    expect(validateGitRepoUrl(undefined)).toBe(undefined);
    expect(validateGitRepoUrl('')).toBe(undefined);
    expect(validateGitRepoUrl('  ')).toBe(undefined);
  });

  it('returns the valid repo URL as-is', () => {
    const url = 'https://github.com/org/repo.git';
    expect(validateGitRepoUrl(url)).toBe(url);
  });

  it('rejects a URL starting with a dash', () => {
    expect(() => validateGitRepoUrl('--option=value')).toThrow(SyncConfigError);
  });

  it('rejects a URL with embedded credentials without echoing it', () => {
    const url = 'https://token@github.com/org/repo.git';
    expect(() => validateGitRepoUrl(url)).toThrow(SyncConfigError);
    expect(() => validateGitRepoUrl(url)).not.toThrow(/token/);
  });
});

describe('validateGitBranch', () => {
  it('returns undefined for undefined input', () => {
    expect(validateGitBranch(undefined)).toBe(undefined);
  });

  it('returns a trimmed valid branch name', () => {
    expect(validateGitBranch('  main  ')).toBe('main');
  });

  it('rejects an empty string', () => {
    expect(() => validateGitBranch('')).toThrow(SyncConfigError);
  });

  it('rejects an invalid branch name', () => {
    expect(() => validateGitBranch('--option')).toThrow(SyncConfigError);
    expect(() => validateGitBranch('has space')).toThrow(SyncConfigError);
    expect(() => validateGitBranch('.git')).toThrow(SyncConfigError);
  });
});

describe('validateGitPath', () => {
  it('returns undefined for undefined, blank, or root-pointing input', () => {
    expect(validateGitPath(undefined)).toBe(undefined);
    expect(validateGitPath('')).toBe(undefined);
    expect(validateGitPath('.')).toBe(undefined);
    expect(validateGitPath('./')).toBe(undefined);
  });

  it('returns a normalized posix-relative path', () => {
    expect(validateGitPath('reports/analytics')).toBe('reports/analytics');
    expect(validateGitPath('./reports/analytics/')).toBe('reports/analytics');
  });

  it('rejects an absolute path', () => {
    expect(() => validateGitPath('/absolute')).toThrow(SyncConfigError);
  });

  it('rejects a Windows path', () => {
    expect(() => validateGitPath('C:\\Users\\path')).toThrow(SyncConfigError);
  });

  it('rejects a path escaping the repo', () => {
    expect(() => validateGitPath('../outside')).toThrow(SyncConfigError);
  });

  it('rejects a path inside .git', () => {
    expect(() => validateGitPath('.git/hooks')).toThrow(SyncConfigError);
  });
});

describe('validateGitSettings', () => {
  it('returns undefined when no git repo URL is given', () => {
    expect(validateGitSettings({})).toBe(undefined);
    expect(validateGitSettings({ gitRepo: undefined })).toBe(undefined);
  });

  it('returns GitSettings with repoUrl only', () => {
    const result = validateGitSettings({ gitRepo: FAKE_GIT_REPO });
    expect(result).toEqual({ repoUrl: FAKE_GIT_REPO });
  });

  it('returns GitSettings with repoUrl, branch, and path', () => {
    const result = validateGitSettings({
      gitRepo: FAKE_GIT_REPO,
      gitBranch: '  develop  ',
      gitPath: './src/'
    });
    expect(result).toEqual({
      repoUrl: FAKE_GIT_REPO,
      branch: 'develop',
      path: 'src'
    });
  });

  it('excludes optional branch and path when they are undefined', () => {
    const result = validateGitSettings({
      gitRepo: FAKE_GIT_REPO,
      gitBranch: undefined,
      gitPath: undefined
    });
    expect(result).toEqual({ repoUrl: FAKE_GIT_REPO });
  });
});

describe('hasAnyTarget', () => {
  it('returns true when webhookUrl is defined', () => {
    expect(hasAnyTarget(FAKE_URL, undefined)).toBe(true);
  });

  it('returns true when git is defined', () => {
    expect(hasAnyTarget(undefined, { repoUrl: FAKE_GIT_REPO })).toBe(true);
  });

  it('returns true when both webhookUrl and git are defined', () => {
    expect(hasAnyTarget(FAKE_URL, { repoUrl: FAKE_GIT_REPO })).toBe(true);
  });

  it('returns false when neither is defined', () => {
    expect(hasAnyTarget(undefined, undefined)).toBe(false);
  });
});

describe('validateInstallOptions', () => {
  it('trims --task-name and stores it', () => {
    expect(validateInstallOptions({ webhook: FAKE_URL, taskName: '  my-task  ' }).taskName).toBe('my-task');
  });

  it('omits taskName when --task-name is not given', () => {
    expect(validateInstallOptions({ webhook: FAKE_URL })).not.toHaveProperty('taskName');
  });

  it.each(['', '   ', '../evil', 'a\\b', '.hidden'])('rejects an invalid --task-name %j', (taskName) => {
    expect(() => validateInstallOptions({ webhook: FAKE_URL, taskName })).toThrow(SyncConfigError);
  });

  it('decodes --webhook-b64 into the same webhookUrl --webhook would store', () => {
    const url = 'https://prod.example.invalid/workflows/x/triggers/manual/paths/invoke?api-version=1&sp=%2Ftriggers%2Fmanual%2Frun&sig=FAKESIG';

    expect(validateInstallOptions({ webhookB64: encodeWebhook(url) }).webhookUrl).toBe(url);
  });

  it.each([
    ['characters outside base64url', 'abc+/=='],
    ['an empty value', ''],
    ['a value that does not round-trip', 'abcde']
  ])('rejects a --webhook-b64 with %s, naming the flag', (_label, webhookB64) => {
    expect(() => validateInstallOptions({ webhookB64 })).toThrow(SyncConfigError);
    expect(() => validateInstallOptions({ webhookB64 })).toThrow(/--webhook-b64/);
  });

  it('rejects a --webhook-b64 that decodes to a non-https URL, without echoing the signature', () => {
    const webhookB64 = encodeWebhook('http://h.example.invalid/p?sig=FAKESIG');

    expect(() => validateInstallOptions({ webhookB64 })).toThrow(/https/);
    expect(() => validateInstallOptions({ webhookB64 })).not.toThrow(/FAKESIG/);
  });

  it('rejects --webhook and --webhook-b64 together', () => {
    const webhook = 'https://h.example.invalid/p';

    expect(() => validateInstallOptions({ webhook, webhookB64: encodeWebhook(webhook) })).toThrow(/not both/);
  });

  it('rejects neither --webhook nor --git-repo given, naming both flags', () => {
    expect(() => validateInstallOptions({})).toThrow(SyncConfigError);
    expect(() => validateInstallOptions({})).toThrow(/--webhook/);
    expect(() => validateInstallOptions({})).toThrow(/--git-repo/);
  });

  it('rejects an http: --webhook, naming the flag', () => {
    expect(() => validateInstallOptions({ webhook: 'http://example.invalid/x?sig=FAKE' })).toThrow(/--webhook/);
  });

  it('rejects a malformed --webhook URL, naming the flag', () => {
    expect(() => validateInstallOptions({ webhook: 'not a url' })).toThrow(/--webhook/);
  });

  it.each(['24:00', '3:7'])('rejects --at "%s", naming the flag', (at) => {
    expect(() => validateInstallOptions({ webhook: FAKE_URL, at })).toThrow(/--at/);
  });

  it.each(['0', '31', '2.5'])('rejects --lookback-days "%s", naming the flag', (lookbackDays) => {
    expect(() => validateInstallOptions({ webhook: FAKE_URL, lookbackDays })).toThrow(/--lookback-days/);
  });

  it('rejects an unknown --include-external value, naming the flag', () => {
    expect(() => validateInstallOptions({ webhook: FAKE_URL, includeExternal: 'sometimes' })).toThrow(
      /--include-external/
    );
  });

  it('rejects an unknown --format value, naming the flag', () => {
    expect(() => validateInstallOptions({ webhook: FAKE_URL, format: 'otel' })).toThrow(/--format/);
  });

  it('omitting --lookback-days yields no lookbackDays key, with defaults at 03:00 / never / json', () => {
    const settings = validateInstallOptions({ webhook: FAKE_URL });
    expect(settings).toEqual({ webhookUrl: FAKE_URL, format: 'json', includeExternal: 'never', at: '03:00' });
    expect('lookbackDays' in settings).toBe(false);
  });

  it('accepts a valid --webhook, --at, --lookback-days and --include-external', () => {
    const settings = validateInstallOptions({
      webhook: FAKE_URL,
      at: '14:30',
      lookbackDays: '14',
      includeExternal: 'always'
    });
    expect(settings).toEqual({
      webhookUrl: FAKE_URL,
      format: 'json',
      includeExternal: 'always',
      at: '14:30',
      lookbackDays: 14
    });
  });

  it.each(['/abs', 'C:\\x', 'a/../..'])('rejects --git-path "%s", naming the flag', (gitPath) => {
    expect(() => validateInstallOptions({ gitRepo: FAKE_GIT_REPO, gitPath })).toThrow(/--git-path/);
  });

  it('rejects a --git-repo URL with embedded credentials, naming the flag', () => {
    expect(() => validateInstallOptions({ gitRepo: 'https://u:t@host/r.git' })).toThrow(/--git-repo/);
  });

  it('accepts a plain scp-style ssh --git-repo URL with a username but no password', () => {
    const settings = validateInstallOptions({ gitRepo: 'git@host:org/r.git' });
    expect(settings.git).toEqual({ repoUrl: 'git@host:org/r.git' });
  });

  it('accepts an ssh:// --git-repo URL with a username but no password', () => {
    const settings = validateInstallOptions({ gitRepo: 'ssh://git@host/r.git' });
    expect(settings.git).toEqual({ repoUrl: 'ssh://git@host/r.git' });
  });

  it('rejects a token-only https --git-repo URL without echoing the token (CR-001/CR-002)', () => {
    const gitRepo = 'https://ghp_TOKEN@github.com/org/r.git';
    expect(() => validateInstallOptions({ gitRepo })).toThrow(/--git-repo/);
    expect(() => validateInstallOptions({ gitRepo })).not.toThrow(/ghp_TOKEN/);
  });

  it.each(['https://u:supersecret@host/r.git', 'user:supersecret@host:org/r.git'])(
    'never echoes the password when rejecting %s (CR-002)',
    (gitRepo) => {
      expect(() => validateInstallOptions({ gitRepo })).toThrow(SyncConfigError);
      expect(() => validateInstallOptions({ gitRepo })).not.toThrow(/supersecret/);
    }
  );

  it('rejects a --git-repo value that git would parse as an option (CR-003)', () => {
    expect(() => validateInstallOptions({ gitRepo: '--upload-pack=touch /tmp/x' })).toThrow(/--git-repo/);
  });

  it.each(['--upload-pack=x', '-b', 'a..b', 'has space', 'a:b', 'x.lock', 'a/', 'a@{1}'])(
    'rejects an invalid --git-branch "%s" (CR-003)',
    (gitBranch) => {
      expect(() => validateInstallOptions({ gitRepo: FAKE_GIT_REPO, gitBranch })).toThrow(/--git-branch/);
    }
  );

  it.each(['.git', 'a/.git/hooks', 'reports/.GIT'])('rejects a --git-path "%s" inside .git (CR-004)', (gitPath) => {
    expect(() => validateInstallOptions({ gitRepo: FAKE_GIT_REPO, gitPath })).toThrow(/--git-path/);
  });

  it('git-only validates to { git: { repoUrl }, format: "json" } with no webhookUrl', () => {
    const settings = validateInstallOptions({ gitRepo: FAKE_GIT_REPO });
    expect(settings).toEqual({
      git: { repoUrl: FAKE_GIT_REPO },
      format: 'json',
      includeExternal: 'never',
      at: '03:00'
    });
    expect('webhookUrl' in settings).toBe(false);
  });

  it('normalises a --git-path and keeps a trimmed --git-branch', () => {
    const settings = validateInstallOptions({
      gitRepo: FAKE_GIT_REPO,
      gitBranch: ' main ',
      gitPath: './reports/analytics/'
    });
    expect(settings.git).toEqual({ repoUrl: FAKE_GIT_REPO, branch: 'main', path: 'reports/analytics' });
  });
});

describe('validateTriggerUrl', () => {
  it('returns the normalised href for a valid https trigger URL with a sig param', () => {
    expect(validateTriggerUrl(FAKE_TRIGGER_URL, 'option')).toBe(new URL(FAKE_TRIGGER_URL).href);
  });

  it('rejects an http: trigger URL', () => {
    const httpUrl = FAKE_TRIGGER_URL.replace('https://', 'http://');
    expect(() => validateTriggerUrl(httpUrl, 'option')).toThrow(SyncConfigError);
  });

  it('rejects a trigger URL with no sig param', () => {
    const noSig = 'https://example.invalid/triggers/invoke?api-version=1';
    expect(() => validateTriggerUrl(noSig, 'option')).toThrow(SyncConfigError);
  });

  it('rejects a trigger URL with an inner space', () => {
    const withSpace = FAKE_TRIGGER_URL.replace('invoke', 'invo ke');
    expect(() => validateTriggerUrl(withSpace, 'option')).toThrow(SyncConfigError);
  });

  it('rejects a trigger URL with an embedded line break', () => {
    const withNewline = `${FAKE_TRIGGER_URL}\n`;
    expect(() => validateTriggerUrl(withNewline, 'option')).toThrow(SyncConfigError);
  });

  it('rejects a trigger URL with a control character', () => {
    const withControl = `${FAKE_TRIGGER_URL}\x07`;
    expect(() => validateTriggerUrl(withControl, 'option')).toThrow(SyncConfigError);
  });

  it('rejects a trigger URL with a trailing non-ASCII typographic quote', () => {
    const withTypographicQuote = `${FAKE_TRIGGER_URL}”`;
    expect(() => validateTriggerUrl(withTypographicQuote, 'option')).toThrow(SyncConfigError);
  });

  it('rejects a trigger URL with a "!" in it', () => {
    const withBang = `${FAKE_TRIGGER_URL}!`;
    expect(() => validateTriggerUrl(withBang, 'option')).toThrow(SyncConfigError);
  });

  it('names --webhook in option mode for every rejection', () => {
    const cases = [
      FAKE_TRIGGER_URL.replace('https://', 'http://'),
      'https://example.invalid/triggers/invoke?api-version=1',
      FAKE_TRIGGER_URL.replace('invoke', 'invo ke'),
      `${FAKE_TRIGGER_URL}\n`,
      `${FAKE_TRIGGER_URL}\x07`,
      `${FAKE_TRIGGER_URL}”`,
      `${FAKE_TRIGGER_URL}!`
    ];

    for (const input of cases) {
      expect(() => validateTriggerUrl(input, 'option')).toThrow(/--webhook/);
    }
  });

  it('does not name --webhook in guided mode, and says what to copy instead', () => {
    const cases = [
      FAKE_TRIGGER_URL.replace('https://', 'http://'),
      'https://example.invalid/triggers/invoke?api-version=1',
      FAKE_TRIGGER_URL.replace('invoke', 'invo ke'),
      `${FAKE_TRIGGER_URL}\n`,
      `${FAKE_TRIGGER_URL}\x07`,
      `${FAKE_TRIGGER_URL}”`,
      `${FAKE_TRIGGER_URL}!`
    ];

    for (const input of cases) {
      let caught: unknown;
      try {
        validateTriggerUrl(input, 'guided');
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(SyncConfigError);
      const message = (caught as Error).message;
      expect(message).not.toMatch(/--webhook/);
      expect(message.toLowerCase()).toMatch(/copy/);
    }
  });

  it('names typographic quotes for a trailing non-ASCII char in option mode', () => {
    const withTypographicQuote = `${FAKE_TRIGGER_URL}”`;
    expect(() => validateTriggerUrl(withTypographicQuote, 'option')).toThrow(/typographic quote/i);
  });

  it('names typographic quotes for a trailing non-ASCII char in guided mode, without naming --webhook or echoing the URL', () => {
    const withTypographicQuote = `${FAKE_TRIGGER_URL}”`;
    let caught: unknown;
    try {
      validateTriggerUrl(withTypographicQuote, 'guided');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(SyncConfigError);
    const message = (caught as Error).message;
    expect(message).not.toMatch(/--webhook/);
    expect(message).not.toContain(FAKE_TRIGGER_URL);
    expect(message.toLowerCase()).toMatch(/typographic quote/);
    expect(message.toLowerCase()).toMatch(/copy/);
  });

  it('gives a distinct reason per cause in option mode: whitespace, line break, control character', () => {
    const withSpace = FAKE_TRIGGER_URL.replace('invoke', 'invo ke');
    const withNewline = `${FAKE_TRIGGER_URL}\n`;
    const withControl = `${FAKE_TRIGGER_URL}\x07`;

    expect(() => validateTriggerUrl(withSpace, 'option')).toThrow(/whitespace/i);
    expect(() => validateTriggerUrl(withNewline, 'option')).toThrow(/line break/i);
    expect(() => validateTriggerUrl(withControl, 'option')).toThrow(/control character/i);
  });

  it('gives a distinct, non-generic reason per cause in guided mode: whitespace, line break, control character', () => {
    const withSpace = FAKE_TRIGGER_URL.replace('invoke', 'invo ke');
    const withNewline = `${FAKE_TRIGGER_URL}\n`;
    const withControl = `${FAKE_TRIGGER_URL}\x07`;

    const messageFor = (input: string): string => {
      try {
        validateTriggerUrl(input, 'guided');
      } catch (err) {
        return (err as Error).message;
      }
      throw new Error('expected validateTriggerUrl to throw');
    };

    expect(messageFor(withSpace).toLowerCase()).toMatch(/whitespace/);
    expect(messageFor(withNewline).toLowerCase()).toMatch(/line break/);
    expect(messageFor(withControl).toLowerCase()).toMatch(/control character/);
  });
});

describe('sync settings file', () => {
  let dir: string;
  let settingsPath: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'codemie-sync-settings-'));
    settingsPath = join(dir, 'analytics-sync.json');
  });

  afterEach(() => {
    delete process.env.ANALYTICS_WEBHOOK_URL;
  });

  describe('loadSyncSettings', () => {
    it('returns null when the file is missing', async () => {
      await expect(loadSyncSettings(settingsPath)).resolves.toBeNull();
    });

    it('throws SyncConfigError on malformed JSON', async () => {
      await writeFile(settingsPath, '{not valid json', 'utf-8');
      await expect(loadSyncSettings(settingsPath)).rejects.toThrow(SyncConfigError);
    });

    it('never reads ANALYTICS_WEBHOOK_URL: a missing file still resolves to null', async () => {
      process.env.ANALYTICS_WEBHOOK_URL = FAKE_URL;
      await expect(loadSyncSettings(settingsPath)).resolves.toBeNull();
    });

    it('round-trips a valid stored taskName', async () => {
      const settings = validateInstallOptions({ webhook: FAKE_URL, taskName: 'my-custom-task' });
      await writeSyncSettings(settings, settingsPath);

      await expect(loadSyncSettings(settingsPath)).resolves.toEqual(expect.objectContaining({ taskName: 'my-custom-task' }));
    });

    it.each(['../evil', 'a/b', '-lead', ' padded ', '', 'a'.repeat(101)])(
      'fails closed on an invalid stored taskName %j',
      async (taskName) => {
        await writeFile(settingsPath, JSON.stringify({ webhookUrl: FAKE_URL, taskName }), 'utf-8');

        await expect(loadSyncSettings(settingsPath)).rejects.toThrow(/invalid taskName/);
      }
    );

    it('round-trips a previously written settings file', async () => {
      const settings = validateInstallOptions({ webhook: FAKE_URL, lookbackDays: '14' });
      await writeSyncSettings(settings, settingsPath);

      await expect(loadSyncSettings(settingsPath)).resolves.toEqual(settings);
    });

    it('loads a legacy webhook-only file (no format/git) with format defaulted to json', async () => {
      await writeFile(settingsPath, JSON.stringify({ webhookUrl: FAKE_URL, includeExternal: 'windows', at: '03:00' }), 'utf-8');

      await expect(loadSyncSettings(settingsPath)).resolves.toEqual({
        webhookUrl: FAKE_URL,
        format: 'json',
        includeExternal: 'windows',
        at: '03:00'
      });
    });

    it.each([
      { repoUrl: FAKE_GIT_REPO, path: '../../x' },
      { repoUrl: FAKE_GIT_REPO, path: '.git/hooks' },
      { repoUrl: FAKE_GIT_REPO, branch: '--upload-pack=x' },
      { repoUrl: '-oProxyCommand=x' },
      { repoUrl: 'https://ghp_TOKEN@github.com/org/r.git' }
    ])('re-validates a stored git target and throws SyncConfigError for %o (CR-005)', async (git) => {
      await writeFile(settingsPath, JSON.stringify({ git, includeExternal: 'windows', at: '03:00' }), 'utf-8');

      await expect(loadSyncSettings(settingsPath)).rejects.toThrow(SyncConfigError);
      await expect(loadSyncSettings(settingsPath)).rejects.not.toThrow(/ghp_TOKEN/);
    });

    it('loads a stored git target with its normalised path and branch', async () => {
      await writeFile(
        settingsPath,
        JSON.stringify({ git: { repoUrl: FAKE_GIT_REPO, branch: 'main', path: './team/' }, at: '03:00' }),
        'utf-8'
      );

      const settings = await loadSyncSettings(settingsPath);
      expect(settings?.git).toEqual({ repoUrl: FAKE_GIT_REPO, branch: 'main', path: 'team' });
    });

    it('reads back local and localJob', async () => {
      const settings = {
        ...validateInstallOptions({ webhook: FAKE_URL }),
        local: true as const,
        localJob: { node: '/usr/bin/node', entry: '/opt/codemie/bin/codemie.js' }
      };
      await writeSyncSettings(settings, settingsPath);

      const loaded = await loadSyncSettings(settingsPath);
      expect(loaded?.local).toBe(true);
      expect(loaded?.localJob).toEqual({ node: '/usr/bin/node', entry: '/opt/codemie/bin/codemie.js' });
    });

    it.each([
      { local: 'yes' },
      { local: false },
      { localJob: { node: '', entry: '/opt/codemie/bin/codemie.js' } },
      { localJob: { node: '/usr/bin/node' } },
      { localJob: 'node' }
    ])('throws SyncConfigError on an invalid local field %o', async (field) => {
      await writeFile(settingsPath, JSON.stringify({ webhookUrl: FAKE_URL, ...field }), 'utf-8');

      await expect(loadSyncSettings(settingsPath)).rejects.toThrow(SyncConfigError);
    });

    it('reads back localSwitchTried: true', async () => {
      await writeFile(settingsPath, JSON.stringify({ webhookUrl: FAKE_URL, at: '03:00', localSwitchTried: true }), 'utf-8');

      await expect(loadSyncSettings(settingsPath)).resolves.toEqual({
        webhookUrl: FAKE_URL,
        format: 'json',
        includeExternal: 'never',
        at: '03:00',
        localSwitchTried: true
      });
    });

    it.each([{ localSwitchTried: false }, { localSwitchTried: 'yes' }, {}])(
      'drops localSwitchTried with no error for %o',
      async (field) => {
        await writeFile(settingsPath, JSON.stringify({ webhookUrl: FAKE_URL, at: '03:00', ...field }), 'utf-8');

        await expect(loadSyncSettings(settingsPath)).resolves.toEqual({
          webhookUrl: FAKE_URL,
          format: 'json',
          includeExternal: 'never',
          at: '03:00'
        });
      }
    );

    it('returns null when the file has neither a usable webhookUrl nor a usable git.repoUrl', async () => {
      await writeFile(settingsPath, JSON.stringify({ includeExternal: 'windows', at: '03:00' }), 'utf-8');

      await expect(loadSyncSettings(settingsPath)).resolves.toBeNull();
    });
  });

  describe('writeSyncSettings', () => {
    it('writes the settings file with mode 0600', async () => {
      const settings = validateInstallOptions({ webhook: FAKE_URL });
      await writeSyncSettings(settings, settingsPath);

      if (process.platform !== 'win32') {
        const mode = (await stat(settingsPath)).mode & 0o777;
        expect(mode).toBe(0o600);
      }
    });

    it('replaces a pre-existing collector-shaped JSON file wholesale', async () => {
      await writeFile(
        settingsPath,
        JSON.stringify({ targets: { webhook: { url: 'https://old.invalid/webhook?sig=OLD' } } }),
        'utf-8'
      );

      const settings = validateInstallOptions({ webhook: FAKE_URL, lookbackDays: '5' });
      await writeSyncSettings(settings, settingsPath);

      await expect(loadSyncSettings(settingsPath)).resolves.toEqual(settings);
    });

    it('replaces the file by a rename, leaving no temporary file', async () => {
      await writeFile(settingsPath, '{}', 'utf-8');
      const before = (await stat(settingsPath)).ino;

      await writeSyncSettings(validateInstallOptions({ webhook: FAKE_URL }), settingsPath);

      expect((await stat(settingsPath)).ino).not.toBe(before);
      expect(await readdir(dir)).toEqual(['analytics-sync.json']);
    });

    it('restores a raw file by a rename, mode 0600 over a 0644 file', async () => {
      await writeFile(settingsPath, '{}', 'utf-8');
      const { chmod } = await import('fs/promises');
      await chmod(settingsPath, 0o644);
      const before = (await stat(settingsPath)).ino;

      await restoreSyncSettingsRaw('{"webhookUrl":"x"}', settingsPath);

      expect((await stat(settingsPath)).ino).not.toBe(before);
      await expect(readFile(settingsPath, 'utf-8')).resolves.toBe('{"webhookUrl":"x"}');
      expect(await readdir(dir)).toEqual(['analytics-sync.json']);
      if (process.platform !== 'win32') {
        expect((await stat(settingsPath)).mode & 0o777).toBe(0o600);
      }
    });

    it('fixes permissions on a pre-existing 0644 file after a write', async () => {
      await writeFile(settingsPath, JSON.stringify({ webhookUrl: FAKE_URL, includeExternal: 'windows', at: '03:00' }), 'utf-8');
      const { chmod } = await import('fs/promises');
      await chmod(settingsPath, 0o644);

      await writeSyncSettings(validateInstallOptions({ webhook: FAKE_URL }), settingsPath);

      if (process.platform !== 'win32') {
        const mode = (await stat(settingsPath)).mode & 0o777;
        expect(mode).toBe(0o600);
      }
    });
  });

  describe('deleteSyncSettings', () => {
    it('returns false when the file does not exist', async () => {
      await expect(deleteSyncSettings(settingsPath)).resolves.toBe(false);
    });

    it('deletes an existing file and returns true', async () => {
      await writeSyncSettings(validateInstallOptions({ webhook: FAKE_URL }), settingsPath);

      await expect(deleteSyncSettings(settingsPath)).resolves.toBe(true);
      await expect(readFile(settingsPath, 'utf-8')).rejects.toThrow();
    });
  });
});
