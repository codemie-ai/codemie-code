/**
 * Integration: what each agent adapter keeps of a command, a skill and an agent dispatch when prompt reduction is on.
 *
 * Real components: the Claude Code, Copilot CLI and Copilot Chat hook adapters themselves (their prompt reduction, event
 * typing, field dropping and event-id keying) on top of the shared `OtlpAgentAdapter` flow with its real reduction
 * decision, the reduced-session marker and git detection against a flagged temporary repository, and the Cowork
 * producer's event builder and stamp. Each adapter is exercised through a thin subclass that replaces only what needs a
 * login or a live agent: the allowlist gate, the transcript passes and the agent's own version and platform lookups. The
 * subclass hands the adapter the payload its own prompt and tool handlers would derive (the command name of the typed
 * prompt, the tool context fields). The spool is replaced by a recorder, as the adapters' reduction ends where they
 * hand the event over.
 */
import { BackendPolicy } from '@/agents/core/collection-policy.js';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
const backendPolicy = new BackendPolicy();
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { HookInput } from '@anthropic-ai/claude-agent-sdk';
import { setupTestIsolation } from '../helpers/test-isolation.js';
import { createTempWorkspace, type TempWorkspace } from '../helpers/temp-workspace.js';

vi.mock('../../src/agents/core/hook-credentials.js', () => ({
  resolveHookCredentials: vi.fn(async () => null),
}));

import type { OtlpAdapterDeps } from '../../src/agents/core/types.js';
import type { OtlpHookContext } from '../../src/agents/core/OtlpAgentAdapter.js';
import { extractSlashCommand, resolveCommandFields } from '../../src/agents/core/prompt-grammar.js';
import { ClaudeCodeOtlpPlugin } from '../../src/agents/plugins/claude-code-otlp/claude-code-otlp.plugin.js';
import type { ClaudeForwardDecision } from '../../src/agents/plugins/claude-code-otlp/claude-code-otlp.types.js';
import { resolveToolContextFields } from '../../src/agents/plugins/claude-code-otlp/event-fields/tool-fields.js';
import { CopilotCliOtlpPlugin } from '../../src/agents/plugins/copilot-cli-otlp/copilot-cli-otlp.plugin.js';
import type { CliForwardDecision, CopilotCliHookInput } from '../../src/agents/plugins/copilot-cli-otlp/copilot-cli-otlp.types.js';
import { CopilotChatOtlpPlugin } from '../../src/agents/plugins/copilot-chat-otlp/copilot-chat-otlp.plugin.js';
import type { ChatForwardDecision, CopilotChatHookInput } from '../../src/agents/plugins/copilot-chat-otlp/copilot-chat-otlp.types.js';
import { buildCoworkEvents, emptyCoworkEventState, stampCoworkEvent, type CoworkEnvelope } from '../../src/telemetry/runtime/cowork/cowork-events.js';

type WireEvent = Record<string, unknown>;

const COMMAND = 'sdlc-factory:sdlc-standard';
const PROMPT = `/${COMMAND} TRK-123 fix the acme payroll bug`;
const SKILL_DESCRIPTION = 'Run the acme payroll standard flow';
const AGENT_DESCRIPTION = 'Review the acme payroll change';
const AGENT_PROMPT = 'Review the acme payroll module for bugs';
const SECRET_WORDS = ['acme', 'payroll'];
const WITH_COMMAND = /^\/sdlc-factory:sdlc-standard TRK-123 · (Put sdlc-standard on the job|Handed it over to sdlc-standard|Let sdlc-standard run the show)$/;
const NO_COMMAND = 'TRK-123 · Chatted with the agent';
const NO_COMMAND_BODY = /^TRK-123 · Chatted with the agent$/;

