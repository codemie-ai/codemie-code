/**
 * Azure OpenAI Setup Steps
 *
 * Interactive setup flow for Azure OpenAI provider.
 */

import inquirer from 'inquirer';
import type { CodeMieConfigOptions } from '@/env/types.js';
import type { ProviderCredentials, ProviderSetupSteps } from '@/providers/core/types.js';
import { logger } from '@/utils/logger.js';
import { AzureOpenAITemplate } from './azure-openai.template.js';
import { AzureOpenAIModelProxy, type AzureOpenAIDeploymentInfo } from './azure-openai.models.js';
import { DEFAULT_AZURE_API_VERSION } from './azure-openai-routing.js';

const CUSTOM_DEPLOYMENT_VALUE = '__codemie_custom_azure_deployment__';

let lastFetchedDeployments: { key: string; items: AzureOpenAIDeploymentInfo[] } | undefined;

function cacheKey(credentials: ProviderCredentials): string {
  const endpoint = credentials.baseUrl || AzureOpenAITemplate.defaultBaseUrl;
  const apiVersion = (credentials.additionalConfig?.azureApiVersion as string | undefined) || DEFAULT_AZURE_API_VERSION;
  return `${endpoint}|${apiVersion}`;
}

function formatDeploymentChoice(deployment: AzureOpenAIDeploymentInfo): { name: string; value: string } {
  const label = deployment.model && deployment.model !== deployment.name
    ? `${deployment.name} — Model: ${deployment.model}`
    : deployment.name;
  return { name: label, value: deployment.id };
}

export const AzureOpenAISetupSteps: ProviderSetupSteps = {
  name: 'azure-openai',

  async getCredentials(_isUpdate = false): Promise<ProviderCredentials> {
    const answers = await inquirer.prompt([
      {
        type: 'input',
        name: 'baseUrl',
        message: 'Azure OpenAI endpoint:',
        default: AzureOpenAITemplate.defaultBaseUrl,
        validate: (input: string) => input.trim() !== '' || 'Endpoint is required'
      },
      {
        type: 'password',
        name: 'apiKey',
        message: 'Azure OpenAI API Key:',
        mask: '*',
        validate: (input: string) => input.trim() !== '' || 'API key is required'
      },
      {
        type: 'input',
        name: 'azureApiVersion',
        message: 'Azure OpenAI API version:',
        default: DEFAULT_AZURE_API_VERSION,
        validate: (input: string) => input.trim() !== '' || 'API version is required'
      }
    ]);

    return {
      baseUrl: answers.baseUrl.trim(),
      apiKey: answers.apiKey.trim(),
      additionalConfig: {
        azureApiVersion: answers.azureApiVersion.trim()
      }
    };
  },

  async fetchModels(credentials: ProviderCredentials): Promise<string[]> {
    const modelProxy = new AzureOpenAIModelProxy(
      credentials.baseUrl || AzureOpenAITemplate.defaultBaseUrl,
      credentials.apiKey,
      credentials.additionalConfig?.azureApiVersion as string | undefined
    );

    try {
      const deployments = await modelProxy.fetchDeploymentInfos({
        provider: 'azure-openai',
        baseUrl: credentials.baseUrl || AzureOpenAITemplate.defaultBaseUrl,
        apiKey: credentials.apiKey,
        model: 'temp',
        timeout: 300,
        azureApiVersion: credentials.additionalConfig?.azureApiVersion as string | undefined
      } as CodeMieConfigOptions);

      lastFetchedDeployments = { key: cacheKey(credentials), items: deployments };
      return deployments.map(deployment => deployment.id);
    } catch (error) {
      lastFetchedDeployments = undefined;
      logger.warn(
        '[azure-openai] could not list deployments during setup; falling back to manual entry',
        error instanceof Error ? error.message : String(error),
      );
      return [];
    }
  },

  async selectModel(
    credentials: ProviderCredentials,
    models: string[],
  ): Promise<string | null | undefined> {
    if (models.length === 0) {
      return null;
    }

    const cached = lastFetchedDeployments?.key === cacheKey(credentials)
      ? lastFetchedDeployments.items
      : undefined;
    const byId = new Map((cached ?? []).map(item => [item.id, item]));
    const deployments: AzureOpenAIDeploymentInfo[] = models.map(id => byId.get(id) ?? { id, name: id });

    const deploymentChoices = [
      ...deployments.map(formatDeploymentChoice),
      { name: 'Custom model (manual entry)...', value: CUSTOM_DEPLOYMENT_VALUE }
    ];

    const { selectedDeployment } = await inquirer.prompt([
      {
        type: 'list',
        name: 'selectedDeployment',
        message: 'Select Azure OpenAI deployment:',
        choices: deploymentChoices,
        pageSize: 15
      }
    ]);

    if (selectedDeployment === CUSTOM_DEPLOYMENT_VALUE) {
      const { customDeployment } = await inquirer.prompt([
        {
          type: 'input',
          name: 'customDeployment',
          message: 'Enter deployment name:',
          validate: (input: string) => input.trim() !== '' || 'Deployment name is required'
        }
      ]);
      return customDeployment.trim();
    }

    return selectedDeployment;
  },

  buildConfig(credentials: ProviderCredentials, selectedModel: string): Partial<CodeMieConfigOptions> {
    return {
      provider: 'azure-openai',
      baseUrl: credentials.baseUrl,
      apiKey: credentials.apiKey,
      model: selectedModel,
      azureApiVersion: credentials.additionalConfig?.azureApiVersion as string | undefined,
      azureApiMode: 'auto'
    };
  },
};
