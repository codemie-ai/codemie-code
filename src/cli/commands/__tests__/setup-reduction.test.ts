import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'path';

const prompt = vi.fn();
vi.mock('inquirer', () => ({ default: { prompt } }));
const readReductionFlag = vi.fn();
const writeProjectReductionFlag = vi.fn();
const writeGlobalReductionFlag = vi.fn();
const addOptedInProject = vi.fn();
const readOptedInProjects = vi.fn();
const removeOptedInProject = vi.fn();
const removeProjectReductionFlag = vi.fn();
const addProjectConfigVersion = vi.fn();
vi.mock('../../../utils/analytics-reduction-setting.js', () => ({
  readReductionFlag, writeProjectReductionFlag, writeGlobalReductionFlag, addOptedInProject, readOptedInProjects, removeOptedInProject,
  removeProjectReductionFlag, addProjectConfigVersion,
}));
const isProtobuf = vi.fn();
vi.mock('../proxy/connectors/claude-code-otlp.js', () => ({ isClaudeCodeOtlpOnProtobuf: isProtobuf }));
const connectTargets = vi.fn();
vi.mock('../proxy/connect-orchestrator.js', () => ({ connectTargets }));
const resolveMainCheckout = vi.fn();
vi.mock('../../../utils/git-main-checkout.js', () => ({ resolveMainCheckout }));

const { runAnalyticsReductionStep } = await import('../setup.js');

let out: string;
beforeEach(() => {
  vi.clearAllMocks();
  out = '';
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { out += a.join(' ') + '\n'; });
  readReductionFlag.mockResolvedValue('off');
  readOptedInProjects.mockResolvedValue([]);
  isProtobuf.mockResolvedValue(false);
  addProjectConfigVersion.mockResolvedValue(false);
  removeProjectReductionFlag.mockResolvedValue(false);
  resolveMainCheckout.mockResolvedValue({ kind: 'none' });
});

