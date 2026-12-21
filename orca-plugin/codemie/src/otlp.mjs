import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute } from 'node:path'
import { promisify } from 'node:util'

import { loadFromCodeMie } from './cli.mjs'
import { connectorFlag, connectorFlags, connectorView, projectRule, readConnectors } from './connectors.mjs'
import { followedBy, onCreated, onRemoved, readJournal, reconcile, rememberWorkspaces, setFollow } from './follow.mjs'
import { readReduction, setGlobalReduction, setProjectReduction } from './reduction.mjs'

const runFile = promisify(execFile)
const claudeFlag = '--claude-otlp'
let apiPromise

// Everything the Analytics view takes from the CodeMie CLI, in one place. The first group is required: an
// installation without it is skipped. The second is optional: an older CLI simply lacks that feature.
function loadAnalyticsApi() {
  return loadFromCodeMie(async (importDist, install) => {
    const [config, status, paths, projectRoot, destination, choice, daemon, consent, consentCommand, consentSetup] = await Promise.all([
      importDist('utils/config.js'),
      importDist('cli/commands/proxy/analytics-status.js'),
      importDist('agents/core/project-allowlist.js'),
      importDist('utils/project-root.js'),
      importDist('cli/commands/shared/analytics-collection/destination.js'),
      importDist('cli/commands/shared/analytics-collection/stored-destination.js'),
      importDist('cli/commands/proxy/daemon-manager.js'),
      importDist('agents/core/evidence/project-consent.js'),
      importDist('cli/commands/proxy/analytics-consent-command.js'),
      importDist('cli/commands/proxy/connect-consent.js')
    ])
    const optional = path => importDist(path).catch(() => ({}))
    const [reduction, connector, home, claude, copilot] = await Promise.all([
      optional('utils/analytics-reduction-setting.js'),
      optional('cli/commands/proxy/connectors/claude-code-otlp.js'),
      optional('utils/paths.js'),
      optional('agents/plugins/claude-code-otlp/claude-code-otlp.allowlist.js'),
      optional('agents/core/copilot-connector-scope.js')
    ])
    return {
      ...paths, ...projectRoot, ...status, ...destination, ...choice, ...consent, ...consentCommand, ...consentSetup,
      ...reduction, isClaudeCodeOtlpOnProtobuf: connector.isClaudeCodeOtlpOnProtobuf, getCodemiePath: home.getCodemiePath,
      ConfigLoader: config.ConfigLoader, readConnectionRecord: daemon.readConnectionRecord, cliVersion: install.version,
      trackingRevision: async name => {
        const path = name === 'claude' ? claude.getClaudeSettingsPath?.() : copilot.getCopilotConnectorsConfigPath?.()
        if (!path) return null
        const info = await stat(path, { bigint: true }).catch(() => null)
        return info ? [info.dev, info.ino, info.ctimeNs].join('/') : null
      },
      run: (args, cwd = homedir()) => runFile(process.execPath, [install.executable, 'proxy', ...args], {
        cwd, timeout: 75_000, maxBuffer: 128 * 1024, windowsHide: true
      })
    }
  })
}

function analyticsApi() {
  return apiPromise ??= loadAnalyticsApi().catch(error => {
    apiPromise = undefined
    throw error
  })
}

const fingerprint = values => createHash('sha256').update(JSON.stringify(values)).digest('hex')

function origin(value) {
  try {
    const url = new URL(value)
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.origin : null
  } catch {
    return null
  }
}

function displayPath(path) {
  const home = homedir()
  return path === home || path.startsWith(home + '/') ? '~' + path.slice(home.length) : path
}

function local(row) {
  return row && (row.hostId === 'local' || row.hostId === null) && typeof row.path === 'string' && isAbsolute(row.path)
}

async function listWorkspaces(host) {
  const { workspaces, truncated } = await host.call('workspace.list', {})
  return { rows: workspaces.filter(local), truncated: Boolean(truncated) }
}

