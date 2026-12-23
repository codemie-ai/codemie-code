import { execFile } from 'node:child_process'

import { findExecutable } from './cli.mjs'
import { ProfileError } from './errors.mjs'

export { ProfileError }

export const subscriptionProvider = 'anthropic-subscription'
const anthropicBaseUrl = 'https://api.anthropic.com'
// A placeholder family token: CodeMie never forces it onto the Claude CLI for this provider.
const placeholderModel = 'sonnet'
const statusTimeoutMs = 10_000
const loginTimeoutMs = 300_000

export function profileName(value) {
  const name = typeof value === 'string' ? value.trim() : ''
  if (!name || name.length > 100 || Object.hasOwn(Object.prototype, name) || /[\u0000-\u001f]/.test(name)) {
    throw new ProfileError('Enter a valid profile name.')
  }
  return name
}

// Only the sign-in flag is read. The status JSON also carries local paths and the login
// expiry, and none of it is passed on.
export function parseClaudeStatus(raw) {
  let value
  try {
    value = JSON.parse(raw)
  } catch {
    throw new ProfileError('Could not read the Claude sign-in status. Try again.')
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ProfileError('Could not read the Claude sign-in status. Try again.')
  }
  return { installed: true, loggedIn: value.loggedIn === true }
}

export const findClaude = () => findExecutable('claude')

// Arguments go straight to the process, never through a shell.
export function execute(executable, args, options) {
  return new Promise((resolve, reject) => {
    const child = execFile(executable, args, { ...options, maxBuffer: 1024 * 1024, windowsHide: true },
      (error, stdout) => error ? reject(Object.assign(error, { stdout })) : resolve({ stdout }))
    child.stdin?.end()
  })
}

export async function claudeStatus({ find = findClaude, exec = execute } = {}) {
  const executable = await find()
  if (!executable) return { installed: false, loggedIn: false }
  try {
    const { stdout } = await exec(executable, ['auth', 'status', '--json'], { timeout: statusTimeoutMs })
    return parseClaudeStatus(stdout)
  } catch (error) {
    if (error instanceof ProfileError) throw error
    // A signed-out Claude may exit with an error and still print its status.
    if (typeof error?.stdout === 'string' && error.stdout.trim()) return parseClaudeStatus(error.stdout)
    throw new ProfileError('Could not check the Claude sign-in. Try again.')
  }
}

export async function claudeLogin({ find = findClaude, exec = execute, signal } = {}) {
  const executable = await find()
  if (!executable) throw new ProfileError('Claude Code is not installed. Run codemie install claude.')
  try {
    await exec(executable, ['auth', 'login'], { timeout: loginTimeoutMs, signal })
  } catch {
    throw new ProfileError(signal?.aborted
      ? 'Claude sign-in was cancelled.' : 'Claude sign-in was not completed. Try again.')
  }
  const status = await claudeStatus({ find, exec })
  if (!status.loggedIn) throw new ProfileError('Claude sign-in was not completed. Try again.')
  return status
}

// The shape CodeMie's own setup stores. Without a CodeMie analytics link the profile is stored
// off CodeMie (`codeMieProject: null`), so it never falls back to another profile's project.
export function buildSubscriptionProfile(analytics) {
  const linked = analytics?.codeMieUrl && analytics.codeMieProject
  return {
    provider: subscriptionProvider,
    baseUrl: anthropicBaseUrl,
    apiKey: '',
    model: placeholderModel,
    authMethod: 'manual',
    ...(linked
      ? { codeMieUrl: analytics.codeMieUrl, codeMieProject: analytics.codeMieProject }
      : { codeMieProject: null })
  }
}

export async function saveSubscriptionProfile({ client, name, analytics, checkStatus = claudeStatus }) {
  const status = await checkStatus()
  if (!status.installed) throw new ProfileError('Claude Code is not installed. Run codemie install claude.')
  if (!status.loggedIn) throw new ProfileError('Sign in with Claude first.')

  const { ConfigLoader } = client
  const before = await ConfigLoader.loadMultiProviderConfig()
  if (Object.hasOwn(before.profiles, name)) throw new ProfileError('A profile with this name already exists.')

  await ConfigLoader.saveProfile(name, buildSubscriptionProfile(analytics))

  const config = await ConfigLoader.loadMultiProviderConfig()
  let changed = false
  if (Object.keys(config.profiles).length === 1) {
    config.activeProfile = name
    changed = true
  }
  if (analytics?.email && !config.userEmail) {
    config.userEmail = analytics.email
    changed = true
  }
  if (changed) await ConfigLoader.saveMultiProviderConfig(config)
}
