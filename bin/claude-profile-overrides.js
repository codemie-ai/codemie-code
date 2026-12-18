// Launch options and settings that belong to one profile, and what a switch removes of them.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * @param {string[]} args
 * @param {string[]} flags option names to look for, in any of their spellings
 * @returns {string | undefined} the value of the first one present
 */
export function optionValue(args, flags) {
  for (const [index, arg] of args.entries()) {
    if (flags.includes(arg)) return args[index + 1];
    const flag = flags.find((name) => arg.startsWith(name + '='));
    if (flag) return arg.slice(flag.length + 1);
  }
}

/**
 * Like optionValue, but the last one wins, as in Commander, and nothing after `--` counts.
 *
 * @param {string[]} args
 * @param {string[]} flags option names to look for, in any of their spellings
 * @returns {string | undefined} the value of the last one present before `--`
 */
export function lastOptionValue(args, flags) {
  const end = args.includes('--') ? args.indexOf('--') : args.length;
  const options = args.slice(0, end);
  let value;
  for (const [index, arg] of options.entries()) {
    if (flags.includes(arg)) value = options[index + 1];
    else {
      const flag = flags.find((name) => arg.startsWith(name + '='));
      if (flag) value = arg.slice(flag.length + 1);
    }
  }
  return value;
}

/**
 * @param {string[]} options
 * @param {string[]} flags options that take a value
 * @returns {string[]} the arguments without those options and their values
 */
export function withoutOptions(options, flags) {
  const clean = [];
  for (let index = 0; index < options.length; index += 1) {
    const arg = options[index];
    if (flags.includes(arg)) index += 1;
    else if (!flags.some((flag) => arg.startsWith(flag + '='))) clean.push(arg);
  }
  return clean;
}

// Launch overrides a profile switch drops from a restart (flag: config name), and the config-only ones it keeps.
// Together they cover AgentCLI's CONFIG_ONLY_OPTIONS.
export const SWITCH_REMOVED_OPTIONS = {
  '--profile': 'profile', '--provider': 'provider', '--base-url': 'baseUrl',
  '--api-key': 'apiKey', '--jwt-token': 'jwtToken', '--model': 'model', '-m': 'model',
};
export const SWITCH_KEPT_OPTIONS = ['timeout', 'silent', 'status', 'reasoningEffort', 'analyticsReport'];

/**
 * Separates the launch overrides a profile switch drops from the other arguments. Everything from `--` is kept.
 *
 * @param {string[]} args launch arguments
 * @returns {{ rest: string[], named: Set<string> }} the remaining arguments and the config names of the removed ones
 */
export function splitOverrides(args) {
  const rest = [];
  const named = new Set();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--') {
      rest.push(...args.slice(index));
      break;
    }
    // Commander also accepts an attached value and a preceding -s: -mX, -smX, -sm X.
    const short = /^-(s*)m(.*)$/s.exec(arg);
    const flag = short ? '-m' : Object.keys(SWITCH_REMOVED_OPTIONS)
      .find((name) => arg === name || arg.startsWith(name + '='));
    if (!flag) {
      rest.push(arg);
      continue;
    }
    named.add(SWITCH_REMOVED_OPTIONS[flag]);
    if (short?.[1]) rest.push('-' + short[1]);
    if (short ? !short[2] : arg === flag) index += 1;
  }
  return { rest, named };
}

// Settings and settings env keys that bind a model, endpoint or credential to the profile they were sent under.
const profileBoundSettings = [
  'model', 'fallbackModel', 'modelOverrides', 'availableModels', 'apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport',
];
const profileBoundEnv = /^(ANTHROPIC_|CLAUDE_CODE_USE_|CLAUDE_CODE_SKIP_\w+_AUTH$|CLAUDE_CODE_SUBAGENT_MODEL$|CLAUDE_CODE_OAUTH_TOKEN$|AWS_(BEARER_TOKEN_BEDROCK|ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN|PROFILE)$|GOOGLE_APPLICATION_CREDENTIALS$)/;

function withoutProfileBindings(settings) {
  const kept = { ...settings };
  for (const key of profileBoundSettings) delete kept[key];
  if (kept.env) {
    kept.env = Object.fromEntries(Object.entries(kept.env).filter(([key]) => !profileBoundEnv.test(key)));
    if (!Object.keys(kept.env).length) delete kept.env;
  }
  return kept;
}

/**
 * @param {object} message a replayable control request
 * @returns {object} a copy without the previous profile's model, endpoint and credential
 */
export function withoutProfileSettings(message) {
  if (!message.request.settings) return message;
  return { ...message, request: { ...message.request, settings: withoutProfileBindings(message.request.settings) } };
}

// The --settings value a switched child gets, or nothing when only profile bindings were in it. A file stays a
// file (a private copy), so that what it holds never shows up in the process list.
async function switchedSettings(value, copyDir, name) {
  const inline = value?.trim().startsWith('{');
  let settings;
  try {
    settings = JSON.parse(inline ? value : await readFile(value, 'utf8'));
  } catch {
    // The parser's own message quotes the content, which may hold a credential.
    settings = undefined;
  }
  if (!settings || typeof settings !== 'object') {
    throw new Error('Cannot switch profiles: the launch --settings value cannot be read as JSON.');
  }
  const kept = withoutProfileBindings(settings);
  if (!Object.keys(kept).length) return;
  if (inline) return JSON.stringify(kept);
  await mkdir(copyDir, { recursive: true, mode: 0o700 });
  const copy = join(copyDir, name + '.json');
  await writeFile(copy, JSON.stringify(kept), { mode: 0o600 });
  return copy;
}

/**
 * The launch arguments a switched child keeps: no fallback model, and --settings without profile bindings.
 *
 * @param {string[]} args launch arguments already passed through splitOverrides
 * @param {string} copyDir directory for filtered copies of settings files; the caller removes it
 * @returns {Promise<string[]>}
 * @throws {Error} when a --settings value cannot be read as JSON
 */
export async function withoutLaunchBindings(args, copyDir) {
  const end = args.includes('--') ? args.indexOf('--') : args.length;
  const options = withoutOptions(args.slice(0, end), ['--fallback-model']);
  const clean = [];
  for (let index = 0; index < options.length; index += 1) {
    const arg = options[index];
    if (arg !== '--settings' && !arg.startsWith('--settings=')) {
      clean.push(arg);
      continue;
    }
    const value = arg === '--settings' ? options[index += 1] : arg.slice('--settings='.length);
    const kept = await switchedSettings(value, copyDir, String(clean.length));
    if (kept !== undefined) clean.push('--settings', kept);
  }
  return [...clean, ...args.slice(end)];
}