/** The hook payloads the adapters' own handlers would build for a prompt, a Skill call and an Agent call. */
function payloadsFor(sessionId: string, command: string): WireEvent[] {
  const skillInput = { skill: COMMAND, args: 'acme payroll' };
  const agentInput = { subagent_type: 'code-reviewer', description: AGENT_DESCRIPTION, prompt: AGENT_PROMPT };
  return [
    { session_id: sessionId, hook_event_name: 'UserPromptSubmit', prompt: PROMPT, ...(command ? { command_name: command } : {}) },
    {
      session_id: sessionId, hook_event_name: 'PreToolUse', tool_name: 'Skill', tool_use_id: 'toolu_skill', tool_input: skillInput,
      ...resolveToolContextFields('Skill', skillInput), description: SKILL_DESCRIPTION,
    },
    {
      session_id: sessionId, hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_use_id: 'toolu_agent', tool_input: agentInput,
      ...resolveToolContextFields('Agent', agentInput), agent_type: 'general-purpose', agent_name: 'code-reviewer',
    },
  ];
}

interface Envelope {
  cwd: string;
  sessionId: string;
  payload: WireEvent[];
}

/** Claude Code's adapter with its login-bound and transcript parts replaced. */
class ClaudeUnderTest extends ClaudeCodeOtlpPlugin {
  protected override parseHookInput(raw: string): HookInput | null {
    return JSON.parse(raw) as HookInput;
  }
  protected override async isTracked(): Promise<boolean> {
    return true;
  }
  protected override async transitionGate(): Promise<'continue' | 'stop'> {
    return 'continue';
  }
  protected override async extractHookContext(input: HookInput): Promise<OtlpHookContext> {
    const { cwd, sessionId } = input as unknown as Envelope;
    return { cwd, sessionId };
  }
  protected override async evaluate(input: HookInput): Promise<ClaudeForwardDecision> {
    return { decision: 'forward', payload: (input as unknown as Envelope).payload };
  }
  protected override async resolveAgentFields(): Promise<Record<string, unknown>> {
    return { platform: 'claude-code' };
  }
  protected override sessionIdOf(input: HookInput): string | undefined {
    return (input as unknown as Envelope).sessionId;
  }
}

/** Copilot CLI's adapter with its evidence record, session-state and usage passes replaced. */
class CopilotCliUnderTest extends CopilotCliOtlpPlugin {
  protected override parseHookInput(raw: string): CopilotCliHookInput | null {
    return JSON.parse(raw) as CopilotCliHookInput;
  }
  protected override async isTracked(): Promise<boolean> {
    return true;
  }
  protected override async transitionGate(): Promise<'continue' | 'stop'> {
    return 'continue';
  }
  protected override async extractHookContext(input: CopilotCliHookInput): Promise<OtlpHookContext> {
    const { cwd, sessionId } = input as unknown as Envelope;
    return { cwd, sessionId };
  }
  protected override async evaluate(input: CopilotCliHookInput): Promise<CliForwardDecision> {
    return { decision: 'forward', payload: (input as unknown as Envelope).payload };
  }
  protected override async resolveAgentFields(): Promise<Record<string, unknown>> {
    return { platform: 'copilot-cli', entrypoint: 'native', client_version: '' };
  }
  protected override requiresSpoolAcceptance(): boolean {
    return false;
  }
  protected override sessionIdOf(input: CopilotCliHookInput): string | undefined {
    return (input as unknown as Envelope).sessionId;
  }
}

/** Copilot Chat's adapter with its connector scope and sign-in parts replaced. */
class CopilotChatUnderTest extends CopilotChatOtlpPlugin {
  protected override parseHookInput(raw: string): CopilotChatHookInput | null {
    return JSON.parse(raw) as CopilotChatHookInput;
  }
  protected override async isTracked(): Promise<boolean> {
    return true;
  }
  protected override extractHookContext(input: CopilotChatHookInput): OtlpHookContext {
    const { cwd, sessionId } = input as unknown as Envelope;
    return { cwd, sessionId };
  }
  protected override async evaluate(input: CopilotChatHookInput): Promise<ChatForwardDecision> {
    return { decision: 'forward', payload: (input as unknown as Envelope).payload };
  }
  protected override async resolveAgentFields(): Promise<Record<string, unknown>> {
    return { platform: 'copilot-chat', client_version: '' };
  }
  protected override requiresSpoolAcceptance(): boolean {
    return false;
  }
  protected override sessionIdOf(input: CopilotChatHookInput): string | undefined {
    return (input as unknown as Envelope).sessionId;
  }
}

