import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';

vi.mock('@/utils/logger.js', () => ({
  logger: { warn: vi.fn(), debug: vi.fn(), info: vi.fn(), error: vi.fn(), success: vi.fn() }
}));

const CONFIG = path.join('.codemie', 'codemie-cli.config.json');

// @case project_reduction_file_released_cli_compat_TC_001
describe('project file written for prompt reduction stays readable by released CLIs', () => {
  let root: string;
  let project: string;
  let savedHome: string | undefined;

  beforeEach(async () => {
    vi.resetModules();
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'reduction-compat-'));
    project = path.join(root, 'project');
    await fs.mkdir(project, { recursive: true });
    savedHome = process.env.CODEMIE_HOME;
    process.env.CODEMIE_HOME = path.join(root, 'home');
  });

  afterEach(async () => {
    if (savedHome === undefined) delete process.env.CODEMIE_HOME;
    else process.env.CODEMIE_HOME = savedHome;
    await fs.rm(root, { recursive: true, force: true });
  });

  it('writes version 2 into a new analytics-only project file', async () => {
    const { writeProjectReductionFlag } = await import('../analytics-reduction-setting.js');

    await writeProjectReductionFlag(project);

    const written = JSON.parse(await fs.readFile(path.join(project, CONFIG), 'utf-8')) as Record<string, unknown>;
    expect(written['analytics']).toEqual({ promptReduction: true }); // repro:precondition
    expect(Object.keys(written).filter((key) => key !== 'analytics' && key !== 'version')).toEqual([]);
    // CLI 0.17.6-0.17.8 accept a project file without profiles only when it carries "version": 2
    expect(written['version']).toBe(2); // repro:symptom
  });
});
