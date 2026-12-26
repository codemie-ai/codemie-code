/**
 * Unit tests for the Codex assistant skill generator
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Assistant } from 'codemie-sdk';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { registerCodexAssistantSkill } from '../codex-skill-generator.js';

vi.mock('fs/promises');
vi.mock('os');
vi.mock('@/utils/logger.js', () => ({
	logger: {
		debug: vi.fn(),
		error: vi.fn(),
		info: vi.fn(),
		warn: vi.fn(),
	}
}));

describe('Codex Skill Generator', () => {
	const mockHomeDir = '/home/testuser';
	let mockAssistant: Assistant;

	beforeEach(() => {
		vi.mocked(os.homedir).mockReturnValue(mockHomeDir);

		mockAssistant = {
			id: 'asst-123',
			name: 'Test Assistant',
			description: 'A test assistant for unit testing',
			slug: 'test-assistant',
			project: 'test-project'
		} as Assistant;

		vi.mocked(fs.mkdir).mockResolvedValue(undefined);
		vi.mocked(fs.writeFile).mockResolvedValue(undefined);
	});

	afterEach(() => {
		vi.clearAllMocks();
	});

	it('writes the skill under the global Codex skills directory', async () => {
		await registerCodexAssistantSkill(mockAssistant);

		const expectedPath = path.join(mockHomeDir, '.codex', 'skills', 'test-assistant', 'SKILL.md');
		expect(fs.writeFile).toHaveBeenCalledWith(expectedPath, expect.any(String), 'utf-8');
	});

	it('includes the --message-file guidance and the long-message rule', async () => {
		await registerCodexAssistantSkill(mockAssistant);

		const content = String(vi.mocked(fs.writeFile).mock.calls[0][1]);
		expect(content).toContain('--message-file');
		expect(content).toContain('**Long messages:**');
		expect(content).toContain('over about 800 characters');
	});
});
