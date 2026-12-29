// The two analytics connectors CodeMie offers, each a vendor flag of `codemie proxy`:
//   claude  → Claude Code, the VS Code Claude Code extension and Claude Desktop (--claude-otlp)
//   copilot → Copilot Chat and Copilot CLI, two connectors acted on together (--copilot-otlp)
// Each is read into one shape, so the view and the actions treat them alike.

export const connectorFlags = { claude: '--claude-otlp', copilot: '--copilot-otlp' }
export const copilotConnectorIds = ['copilot-chat-otlp', 'copilot-cli-otlp']
const knownScopes = ['user', 'global', 'project']

export function connectorFlag(name) {
  if (!Object.hasOwn(connectorFlags, name)) throw new Error('Choose Claude or Copilot.')
  return connectorFlags[name]
}

function fromClaude(status) {
  return {
    connected: status.hooksInstalled, scope: status.scope, enabled: status.enabled,
    trackedProjects: status.trackedProjects, excludedProjects: status.excludedProjects,
    corrupt: status.preferencesCorrupt || status.scope === 'invalid'
  }
}

// Copilot Chat and Copilot CLI are separate connectors with separate settings, and `--copilot-otlp` acts on
// the connected ones together. Shown as one: a project counts as tracked only where every connected one
// tracks it, as excluded where any excludes it, and collection is on only when every connected one is on.
export function combineCopilot(statuses) {
  const corrupt = statuses.some(status => status.preferencesCorrupt || status.scope === 'corrupt')
  const active = statuses.filter(status => status.connected)
  if (!active.length) {
    return { connected: false, scope: 'not-configured', enabled: true, trackedProjects: [], excludedProjects: [], corrupt }
  }
  const scopes = [...new Set(active.map(status => status.scope))]
  const [first, ...rest] = active.map(status => status.trackedProjects)
  return {
    clients: statuses.map((status, index) => ({ ...status, id: copilotConnectorIds[index], corrupt: status.preferencesCorrupt })).filter(client => client.connected),
    connected: true,
    scope: scopes.length === 1 ? scopes[0] : 'mixed',
    enabled: active.every(status => status.enabled),
    trackedProjects: first.filter(path => rest.every(list => list.includes(path))),
    excludedProjects: [...new Set(active.flatMap(status => status.excludedProjects))],
    corrupt
  }
}

// null: this CLI cannot manage that connector.
export async function readConnectors(api) {
  const claude = typeof api.collectClaudeAnalyticsStatus === 'function'
    ? fromClaude(await api.collectClaudeAnalyticsStatus()) : null
  const copilot = typeof api.collectCopilotAnalyticsStatus === 'function'
    ? combineCopilot(await Promise.all(copilotConnectorIds.map(id => api.collectCopilotAnalyticsStatus(id)))) : null
  return { claude, copilot }
}

// How the project is covered by one connector: every path of it collected, some, or none. `inherited`
// means a parent folder is what excludes it. `tracked` tells whether one path is already on the
// connection's own list of tracked projects (what removing a workspace has to clean up).
export async function projectRule(api, project, connector, label) {
  if (project && connector?.scope === 'mixed' && !connector.corrupt) {
    const clients = await Promise.all(connector.clients.map(async client => ({
      id: client.id, trackedProjects: client.trackedProjects.length, enabled: client.enabled, scope: client.scope,
      rule: await projectRule(api, project, client, label)
    })))
    if (clients.some(client => !client.rule)) return null
    const paths = project.paths.map((path, i) => ({
      label: label(path), included: clients.every(client => client.rule.paths[i].included)
    }))
    return { clients, paths, mode: paths.every(p => p.included) ? 'included' : paths.some(p => p.included) ? 'mixed' : 'excluded' }
  }
  if (!project || !connector?.connected || !knownScopes.includes(connector.scope) || connector.corrupt) return null
  const [tracked, excluded] = await Promise.all([
    Promise.all(connector.trackedProjects.map(api.canonicalizePath)),
    Promise.all(connector.excludedProjects.map(api.canonicalizePath))
  ])
  const covers = (path, roots) => roots.some(root => api.isPathInside(path, root))
  const counts = project.paths.map(path => !covers(path, excluded) && (connector.scope !== 'project' || covers(path, tracked)))
  const inherited = excluded.some(parent => project.paths.some(path => api.isPathInside(path, parent)) &&
    !project.paths.some(path => api.isPathInside(parent, path) && api.isPathInside(path, parent)))
  return {
    mode: counts.every(Boolean) ? 'included' : counts.some(Boolean) ? 'mixed' : 'excluded', inherited,
    paths: project.paths.map((path, index) => ({ label: label(path), included: counts[index] }))
  }
}

export function connectorView(connector, rule) {
  if (!connector) return null
  return {
    connected: connector.connected, enabled: connector.enabled, scope: connector.scope,
    trackedProjects: connector.trackedProjects.length, invalid: connector.corrupt, rule
  }
}