// The Orca project of the workspace open in Orca: every workspace Orca lists under the same project id, a
// worktree or a project workspace that holds checkouts of several repositories alike. Collection is path
// based, so these are the paths a project is switched on or off with.
async function currentProject(host, api, listed) {
  const context = await host.call('workspace.readContext', {})
  if (!context?.workspaceId) return null
  const selected = listed.rows.find(row => row.id === context.workspaceId)
  if (!selected) return null
  const cwd = selected.path
  const [effective, identity] = await Promise.all([
    api.ConfigLoader.load(cwd),
    api.ConfigLoader.resolveProfileIdentity(cwd)
  ])
  const profile = effective.name ? {
    name: effective.name, provider: effective.provider, project: effective.codeMieProject ?? null,
    environment: origin(effective.baseUrl ?? effective.codeMieUrl), source: identity.isLocalProfile ? 'Workspace' : 'Global'
  } : null
  const base = { cwd, profile, workspace: selected.name }
  if (!selected.projectId) {
    return { ...base, projectId: null, key: fingerprint([selected.id]), name: selected.name, members: 1,
      paths: [await api.canonicalizePath(selected.path)], blocked: 'This workspace is not part of an Orca project.' }
  }
  const members = listed.rows.filter(row => row.projectId === selected.projectId)
  const paths = [...new Set(await Promise.all(members.map(row => api.canonicalizePath(row.path))))].sort()
  return {
    ...base, projectId: selected.projectId, key: fingerprint([selected.projectId]), name: selected.project || selected.name,
    members: members.length, paths,
    blocked: listed.truncated ? 'Orca did not return every workspace of this project.' : null
  }
}

async function readDestination(api) {
  const [choice, destination, connection] = await Promise.all([
    api.readBackgroundChoice(), api.backgroundDestination(), api.readConnectionRecord()
  ])
  if (!destination?.project || !destination?.owner || !origin(destination.environmentUrl)) {
    return {
      kind: choice.kind === 'local-folder' ? 'local' : choice.kind === 'unreadable' ? 'unavailable' : 'none',
      profile: choice.kind === 'local-folder' ? null : connection?.profile ?? null
    }
  }
  const key = api.answerKeyOf(destination)
  const answer = await api.readConnectConsent(key)
  return {
    kind: 'project', ref: fingerprint([key.api_identity, key.owner_hash, key.project]),
    project: destination.project, environment: origin(destination.environmentUrl),
    owner: destination.owner, profile: connection?.profile ?? null, consent: answer.carryOver ? 'legacy' : answer.kind,
    key, destination
  }
}

// The CodeMie SSO profiles a connection can report to: every global one that has a project, plus the
// workspace's own profile when it is one (it can live in the repository's config only). The profile the
// workspace resolves is marked `current`. A connection is not tied to that profile: any of these can
// name the destination, as `codemie proxy connect --profile` does.
async function destinationProfiles(api, project) {
  const config = await Promise.resolve(api.ConfigLoader.loadMultiProviderConfig?.()).catch(() => null)
  const stored = config?.profiles ?? {}
  const rows = new Map()
  const add = (name, provider, codeMieProject, environment, source, current) => {
    if (provider !== 'ai-run-sso' || typeof codeMieProject !== 'string' || !codeMieProject || !environment) return
    const ref = fingerprint([name, codeMieProject, environment])
    if (!rows.has(ref)) rows.set(ref, { name, project: codeMieProject, environment, source, ref, current })
  }
  const effective = project?.profile
  // By name: the workspace's resolved profile can carry values from the environment or the repository
  // (a different address, say), but the connection is made by name, so the stored profile is the one used.
  for (const [name, profile] of Object.entries(stored)) {
    add(name, profile.provider, profile.codeMieProject, origin(profile.baseUrl ?? profile.codeMieUrl), 'Global', effective?.name === name)
  }
  if (effective && !Object.hasOwn(stored, effective.name)) {
    add(effective.name, effective.provider, effective.project, effective.environment, effective.source, true)
  }
  return [...rows.values()]
}

const reconcileEveryMs = 5 * 60_000

// What `execFile` rejects with when a command fails: its text is the command's own output.
const isCommandError = reason => Boolean(reason) && typeof reason === 'object' && ['stderr', 'cmd', 'killed', 'signal'].some(key => key in reason)

