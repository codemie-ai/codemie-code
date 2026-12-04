import chalk from 'chalk';
import type { Assistant, AssistantBase } from 'codemie-sdk';
import type { CodemieAssistant } from '@/env/types.js';
import { logger } from '@/utils/logger.js';
import { RegistrationItemNotFoundError } from '@/utils/errors.js';
import { StorageScope } from '@/env/types.js';
import { MESSAGES } from '@/cli/commands/assistants/constants.js';
import { registerClaudeSubagent, unregisterClaudeSubagent } from '@/cli/commands/assistants/setup/generators/claude-agent-generator.js';
import { registerClaudeSkill, unregisterClaudeSkill } from '@/cli/commands/assistants/setup/generators/claude-skill-generator.js';
import { registerCodexAssistantSkill, unregisterCodexAssistantSkill } from '@/cli/commands/assistants/setup/generators/codex-skill-generator.js';
import { registerGeminiAssistantSkill, unregisterGeminiAssistantSkill } from '@/cli/commands/assistants/setup/generators/gemini-skill-generator.js';
import { registerAgyAssistantSkill, unregisterAgyAssistantSkill } from '@/cli/commands/assistants/setup/generators/agy-skill-generator.js';
import type { RegistrationMode } from '@/cli/commands/assistants/setup/manualConfiguration/types.js';
import { REGISTRATION_MODE } from '@/cli/commands/assistants/setup/manualConfiguration/constants.js';
import { executeWithSpinner, executeWithSpinnerStrict, determineChanges as _determineChanges } from '@/cli/commands/shared/helpers.js';
import {
  formatAgentInvocation,
  formatAgentSetupTarget,
  targetsClaude,
  targetsCodex,
  targetsGemini,
  targetsAgy,
  type AgentSetupTarget,
} from '@/cli/commands/shared/agent-targets.js';
import { unionTargets, type RegistrationMerge } from '@/cli/commands/shared/registration-targets.js';
import { registrationTargetsOf } from '@/utils/skill-registrations.js';

export { executeWithSpinner };

export interface RegistrationChanges {
  toRegister: Assistant[];
  toUnregister: CodemieAssistant[];
}

export function determineChanges(
  selectedIds: string[],
  allAssistants: (Assistant | AssistantBase)[],
  registeredAssistants: CodemieAssistant[]
): RegistrationChanges {
  return _determineChanges(selectedIds, allAssistants as Assistant[], registeredAssistants) as RegistrationChanges;
}

export function resolveMissingAssistants(
  missing: string[],
  registered: CodemieAssistant[]
): CodemieAssistant[] {
  const registeredById = new Map(registered.map(a => [a.id, a]));
  return missing.map(id => {
    const entry = registeredById.get(id);
    if (!entry) {
      throw new RegistrationItemNotFoundError('assistant', id);
    }
    return entry;
  });
}

export async function unregisterAssistant(
  assistant: CodemieAssistant,
  scope: StorageScope = StorageScope.GLOBAL,
  workingDir?: string,
  target: AgentSetupTarget = ['claude']
): Promise<void> {
  await executeWithSpinner(
    MESSAGES.SETUP.SPINNER_UNREGISTERING(chalk.bold(assistant.name)),
    async () => {
      if (targetsClaude(target)) {
        await unregisterClaudeSubagent(assistant.slug, scope, workingDir);
        await unregisterClaudeSkill(assistant.slug, scope, workingDir);
      }

      if (targetsCodex(target)) {
        await unregisterCodexAssistantSkill(assistant.slug, scope, workingDir);
      }

      if (targetsGemini(target)) {
        await unregisterGeminiAssistantSkill(assistant.slug, scope, workingDir);
      }

      if (targetsAgy(target)) {
        await unregisterAgyAssistantSkill(assistant.slug, scope, workingDir);
      }
    },
    MESSAGES.SETUP.SUCCESS_UNREGISTERED(chalk.bold(assistant.name), chalk.cyan(assistant.slug)),
    MESSAGES.SETUP.ERROR_UNREGISTER_FAILED(assistant.name),
    (error) => logger.error('Assistant removal failed', { error, assistantId: assistant.id, target })
  );
}

export async function registerAssistant(
  assistant: Assistant,
  mode: RegistrationMode = REGISTRATION_MODE.AGENT,
  scope: StorageScope = StorageScope.GLOBAL,
  workingDir?: string,
  target: AgentSetupTarget = ['claude']
): Promise<CodemieAssistant> {
  const modeLabel = mode === REGISTRATION_MODE.SKILL ? 'skill' : 'agent';
  const targetLabel = formatAgentSetupTarget(target);
  const invocationLabel = formatInvocationSummary(assistant.slug!, target);

  await executeWithSpinnerStrict(
    MESSAGES.SETUP.SPINNER_REGISTERING(chalk.bold(assistant.name)),
    async () => {
      switch (mode) {
        case REGISTRATION_MODE.AGENT:
          if (targetsClaude(target)) {
            await registerClaudeSubagent(assistant, scope, workingDir);
          }
          if (targetsCodex(target)) {
            await registerCodexAssistantSkill(assistant, scope, workingDir);
          }
          if (targetsGemini(target)) {
            await registerGeminiAssistantSkill(assistant, scope, workingDir);
          }
          if (targetsAgy(target)) {
            await registerAgyAssistantSkill(assistant, scope, workingDir);
          }
          break;

        case REGISTRATION_MODE.SKILL:
          if (targetsClaude(target)) {
            await registerClaudeSkill(assistant, scope, workingDir);
          }
          if (targetsCodex(target)) {
            await registerCodexAssistantSkill(assistant, scope, workingDir);
          }
          if (targetsGemini(target)) {
            await registerGeminiAssistantSkill(assistant, scope, workingDir);
          }
          if (targetsAgy(target)) {
            await registerAgyAssistantSkill(assistant, scope, workingDir);
          }
          break;
      }

      return assistant.slug!;
    },
    MESSAGES.SETUP.SUCCESS_REGISTERED(chalk.bold(assistant.name), chalk.cyan(invocationLabel) + chalk.dim(` as ${modeLabel} for ${targetLabel}`)),
    MESSAGES.SETUP.ERROR_REGISTER_FAILED(assistant.name),
    (error) => logger.error('Assistant generation failed', { error, assistantId: assistant.id, mode, target })
  );

  return {
    id: assistant.id,
    name: assistant.name,
    slug: assistant.slug!,
    description: assistant.description ?? undefined,
    project: assistant.project,
    registeredAt: new Date().toISOString(),
    registrationMode: mode,
    agentTargets: target,
  };
}

function formatInvocationSummary(slug: string, target: AgentSetupTarget): string {
  return target
    .map(agent => formatAgentInvocation(slug, agent))
    .join(', ');
}

/**
 * An assistant registration's agents. Only Claude Code tells a subagent from a skill, so the mode
 * of a write that leaves Claude Code out does not change Claude Code's.
 */
export const ASSISTANT_REGISTRATION_MERGE: RegistrationMerge<CodemieAssistant> = {
  add(previous, written) {
    const keepsClaudeMode = registrationTargetsOf(previous).includes('claude')
      && !registrationTargetsOf(written).includes('claude');
    return {
      ...written,
      agentTargets: unionTargets(previous, written),
      ...(keepsClaudeMode && { registrationMode: previous.registrationMode }),
    };
  },
  remove(assistant, agents) {
    const agentTargets = registrationTargetsOf(assistant).filter((agent) => !agents.includes(agent));
    return agentTargets.length > 0 ? { ...assistant, agentTargets } : null;
  },
};