describe('runAnalyticsReductionStep', () => {
  it('discloses that conversation sync is not reduced and offers three choices, default off', async () => {
    prompt.mockResolvedValueOnce({ reduction: 'off' });
    await runAnalyticsReductionStep();
    expect(out).toContain('conversation history in CodeMie chat is not affected');
    const q = prompt.mock.calls[0][0][0];
    expect(q.choices.map((c: { value: string }) => c.value)).toEqual(['off', 'global', 'project']);
    expect(q.default).toBe('off');
    expect(writeGlobalReductionFlag).not.toHaveBeenCalled();
    expect(writeProjectReductionFlag).not.toHaveBeenCalled();
  });

  it('project choice writes only the project flag and the home list entry (absolute path)', async () => {
    prompt.mockResolvedValueOnce({ reduction: 'project' });
    await runAnalyticsReductionStep();
    expect(writeProjectReductionFlag).toHaveBeenCalledTimes(1);
    const dir = writeProjectReductionFlag.mock.calls[0][0] as string;
    expect(path.isAbsolute(dir)).toBe(true);
    expect(addOptedInProject).toHaveBeenCalledWith(dir);
    expect(writeGlobalReductionFlag).not.toHaveBeenCalled();
    expect(out).toContain('teammates need CodeMie CLI 0.17.6 or later');
  });

  it('with global on, offers no project choice and says the global setting applies', async () => {
    readReductionFlag.mockResolvedValue('on');
    prompt.mockResolvedValueOnce({ reduction: 'keep' });
    await runAnalyticsReductionStep();
    const q = prompt.mock.calls[0][0][0];
    expect(q.choices.map((c: { value: string }) => c.value)).toEqual(['keep', 'off', 'projectOnly']);
    expect(out).toContain('Current: on for all projects');
    expect(writeGlobalReductionFlag).not.toHaveBeenCalled();
  });

  it('Keep with this project on adds version 2 to an unversioned project file and says to commit it', async () => {
    readReductionFlag.mockResolvedValue('on');
    addProjectConfigVersion.mockResolvedValueOnce(true);
    prompt.mockResolvedValueOnce({ reduction: 'keep' });
    await runAnalyticsReductionStep();
    expect(addProjectConfigVersion).toHaveBeenCalledTimes(1);
    expect(path.isAbsolute(addProjectConfigVersion.mock.calls[0][0] as string)).toBe(true);
    expect(writeProjectReductionFlag).not.toHaveBeenCalled();
    expect(writeGlobalReductionFlag).not.toHaveBeenCalled();
    expect(out).toContain('Added "version": 2');
    expect(out).toContain('teammates need CodeMie CLI 0.17.6 or later');
  });

  it('Keep says nothing about the project file when it already had a version', async () => {
    readReductionFlag.mockResolvedValue('on');
    prompt.mockResolvedValueOnce({ reduction: 'keep' });
    await runAnalyticsReductionStep();
    expect(addProjectConfigVersion).toHaveBeenCalledTimes(1);
    expect(out).not.toContain('Added "version": 2');
  });

  it('On for all projects with this project on also versions its project file', async () => {
    readReductionFlag.mockResolvedValueOnce('off').mockResolvedValueOnce('on');
    addProjectConfigVersion.mockResolvedValueOnce(true);
    prompt.mockResolvedValueOnce({ reduction: 'global' });
    await runAnalyticsReductionStep();
    expect(writeGlobalReductionFlag).toHaveBeenCalledWith(true);
    expect(addProjectConfigVersion).toHaveBeenCalledTimes(1);
    expect(out).toContain('Added "version": 2');
  });

  it('Keep with this project off leaves the project file alone', async () => {
    readReductionFlag.mockResolvedValueOnce('on').mockResolvedValueOnce('off');
    prompt.mockResolvedValueOnce({ reduction: 'keep' });
    await runAnalyticsReductionStep();
    expect(addProjectConfigVersion).not.toHaveBeenCalled();
  });

  it('turning global off when it was on writes explicit false', async () => {
    readReductionFlag.mockResolvedValue('on');
    prompt.mockResolvedValueOnce({ reduction: 'off' });
    await runAnalyticsReductionStep();
    expect(writeGlobalReductionFlag).toHaveBeenCalledWith(false);
  });

  it('with global on, "off globally, on for this project" turns global off and writes the project flag and list entry', async () => {
    readReductionFlag.mockResolvedValue('on');
    prompt.mockResolvedValueOnce({ reduction: 'projectOnly' });
    await runAnalyticsReductionStep();
    expect(writeGlobalReductionFlag).toHaveBeenCalledWith(false);
    expect(writeProjectReductionFlag).toHaveBeenCalledTimes(1);
    const dir = writeProjectReductionFlag.mock.calls[0][0] as string;
    expect(addOptedInProject).toHaveBeenCalledWith(dir);
    expect(out).toContain('Turned off for all projects');
    expect(out).toContain('Prompts hidden in analytics for');
  });

  it('names the projects that stay on after turning global off, and skips ones already off', async () => {
    readReductionFlag.mockImplementation(async (file: string) => {
      if (file.includes('codemie-cli.config.json') && file.includes('billing-api')) return 'on';
      if (file.includes('old-project')) return 'off';
      return 'on';
    });
    readOptedInProjects.mockResolvedValue(['/work/billing-api', '/work/old-project']);
    prompt.mockResolvedValueOnce({ reduction: 'off' });
    await runAnalyticsReductionStep();
    expect(writeGlobalReductionFlag).toHaveBeenCalledWith(false);
    expect(out).toContain('Still on for: billing-api');
    expect(out).not.toContain('old-project');
  });

  it('Off with global off and this project on removes the project setting (never a committed false) and drops it from the opted-in list', async () => {
    readReductionFlag.mockImplementation(async (file: string) => (file.includes('.codemie') && !file.includes('/home') ? 'on' : 'off'));
    readReductionFlag.mockResolvedValueOnce('off').mockResolvedValueOnce('on');
    prompt.mockResolvedValueOnce({ reduction: 'off' });
    await runAnalyticsReductionStep();
    expect(writeGlobalReductionFlag).not.toHaveBeenCalled();
    expect(writeProjectReductionFlag).not.toHaveBeenCalled();
    expect(removeProjectReductionFlag).toHaveBeenCalledTimes(1);
    const [dir] = removeProjectReductionFlag.mock.calls[0] as [string];
    expect(removeOptedInProject).toHaveBeenCalledWith(dir);
    expect(out).toContain('Removed the setting');
    expect(out).toContain('Turned off for');
  });

  it('Off says the project file was deleted when nothing else was left in it', async () => {
    readReductionFlag.mockResolvedValueOnce('off').mockResolvedValueOnce('on');
    removeProjectReductionFlag.mockResolvedValueOnce(true);
    prompt.mockResolvedValueOnce({ reduction: 'off' });
    await runAnalyticsReductionStep();
    expect(out).toContain('Deleted .codemie/codemie-cli.config.json (commit the deletion)');
    expect(out).not.toContain('Removed the setting');
  });

  it('Off with global off and the project already off changes nothing', async () => {
    prompt.mockResolvedValueOnce({ reduction: 'off' });
    await runAnalyticsReductionStep();
    expect(writeGlobalReductionFlag).not.toHaveBeenCalled();
    expect(writeProjectReductionFlag).not.toHaveBeenCalled();
    expect(removeProjectReductionFlag).not.toHaveBeenCalled();
    expect(removeOptedInProject).not.toHaveBeenCalled();
    expect(out).toContain('Already off');
  });

  it('offers no project choice when the project config is the global config (setup run from home)', async () => {
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const home = mkdtempSync(join(tmpdir(), 'setup-home-'));
    const previous = process.env.CODEMIE_HOME;
    process.env.CODEMIE_HOME = join(home, '.codemie');
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(home);
    try {
      prompt.mockResolvedValueOnce({ reduction: 'off' });
      await runAnalyticsReductionStep();
      const q = prompt.mock.calls[0][0][0];
      expect(q.choices.map((c: { value: string }) => c.value)).toEqual(['off', 'global']);
      expect(out).toContain('no project setting of its own');
    } finally {
      cwd.mockRestore();
      if (previous === undefined) delete process.env.CODEMIE_HOME;
      else process.env.CODEMIE_HOME = previous;
    }
  });

  it('this project only writes the project before turning global off, and lists the projects that stay on', async () => {
    readReductionFlag.mockResolvedValue('on');
    readOptedInProjects.mockResolvedValue(['/work/billing-api']);
    const order: string[] = [];
    writeProjectReductionFlag.mockImplementation(async () => { order.push('project'); });
    writeGlobalReductionFlag.mockImplementation(async () => { order.push('global'); });
    prompt.mockResolvedValueOnce({ reduction: 'projectOnly' });
    await runAnalyticsReductionStep();
    expect(order).toEqual(['project', 'global']);
    expect(out).toContain('Still on for: billing-api');
  });

  it('a failed project write leaves global as it was when choosing this project only', async () => {
    readReductionFlag.mockResolvedValue('on');
    writeProjectReductionFlag.mockRejectedValueOnce(new Error('disk full'));
    prompt.mockResolvedValueOnce({ reduction: 'projectOnly' });
    await runAnalyticsReductionStep();
    expect(writeGlobalReductionFlag).not.toHaveBeenCalled();
    expect(out).toContain('disk full');
  });

  it('a cancelled reconnect prompt does not abort setup', async () => {
    isProtobuf.mockResolvedValue(true);
    prompt.mockResolvedValueOnce({ reduction: 'global' }).mockRejectedValueOnce(new Error('User force closed the prompt'));
    await expect(runAnalyticsReductionStep()).resolves.toBeUndefined();
    expect(connectTargets).not.toHaveBeenCalled();
    expect(out).toContain('Reconnect skipped');
  });

  it('shows a write failure and does not throw', async () => {
    writeProjectReductionFlag.mockRejectedValueOnce(new Error('unreadable config'));
    prompt.mockResolvedValueOnce({ reduction: 'project' });
    await expect(runAnalyticsReductionStep()).resolves.toBeUndefined();
    expect(out).toContain('unreadable config');
    expect(addOptedInProject).not.toHaveBeenCalled();
  });

  it('offers the reconnect for a protobuf connection and runs it when accepted', async () => {
    isProtobuf.mockResolvedValue(true);
    prompt.mockResolvedValueOnce({ reduction: 'global' }).mockResolvedValueOnce({ reconnect: true });
    await runAnalyticsReductionStep();
    expect(prompt).toHaveBeenCalledTimes(2);
    expect(connectTargets).toHaveBeenCalledTimes(1);
    expect(connectTargets.mock.calls[0][0].aggregates).toEqual(['claude-otlp']);
  });

  it('the reconnect keeps the recorded profile and never asks which profile to use', async () => {
    isProtobuf.mockResolvedValue(true);
    prompt.mockResolvedValueOnce({ reduction: 'global' }).mockResolvedValueOnce({ reconnect: true });
    await runAnalyticsReductionStep();
    expect(connectTargets.mock.calls[0][0].keepRecordedProfile).toBe(true);
  });

  it('does not offer the reconnect when reduction stays off', async () => {
    isProtobuf.mockResolvedValue(true);
    prompt.mockResolvedValueOnce({ reduction: 'off' });
    await runAnalyticsReductionStep();
    expect(prompt).toHaveBeenCalledTimes(1);
  });

  describe('in a linked git worktree', () => {
    let base = '';
    let mainDir = '';
    let cwdSpy: { mockRestore(): void } | undefined;
    const configOf = (dir: string): string => path.join(dir, '.codemie', 'codemie-cli.config.json');
    const addConfig = async (dir: string): Promise<void> => {
      await mkdir(path.join(dir, '.codemie'), { recursive: true });
      await writeFile(configOf(dir), '{}');
    };
    const mainState = (state: 'on' | 'off' | 'unreadable') => async (file: string): Promise<string> =>
      file === configOf(mainDir) ? state : 'off';

    beforeEach(async () => {
      base = await mkdtemp(path.join(tmpdir(), 'codemie-setup-'));
      mainDir = path.join(base, 'main');
      await addConfig(mainDir);
    });
    afterEach(async () => {
      cwdSpy?.mockRestore();
      cwdSpy = undefined;
      await rm(base, { recursive: true, force: true });
    });

    it('shows no main checkout outside a worktree', async () => {
      prompt.mockResolvedValueOnce({ reduction: 'off' });
      await runAnalyticsReductionStep();
      expect(out).not.toContain('main checkout');
    });

    it('shows that the main checkout is on, and that prompts are already hidden here', async () => {
      resolveMainCheckout.mockResolvedValue({ kind: 'checkout', dir: mainDir });
      readReductionFlag.mockImplementation(mainState('on'));
      prompt.mockResolvedValueOnce({ reduction: 'off' });
      await runAnalyticsReductionStep();
      expect(out).toMatch(/Current: global off · this project \(.+\) off · main checkout on/);
      expect(out).toContain(`Prompts are already hidden here through the main checkout (${mainDir})`);
    });

    it('says prompts stay hidden, not "Already off", when turning off here while the main checkout is on', async () => {
      resolveMainCheckout.mockResolvedValue({ kind: 'checkout', dir: mainDir });
      readReductionFlag.mockImplementation(mainState('on'));
      prompt.mockResolvedValueOnce({ reduction: 'off' });
      await runAnalyticsReductionStep();
      expect(out).toContain('Prompts stay hidden through the main checkout.');
      expect(out).not.toContain('Already off');
    });

    it('shows that the main checkout is off without a hint, and still says "Already off"', async () => {
      resolveMainCheckout.mockResolvedValue({ kind: 'checkout', dir: mainDir });
      readReductionFlag.mockImplementation(mainState('off'));
      prompt.mockResolvedValueOnce({ reduction: 'off' });
      await runAnalyticsReductionStep();
      expect(out).toMatch(/Current: global off · this project \(.+\) off · main checkout off/);
      expect(out).not.toContain('already hidden here');
      expect(out).toContain('Already off');
    });

    it('counts an unreadable main checkout config as on', async () => {
      resolveMainCheckout.mockResolvedValue({ kind: 'checkout', dir: mainDir });
      readReductionFlag.mockImplementation(mainState('unreadable'));
      prompt.mockResolvedValueOnce({ reduction: 'off' });
      await runAnalyticsReductionStep();
      expect(out).toContain('main checkout on');
    });

    it('names the folder of a bare repository, not a main checkout', async () => {
      resolveMainCheckout.mockResolvedValue({ kind: 'bare', dir: mainDir });
      readReductionFlag.mockImplementation(mainState('on'));
      prompt.mockResolvedValueOnce({ reduction: 'off' });
      await runAnalyticsReductionStep();
      expect(out).toMatch(/Current: global off · this project \(.+\) off · repository folder on/);
      expect(out).toContain(`Prompts are already hidden here through the repository folder (${mainDir})`);
      expect(out).toContain('Prompts stay hidden through the repository folder.');
    });

    it('warns when the main checkout cannot be found', async () => {
      resolveMainCheckout.mockResolvedValue({ kind: 'unknown' });
      prompt.mockResolvedValueOnce({ reduction: 'off' });
      await runAnalyticsReductionStep();
      expect(out).toContain('· main checkout not found');
      expect(out).toContain('its setting may not apply here');
      expect(out).toContain('Already off');
    });

    it('says prompts stay hidden when the main checkout cannot be found and a project opted in', async () => {
      resolveMainCheckout.mockResolvedValue({ kind: 'unknown' });
      readOptedInProjects.mockResolvedValue(['/other']);
      prompt.mockResolvedValueOnce({ reduction: 'off' });
      await runAnalyticsReductionStep();
      expect(out).toContain('Prompts are hidden here for now');
      expect(out).not.toContain('Already off');
    });

    it('does not warn about the main checkout when reduction is on for all projects', async () => {
      resolveMainCheckout.mockResolvedValue({ kind: 'unknown' });
      readReductionFlag.mockResolvedValueOnce('on');
      prompt.mockResolvedValueOnce({ reduction: 'keep' });
      await runAnalyticsReductionStep();
      expect(out).not.toContain('may not apply here');
    });

    it('says prompts stay hidden after turning the worktree\'s own setting off while the main checkout is on', async () => {
      resolveMainCheckout.mockResolvedValue({ kind: 'checkout', dir: mainDir });
      readReductionFlag.mockResolvedValueOnce('off').mockResolvedValue('on');
      prompt.mockResolvedValueOnce({ reduction: 'off' });
      await runAnalyticsReductionStep();
      expect(removeProjectReductionFlag).toHaveBeenCalled();
      expect(out).toContain('Turned off for');
      expect(out).toContain('Prompts stay hidden through the main checkout.');
    });

    it('says prompts stay hidden after turning global off while the main checkout is on', async () => {
      resolveMainCheckout.mockResolvedValue({ kind: 'checkout', dir: mainDir });
      readReductionFlag.mockResolvedValueOnce('on').mockImplementation(mainState('on'));
      prompt.mockResolvedValueOnce({ reduction: 'off' });
      await runAnalyticsReductionStep();
      expect(out).toContain('Turned off for all projects');
      expect(out).toContain('Prompts stay hidden through the main checkout.');
    });

    it('does not count this project once it is turned off and the main checkout cannot be found', async () => {
      resolveMainCheckout.mockResolvedValue({ kind: 'unknown' });
      readReductionFlag.mockResolvedValueOnce('off').mockResolvedValue('on');
      readOptedInProjects.mockResolvedValueOnce(['/this']).mockResolvedValue([]);
      prompt.mockResolvedValueOnce({ reduction: 'off' });
      await runAnalyticsReductionStep();
      expect(out).toContain('Turned off for');
      expect(out).not.toContain('Prompts stay hidden');
    });

    it('sees a nested main-checkout setting from the same folder of the worktree', async () => {
      const worktree = path.join(base, 'wt');
      await mkdir(path.join(worktree, 'pkg'), { recursive: true });
      await writeFile(path.join(worktree, '.git'), 'gitdir: x\n');
      const mainPkg = path.join(mainDir, 'pkg');
      await addConfig(mainPkg);
      cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(path.join(worktree, 'pkg'));
      resolveMainCheckout.mockResolvedValue({ kind: 'checkout', dir: mainDir });
      readReductionFlag.mockImplementation(async (file: string) => (file === configOf(mainPkg) ? 'on' : 'off'));
      prompt.mockResolvedValueOnce({ reduction: 'off' });
      await runAnalyticsReductionStep();
      expect(out).toMatch(/this project \(wt\) off · main checkout on/);
      expect(out).toContain(`through the main checkout (${mainPkg})`);
      expect(out).toContain(`remove "promptReduction" from ${configOf(mainPkg)}`);
      expect(out).not.toContain('Run setup there');
    });
  });
});