export function registerOtlp(orca, sdk = analyticsApi, { invalidateSessions = () => {}, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  let chain = Promise.resolve()
  let changing = false
  let lastReconcile = 0
  const label = path => displayPath(path)

  // One thing at a time: a user's change and an Orca event must not both run CodeMie commands or both
  // rewrite the plugin's storage.
  function exclusive(task) {
    const result = chain.then(task, task)
    chain = result.catch(() => {})
    return result
  }

  async function snapshot(api) {
    const listed = await listWorkspaces(orca.host)
    const [connectors, project, destination, proxy] = await Promise.all([
      readConnectors(api), currentProject(orca.host, api, listed), readDestination(api),
      api.run(['status', '--json']).then(({ stdout }) => JSON.parse(stdout).status === 'running').catch(() => null)
    ])
    await rememberWorkspaces(orca.storage, listed.rows, api.canonicalizePath).catch(() => {})
    const rules = {}
    for (const name of Object.keys(connectorFlags)) rules[name] = await projectRule(api, project, connectors[name], label)
    const reduction = await readReduction(api, project?.paths).catch(() => ({ unavailable: true }))
    const profiles = await destinationProfiles(api, project)
    const follow = project?.projectId ? await followedBy(orca.storage, project.projectId) : { claude: false, copilot: false }
    const journal = await readJournal(orca.storage).catch(() => [])
    return { connectors, project, destination, rules, proxy, reduction, profiles, follow, journal }
  }

  function panelState({ connectors, project, destination, rules, proxy, reduction, profiles, follow, journal }) {
    const { destination: _privateDestination, key: _key, ...visibleDestination } = destination
    return {
      proxy, reduction, profiles, journal,
      claude: connectorView(connectors.claude, rules.claude),
      copilot: connectorView(connectors.copilot, rules.copilot),
      project: project ? {
        key: project.key, name: project.name, members: project.members, profile: project.profile,
        blocked: project.blocked, follow, linked: project.projectId !== null
      } : null,
      destination: visibleDestination
    }
  }

  async function setProject(api, project, enabled, flag) {
    if (!project || project.blocked) throw new Error(project?.blocked ?? 'Select a local project first.')
    // The CLI uses these paths for collection. Each registered workspace can live outside the repo root.
    const action = enabled ? 'include' : 'exclude'
    // Every path is tried: one that fails must not leave the rest unchanged without a word.
    let failed = 0
    for (const path of project.paths) {
      try {
        await api.run(['analytics', action, flag, path], project.cwd)
      } catch {
        failed += 1
      }
    }
    if (failed) throw new Error(`CodeMie could not change ${failed} of ${project.paths.length} paths. Review the refreshed settings and try again.`)
  }

  // Switching collection on keeps the project followed even when some paths failed: the follow pass adds
  // the rest later. Switching it off stops following first, so nothing is added back while paths are removed.
  async function changeProject(api, project, enabled, name, flag, follow) {
    if (!enabled && follow) await setFollow(orca.storage, project.projectId, name, false)
    let failure = null
    try {
      await setProject(api, project, enabled, flag)
    } catch (reason) {
      failure = reason
    }
    if (enabled && follow) await setFollow(orca.storage, project.projectId, name, true)
    if (failure) throw failure
  }

  async function apply(api, input) {
    const current = await snapshot(api)
    const { connectors, project, destination, rules, profiles } = current
    if (input?.action === 'grant' || input?.action === 'revoke') {
      if (destination.kind !== 'project' || input.destinationRef !== destination.ref || destination.consent === 'unreadable') {
        throw new Error('The analytics destination or its consent changed. Review it and try again.')
      }
      const identity = await api.requireIdentity(destination.destination)
      const key = { ...identity, project: destination.project }
      if (fingerprint([key.api_identity, key.owner_hash, key.project]) !== destination.ref) {
        throw new Error('The active login changed. Review the analytics destination and try again.')
      }
      if (input.action === 'grant') await api.writeAnswer(key, 'yes')
      else if (!await api.refuseConsent(key)) throw new Error('CodeMie could not finish withdrawing consent. Try again.')
      return
    }
    if (input?.action === 'reduction-global') {
      if (typeof input.on !== 'boolean') throw new Error('Choose whether to hide prompts.')
      try {
        await setGlobalReduction(api, input.on, project?.paths)
      } finally {
        invalidateSessions()
      }
      return
    }
    if (input?.action === 'reduction-project') {
      if (typeof input.on !== 'boolean' || !project || project.key !== input.projectKey || project.blocked) {
        throw new Error(project?.blocked ?? 'The selected project changed. Review it and try again.')
      }
      try {
        await setProjectReduction(api, input.on, project.paths)
      } finally {
        invalidateSessions()
      }
      return
    }
    if (input?.action === 'reconnect-json') {
      if (!connectors.claude?.connected) throw new Error('Connect CodeMie OTLP first.')
      // The same connect `codemie setup` runs after prompts are hidden: it moves the connection to http/json.
      await api.run(['connect', claudeFlag, '--yes'], project?.cwd)
      return
    }

    const name = input?.connector ?? 'claude'
    const flag = connectorFlag(name)
    const connector = connectors[name]
    const rule = rules[name]
    if (!connector) throw new Error('This CodeMie CLI cannot manage that connector. Update it first.')
    if (connector.corrupt) throw new Error('CodeMie found invalid OTLP settings. Fix them before changing collection.')
    if (input?.action === 'connect') {
      // The chosen profile is looked up again: it must still be one of the profiles a connection can use.
      const expected = profiles.find(profile => profile.ref === input.profileRef)
      const validScope = ['user', 'project'].includes(input.scope)
      if (!validScope || connector.connected || !project || project.key !== input.projectKey || !expected) {
        throw new Error('The project, profile or connection changed. Review it and try again.')
      }
      if (input.scope === 'project') {
        if (project.blocked) throw new Error(project.blocked)
        // `connect --scope project` tracks the repository the workspace resolves to, so it must be one of ours.
        const seed = await api.canonicalizePath(api.resolveProjectRoot(project.cwd))
        if (!project.paths.some(path => api.isPathInside(seed, path))) {
          throw new Error('CodeMie resolves this workspace to a repository outside the project. Connect from one of the project’s workspaces.')
        }
      }
      await api.run(['connect', flag, '--scope', input.scope, '--profile', expected.name, '--yes'], project.cwd)
      if (input.scope === 'project') {
        await changeProject(api, project, true, name, flag, Boolean(project.projectId))
      }
      return
    }
    if (!connector.connected || typeof input?.enabled !== 'boolean') throw new Error('Connect CodeMie OTLP first.')
    if (input.action === 'global') {
      await api.run(['analytics', input.enabled ? 'enable' : 'disable', flag], project?.cwd)
      return
    }
    if (input.action === 'project' && project && project.key === input.projectKey) {
      if (rule?.clients || input.clientId !== undefined) {
        const client = rule?.clients?.find(item => item.id === input.clientId)
        if (!client) throw new Error('The Copilot scopes changed. Review the project and try again.')
        if (input.enabled && client.rule.inherited) throw new Error('A parent folder excludes this project.')
        await changeProject(api, project, input.enabled, name, '--' + client.id, Boolean(project.projectId) && client.scope === 'project')
        return
      }
      if (!rule) throw new Error('This connection has no project scope to change. Review its settings in CodeMie.')
      if (input.enabled && rule.inherited) throw new Error('A parent folder already excludes this project. Remove that exclusion in CodeMie first.')
      // Switching a project on also follows it, so its next workspaces are collected; switching it off stops that.
      await changeProject(api, project, input.enabled, name, flag, Boolean(project.projectId) && (!input.enabled || connector.scope === 'project'))
      return
    }
    if (input.action === 'follow' && project && project.key === input.projectKey && project.projectId) {
      if (input.enabled && connector.scope !== 'project' && !rule?.clients?.some(client => client.scope === 'project')) throw new Error('This connection already collects every project, so there is nothing to follow.')
      await setFollow(orca.storage, project.projectId, name, input.enabled)
      return
    }
    throw new Error('The selected project changed. Review it and try again.')
  }

  function serialize(current) {
    const value = panelState(current)
    const profile = value.project?.profile
    if (profile) profile.ref = fingerprint([profile.name, profile.project, profile.environment])
    return value
  }

  // Orca tells the plugin when a workspace appears or goes. A failure here is logged and never raised.
  function listen(name, handler) {
    return orca.events.on(name, payload => exclusive(async () => {
      try {
        const api = await sdk()
        await handler({
          storage: orca.storage, api, label, now: Date.now, sleep, log: message => orca.log(message),
          listWorkspaces: () => listWorkspaces(orca.host)
        }, payload)
      } catch {
        orca.log('Could not handle ' + name + '.')
      }
    }))
  }

  return [
    orca.panels.handle('otlp.read', () => exclusive(async () => serialize(await snapshot(await sdk())))),
    orca.panels.handle('otlp.change', input => {
      if (changing) return { error: 'An analytics change is already in progress.' }
      changing = true
      return exclusive(async () => {
        try {
          const api = await sdk()
          let error = null
          try {
            await apply(api, input)
          } catch (reason) {
            // A failed command carries CodeMie's own output; only a message written here reaches the panel.
            error = isCommandError(reason)
              ? 'CodeMie could not apply the change. Review the refreshed settings or run codemie proxy doctor.'
              : reason.message
          }
          try {
            return { error, value: serialize(await snapshot(api)) }
          } catch {
            return { error: error ?? 'The change was applied, but the settings could not be read again. Refresh to check them.', value: null }
          }
        } finally {
          changing = false
        }
      })
    }),
    listen('workspace.created', onCreated),
    listen('workspace.removed', onRemoved),
    // Events can be missed, so the followed projects are also checked when Orca's context changes (and once
    // when the plugin starts, because a new subscriber gets the current context). Not more than once in a while.
    listen('workspace.changed', ctx => {
      const now = ctx.now()
      if (now - lastReconcile < reconcileEveryMs) return
      lastReconcile = now
      return reconcile(ctx)
    })
  ]
}
