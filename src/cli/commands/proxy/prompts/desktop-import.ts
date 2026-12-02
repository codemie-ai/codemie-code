import inquirer from 'inquirer';
import { ConfigurationError } from '@/utils/errors.js';
import { IMPORT_NOTHING, displayName, type Category } from '../connectors/desktop-import.js';

/** The categories `--import` accepts, in the order they are asked and listed. */
const CATEGORIES: readonly Category[] = ['mcp', 'plugins', 'settings'];

const IMPORT_VALUES = [...CATEGORIES, 'all', 'none'].join(', ');

/** Names listed in one message; the rest is counted, so a source with hundreds of entries does not flood the terminal. */
const MAX_LISTED_NAMES = 12;

const CLOSED_PROMPT_ERRORS = new Set(['ExitPromptError', 'AbortPromptError']);

const CATEGORY_LABELS: Record<Category, string> = {
  mcp: 'MCP servers',
  plugins: 'plugin marketplaces and plugin switches',
  settings: 'other settings',
};

/**
 * Parse the value of `--import`: `all`, `none`, or a comma list of `mcp`, `plugins`, `settings`. Case and spacing are
 * ignored and repeats collapse. `all` and `none` stand alone.
 */
export function parseImportOption(value: string): Category[] | 'all' | 'none' {
  const parts = value.split(',').map((part) => part.trim().toLowerCase());
  const invalid = (): ConfigurationError =>
    new ConfigurationError(`Invalid --import value "${displayName(value)}". Valid values: ${IMPORT_VALUES} (a comma list of categories, or all, or none).`);

  if (parts.length === 1 && (parts[0] === 'all' || parts[0] === 'none')) return parts[0];
  const categories: Category[] = [];
  for (const part of parts) {
    const category = CATEGORIES.find((candidate) => candidate === part);
    if (category === undefined) throw invalid();
    if (!categories.includes(category)) categories.push(category);
  }
  return categories;
}

function listNames(names: string[]): string {
  const shown = names.slice(0, MAX_LISTED_NAMES).map(displayName);
  const rest = names.length - shown.length;
  return rest > 0 ? `${shown.join(', ')} and ${rest} more` : shown.join(', ');
}

/** The question asking which gateway profile to import from (pure). */
export function buildSourceMessage(names: string[]): string {
  return `Claude Desktop has ${names.length} gateway profiles of yours and none of your own profiles is applied. Import from which one, or nothing? (${listNames(names)})`;
}

/** The question asking whether to import one category (pure); every name goes through `displayName`. */
export function buildCategoryMessage(category: Category, names: string[]): string {
  return `Import ${CATEGORY_LABELS[category]} (${listNames(names)}) into the CodeMie Proxy profile?`;
}

/** An inquirer list; `null` when the prompt was closed (Ctrl+C). */
async function askList<T>(message: string, choices: { name: string; value: T }[]): Promise<T | null> {
  try {
    const { answer } = await inquirer.prompt<{ answer: T }>([{ type: 'list', name: 'answer', message, choices }]);
    return answer;
  } catch (error) {
    if (error instanceof Error && CLOSED_PROMPT_ERRORS.has(error.name)) return null;
    throw error;
  }
}

/**
 * Ask which gateway profile to import from. Returns the chosen entry of `names` exactly as given (the caller maps it
 * back to a profile), {@link IMPORT_NOTHING} for the last choice, or `null` when the prompt was closed. Choices are
 * shown through `displayName`.
 */
export async function pickSource(names: string[]): Promise<string | typeof IMPORT_NOTHING | null> {
  return askList<string | typeof IMPORT_NOTHING>(buildSourceMessage(names), [
    ...names.map((name) => ({ name: displayName(name), value: name })),
    { name: 'Import nothing', value: IMPORT_NOTHING },
  ]);
}

/** Ask whether to import one category: `true` Import, `false` Skip, `null` when the prompt was closed. */
export async function confirmCategory(category: Category, names: string[]): Promise<boolean | null> {
  return askList<boolean>(buildCategoryMessage(category, names), [
    { name: 'Import', value: true },
    { name: 'Skip', value: false },
  ]);
}
