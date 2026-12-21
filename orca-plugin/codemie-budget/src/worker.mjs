import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { promisify } from 'node:util'

import { organizeBudgets } from './budgets.mjs'
import { registerSessions } from './sessions.mjs'
import { registerOtlp } from './otlp.mjs'
import { readBudgetAccount, readBudgetScope, registerProfiles } from './profiles.mjs'

const runFile = promisify(execFile)
// The Orca CLI: the one named by the environment, the macOS app's own, or `orca` on PATH.
const macOrcaCli = '/Applications/Orca.app/Contents/Resources/bin/orca'
const orcaCli = process.env.ORCA_CLI_COMMAND || (existsSync(macOrcaCli) ? macOrcaCli : 'orca')
// The id Orca gave this plugin when it was installed (a local-path install is `local.<manifest id>`).
const pluginId = process.env.ORCA_PLUGIN_ID || 'local.codemie-budget'
const pollIntervalMs = 5 * 60_000
let stop

class BudgetError extends Error {}
class SignInRequired extends BudgetError {
  constructor() { super('Sign in to this CodeMie environment, then refresh.') }
}

async function loadBudgets(environment, headers) {
  const response = await fetch(`${environment.apiUrl}/v1/analytics/budget_usage`, {
    headers: { ...headers, Accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(5000)
  })
  if ([401, 403].includes(response.status)) throw new SignInRequired()
  if (!response.ok) throw new BudgetError('The CodeMie gateway did not return budget data.')

  const payload = await response.json()
  if (!Array.isArray(payload?.data?.rows)) throw new BudgetError('The CodeMie gateway did not return a budget list.')
  return payload.data.rows
}

export default function activate(orca) {
  let pending
  let active = true
  let snapshot
  const readings = new Map()

  async function checkBudget() {
    let scope
    let reading
    let error = null
    try {
      scope = await readBudgetScope()
      if (scope.environment) {
        const key = scope.environment.apiUrl
        const account = await readBudgetAccount(scope.environment)
        if (!account?.email) throw new SignInRequired()
        reading = readings.get(key)
        if (reading && reading.email !== account.email) {
          readings.delete(key)
          reading = undefined
        }
        const rows = await loadBudgets(scope.environment, account.headers)
        reading = { rows, email: account.email, checkedAt: Date.now() }
        readings.set(key, reading)
      }
    } catch (reason) {
      if (reason instanceof SignInRequired) {
        readings.delete(scope.environment.apiUrl)
        reading = undefined
      }
      // Only expose messages defined by the plugin.
      error = reason instanceof BudgetError ? reason.message : 'Could not refresh CodeMie budgets. Try again.'
    }
    if (!active) return { snapshot, error }


    const projects = reading ? organizeBudgets(reading.rows, reading.email, scope.profiles) : []
    const activeProject = projects.find(project => project.id === scope?.project?.toLowerCase())
    const defaultProject = projects.find(project => project.isDefault)
    const preferred = activeProject ?? defaultProject
    snapshot = {
      projects,
      error: reading ? null : error,
      scopeKey: JSON.stringify([scope?.environment?.apiUrl, scope?.profileName, scope?.project]),
      environment: scope?.environment?.url ?? null,
      profileName: scope?.profileName ?? null,
      hasSsoProfiles: scope?.hasSsoProfiles ?? false,
      preferredProjectId: preferred?.id ?? null,
      checkedAt: reading?.checkedAt ?? null
    }

    const cliFor = project => project?.limits.find(budget => budget.category === 'cli' && budget.limit !== null)
    const activeCli = cliFor(activeProject)
    const cliBudget = activeCli ?? cliFor(defaultProject)
    const cliProject = activeCli ? activeProject : cliBudget ? defaultProject : null
    const pct = cliBudget?.unavailable ? null : cliBudget?.percentage ?? null
    const text = `CodeMie CLI · ${pct === null ? '—' : `${Math.round(pct)}% used`}`
    const tooltip = [
      scope?.profileName && `Active profile: ${scope.profileName}`,
      cliProject && `Project: ${cliProject.label}`,
      'Click to show CodeMie limits'
    ].filter(Boolean).join('\n')
    let tone = 'neutral'
    if (pct >= 100) tone = 'danger'
    else if (pct >= 80) tone = 'warning'

    orca.panels.post('budgets.changed', snapshot)
    await orca.host.call('statusBar.update', {
      id: 'budget', text, icon: 'gauge', tooltip, tone, visible: Boolean(scope?.environment)
    })
    return { snapshot, error }
  }

  function refresh() {
    pending ??= checkBudget().finally(() => { pending = undefined })
    return pending
  }

  function poll() {
    void refresh().catch(() => {
      if (active) orca.log('Could not update the CodeMie budget indicator.')
    })
  }

  const sessionCache = new Map()
  const handlers = [
    orca.commands.register('open-budget', async () => {
      try {
        await runFile(orcaCli, ['plugin', 'open', pluginId, '--panel', 'limits', '--environment', 'local', '--json'], { timeout: 5000 })
        orca.panels.post('view.budgets')
      } catch {
        return 'Open the CodeMie limits panel from the Orca sidebar.'
      }
    }),
    orca.commands.register('refresh-budget', async () => {
      const result = await refresh()
      if (result?.error) return result.error
      return result?.snapshot?.environment ? 'CodeMie budgets updated.' : 'Choose an active CodeMie SSO profile first.'
    }),
    orca.panels.handle('budgets.read', async () => (await refresh()).snapshot),
    orca.panels.handle('budgets.refresh', refresh),
    ...registerSessions(orca, sessionCache),
    ...registerOtlp(orca, undefined, { invalidateSessions: () => sessionCache.clear() }),
    ...registerProfiles(orca, () => {
      // A completed profile action can change the active scope while a poll is in flight.
      if (pending) void pending.then(poll, poll)
      else poll()
      orca.panels.post('otlp.profileChanged')
    })
  ]
  const timer = setInterval(poll, pollIntervalMs)
  stop = () => {
    active = false
    clearInterval(timer)
    for (const handler of handlers) handler.dispose()
  }
  poll()
}

export function deactivate() {
  stop?.()
}