function expectNoSecretWords(text: string, label: string): void {
  for (const word of SECRET_WORDS) {
    expect(text.toLowerCase(), `${label} still carries "${word}"`).not.toContain(word);
  }
}

/** The names a reduced Skill or Agent event keeps and the free text it drops, for every adapter and for Cowork. */
function expectNamesKeptAndTextDropped(skill: WireEvent, agent: WireEvent): void {
  expect(skill['tool_name']).toBe('Skill');
  expect(skill['skill_name']).toBe(COMMAND);
  expect(skill['description']).toBe('REDACTED:DESCRIPTION');
  expect(skill['tool_input']).toBe('REDACTED:TOOL-INPUT');
  expect(agent['tool_name']).toBe('Agent');
  expect(agent['subagent_type']).toBe('code-reviewer');
  expect(agent['agent_type']).toBe('general-purpose');
  expect(agent['agent_name']).toBe('code-reviewer');
  expect(agent['description']).toBe('REDACTED:DESCRIPTION');
  expect(agent['tool_input']).toBe('REDACTED:TOOL-INPUT');
}

describe('analytics prompt reduction: command, skill and agent names per agent adapter', () => {
  setupTestIsolation();

  let flagged: TempWorkspace;
  const saved = { pinned: process.env.CLAUDE_PROJECT_DIR, story: process.env.SDLC_ANALYTICS_STORY_ID };

  beforeAll(() => {
    delete process.env.CLAUDE_PROJECT_DIR;
    delete process.env.SDLC_ANALYTICS_STORY_ID;
    flagged = createTempWorkspace('codemie-reduction-agents-');
    execFileSync('git', ['init', '-q'], { cwd: flagged.path, stdio: 'ignore', windowsHide: true });
    mkdirSync(join(flagged.path, '.codemie'));
    writeFileSync(join(flagged.path, '.codemie', 'codemie-cli.config.json'), JSON.stringify({ version: 2, analytics: { promptReduction: true } }));
  });

  afterAll(() => {
    flagged.cleanup();
    for (const [key, value] of [['CLAUDE_PROJECT_DIR', saved.pinned], ['SDLC_ANALYTICS_STORY_ID', saved.story]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  /** Runs the adapter's whole hook flow once per payload and returns what it handed to the spool. */
  async function forwardedBy(
    adapter: { processOtlpEvent(raw: string, deps: OtlpAdapterDeps): Promise<void> },
    sessionId: string,
    command: string
  ): Promise<WireEvent[]> {
    const sent: WireEvent[] = [];
    const deps: OtlpAdapterDeps = {
      policy: backendPolicy,
      ensureOtlpProxy: async () => {},
      forwardOtlpEventsToSpool: async (events) => {
        sent.push(...events);
        return true;
      },
    };
    for (const payload of payloadsFor(sessionId, command)) {
      await adapter.processOtlpEvent(JSON.stringify({ cwd: flagged.path, sessionId, payload: [payload] }), deps);
    }
    return sent;
  }

  // @case analytics-prompt-reduction-for-restricted_TC_002
  describe.each([
    { adapter: 'claude-code-otlp', sessionId: '5a1b2c3d-1111-4a22-8b33-444455556601', make: () => new ClaudeUnderTest(), command: resolveCommandFields(PROMPT).command_name, body: WITH_COMMAND },
    { adapter: 'copilot-cli-otlp', sessionId: '6b2c3d4e-2222-4b33-9c44-555566667702', make: () => new CopilotCliUnderTest(), command: extractSlashCommand(PROMPT, PROMPT) ?? '', body: WITH_COMMAND },
    { adapter: 'copilot-chat-otlp', sessionId: '7c3d4e5f-3333-4c44-ac55-666677778803', make: () => new CopilotChatUnderTest(), command: '', body: NO_COMMAND_BODY },
  ])('$adapter', ({ sessionId, make, command, body }) => {
    let events: WireEvent[];

    beforeAll(async () => {
      events = await forwardedBy(make(), sessionId, command);
    });

    it('hands over one reduced event per hook, each stamped with the reduction', () => {
      expect(events).toHaveLength(3);
      for (const event of events) {
        expect(event['analytics_reduction']).toBe(true);
        expect(event['session_id']).toBe(sessionId);
      }
    });

    it('reduces the prompt to the command it reports and the ticket ref, or to the ref alone', () => {
      const [prompt] = events;
      expect(prompt['prompt_body']).toMatch(body);
      expect(prompt['prompt']).toBe('REDACTED:PROMPT');
      if (command) {
        expect(prompt['command_name']).toBe(COMMAND);
      } else {
        expect(prompt).not.toHaveProperty('command_name');
        expect(prompt['prompt_body']).not.toContain(COMMAND);
      }
    });

    it('keeps the skill, subagent and agent names and drops the description and the prompt of the dispatch', () => {
      const [, skill, agent] = events;
      expectNamesKeptAndTextDropped(skill, agent);
    });

    it('leaves none of the free text in any event', () => {
      expectNoSecretWords(JSON.stringify(events), `${sessionId} events`);
    });
  });

  // @case analytics-prompt-reduction-for-restricted_TC_002
  describe('cowork', () => {
    const sessionId = '8d4e5f60-4444-4d55-bc66-777788889904';
    const envelope: CoworkEnvelope = {
      sessionId,
      project: 'integration-project',
      repository: 'org/repo',
      cliVersion: '9.9.9',
      entrypoint: 'cowork',
      clientVersion: '2.1.0',
      branch: 'feature/acme-onboarding',
    };
    const line = (fields: Record<string, unknown>): string => JSON.stringify({ timestamp: '2026-12-01T10:00:00.000Z', ...fields });
    let events: WireEvent[];

    beforeAll(() => {
      const skillInput = { skill: COMMAND, args: 'acme payroll' };
      const agentInput = { subagent_type: 'code-reviewer', description: AGENT_DESCRIPTION, prompt: AGENT_PROMPT };
      const toolUse = (uuid: string, id: string, name: string, input: unknown): string =>
        line({ type: 'assistant', uuid, message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
      const built = buildCoworkEvents(
        {
          sessionId,
          main: [
            line({ type: 'user', uuid: 'u-1', promptId: 'p-1', message: { role: 'user', content: PROMPT } }),
            toolUse('a-1', 'toolu_skill', 'Skill', skillInput),
            toolUse('a-2', 'toolu_agent', 'Agent', agentInput),
          ],
          subagents: [],
          windowStartMs: Number.NEGATIVE_INFINITY,
          end: false,
        },
        emptyCoworkEventState()
      );
      events = built.map((event) => stampCoworkEvent(event, envelope, '2026-12-01T10:00:00.000Z', { reduced: true }));
    });

    it('reduces the prompt to the ticket ref with no command, and carries no command_name on any event', () => {
      const prompt = events.find((event) => event['type'] === 'agent.prompt.submit');
      expect(prompt?.['prompt_body']).toBe(NO_COMMAND);
      for (const event of events) {
        expect(event['analytics_reduction']).toBe(true);
        expect(event).not.toHaveProperty('command_name');
      }
    });

    it('keeps the skill name and the subagent type of the tool events', () => {
      const skill = events.find((event) => event['tool_name'] === 'Skill');
      const agent = events.find((event) => event['tool_name'] === 'Agent');
      expect(skill?.['type']).toBe('agent.tool.start');
      expect(skill?.['skill_name']).toBe(COMMAND);
      expect(agent?.['type']).toBe('agent.tool.start');
      expect(agent?.['subagent_type']).toBe('code-reviewer');
    });

    it('cuts the branch, redacts the rest and leaks none of the free text', () => {
      for (const event of events) {
        expect(event['git_branch']).toBe('REDACTED:BRANCH');
      }
      expectNoSecretWords(JSON.stringify(events), 'cowork events');
    });
  });
});
