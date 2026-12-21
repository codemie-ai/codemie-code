import {
  atom, read, set, plugin, Badge, Box, Button, Callout, Collapsible, EmptyState, Row, Select, Separator, Stack, Switch, Text
} from 'orca'

import { RefreshButton } from './refresh-button.jsx'

const state = atom(null)
const busy = atom(false)
const error = atom(null)
const confirmation = atom(null)
const chosen = atom(null)
// Remembered between sessions. Sections start collapsed; a stored value that is not what we expect is ignored.
const level = atom('analytics.level', 'global', { persist: 'plugin' })
const sectionOpen = {
  claude: atom('analytics.open.claude', false, { persist: 'plugin' }),
  copilot: atom('analytics.open.copilot', false, { persist: 'plugin' })
}
let latestRead = 0

const connectors = [
  { name: 'claude', title: 'Claude', detail: 'Claude Code, the VS Code extension and Claude Desktop' },
  { name: 'copilot', title: 'Copilot', detail: 'Copilot Chat and Copilot CLI' }
]

export async function refreshOtlp(signal) {
  const request = ++latestRead
  set(error, null)
  try {
    const value = await plugin.request('otlp.read', undefined, { signal })
    if (request === latestRead && !signal?.aborted) set(state, value)
  } catch {
    if (request === latestRead && !signal?.aborted) {
      set(state, null)
      set(error, 'Could not read the CodeMie analytics settings.')
    }
  }
}

export function resetOtlpContext(signal) {
  latestRead++
  set(confirmation, null)
  set(state, null)
  if (!read(busy)) void refreshOtlp(signal)
}

export function backgroundOtlpProfile() {
  const destination = read(state)?.destination
  return destination?.kind === 'project' ? destination.profile : null
}

async function change(input, signal) {
  if (read(busy)) return
  const request = ++latestRead
  set(confirmation, null)
  set(error, null)
  set(busy, true)
  try {
    const result = await plugin.request('otlp.change', input, { signal, timeoutMs: 120_000 })
    if (signal?.aborted) return
    if (request !== latestRead) {
      await refreshOtlp(signal)
      return
    }
    set(error, result.error ?? null)
    if (result.value) set(state, result.value)
  } catch {
    if (!signal?.aborted) set(error, 'Could not apply the analytics change. Refresh to check the current status.')
  } finally {
    if (!signal?.aborted) set(busy, false)
  }
}

const consentLabels = {
  yes: 'Tracked', no: 'Not tracked (consent revoked)', none: 'Not tracked until you answer',
  legacy: 'Tracked (earlier agreement)', unreadable: 'Unavailable'
}

function Confirm({ action, signal }) {
  return <Callout title={action.title}>
    <Stack gap="xs">
      <Text size="xs">{action.description}</Text>
      <Row gap="xs" wrap>
        <Button size="xs" variant="solid" onPress={() => change(action.input, signal)}>{action.button}</Button>
        <Button size="xs" variant="ghost" onPress={() => set(confirmation, null)}>Cancel</Button>
      </Row>
    </Stack>
  </Callout>
}

function requestConnect(connector, project, scope, destination, profile) {
  const replaces = destination.kind === 'project' &&
    (destination.project !== profile.project || destination.environment !== profile.environment || destination.profile !== profile.name)
  const count = `${project.members} ${project.members === 1 ? 'workspace' : 'workspaces'}`
  set(confirmation, {
    title: scope === 'project' ? `Connect ${connector.title} for this project` : `Connect ${connector.title} globally`,
    description: `Send ${connector.title} analytics through CodeMie OTLP to ${profile.project} at ${profile.environment} using ${profile.name}. ` +
      (scope === 'project'
        ? `Connect the ${count} of ${project.name} now, and add its new workspaces automatically.`
        : 'Connect all folders on this machine.') +
      (replaces ? ` This replaces the existing background destination ${destination.project} at ${destination.environment}.` : ''),
    button: 'Connect',
    input: { action: 'connect', connector: connector.name, scope, projectKey: project.key, profileRef: profile.ref }
  })
}

function requestConsent(destination, allowed) {
  set(confirmation, {
    title: allowed ? 'Withdraw consent for personal subscriptions' : 'Allow analytics from personal Claude subscriptions',
    description: allowed
      ? `Withdraw consent for ${destination.project} at ${destination.environment} (${destination.owner}). CodeMie stops publication and may remove queued data covered by this consent.`
      : `Allow all folders sending to ${destination.project} at ${destination.environment} (${destination.owner}). Project admins can see prompts, tool inputs and outputs, and transcripts covered by the consent.`,
    button: allowed ? 'Withdraw consent' : 'Allow personal subscriptions',
    input: { action: allowed ? 'revoke' : 'grant', destinationRef: destination.ref }
  })
}

function requestShowPrompts(scope, project) {
  const everywhere = scope === 'global'
  const what = everywhere ? 'New analytics from every project' : `New analytics from ${project.name}`
  set(confirmation, {
    title: everywhere ? 'Stop hiding prompts for all projects' : `Stop hiding prompts for ${project.name}`,
    description: `${what} will include prompt text, file paths, tool input and output and branch names. ` +
      'Data already collected is not rewritten.' +
      (everywhere ? ' Projects that hide prompts on their own keep doing so.'
        : ' The setting is removed from the repository configs; commit that change only if your team agrees.'),
    button: 'Show prompts',
    input: everywhere ? { action: 'reduction-global', on: false } : { action: 'reduction-project', on: false, projectKey: project.key }
  })
}

function Destination({ destination, proxy }) {
  if (destination.kind === 'local') return <Text size="xs" muted>Destination: local folder. Sessions stay on this machine.</Text>
  if (destination.kind !== 'project') return <Text size="xs" muted>Destination: {destination.kind === 'none' ? 'not set' : 'unavailable'}</Text>
  return <Stack gap="xs">
    <Text size="xs" weight="semibold">Destination</Text>
    <Text size="xs">{destination.project} · {destination.environment}</Text>
    <Text size="xs" muted>{[destination.profile, destination.owner].filter(Boolean).join(' · ')}</Text>
    {proxy === false && <Text size="xs" muted>CodeMie proxy is stopped.</Text>}
  </Stack>
}

function reductionMode(reduction) {
  if (!reduction || reduction.unavailable) return null
  if (reduction.global === 'on' || reduction.global === 'unreadable') return 'all'
  return reduction.project?.mode ?? 'off'
}

function MachineReduction({ data, disabled, signal }) {
  const reduction = data.reduction
  if (!reduction) return <Text size="xs" muted>Hiding prompts needs a newer CodeMie CLI.</Text>
  if (reduction.unavailable) return <Text size="xs" muted>Prompt settings are unavailable. Refresh to try again.</Text>
  const others = Array.isArray(reduction.others) ? reduction.others : []
  return <Stack gap="xs">
    <Switch label="Hide prompts in analytics" checked={reduction.global === 'on' || reduction.global === 'unreadable'}
      disabled={disabled || reduction.global === 'unreadable'}
      onChange={enabled => enabled ? change({ action: 'reduction-global', on: true }, signal) : requestShowPrompts('global')} />
    {reduction.global === 'unreadable' && <Text size="xs">The global CodeMie config cannot be read, so prompts are treated as hidden. Fix or move the file.</Text>}
    {reduction.global !== 'on' && others.length > 0 && <Text size="xs">Also hidden for: {others.join(', ')}</Text>}
    {reduction.others === 'unreadable' && <Text size="xs">The list of projects that hide prompts cannot be read, so they stay hidden.</Text>}
  </Stack>
}

function ProjectReduction({ data, project, disabled, signal }) {
  const reduction = data.reduction
  if (!reduction || reduction.unavailable) return null
  const state = reduction.project
  if (!state) return <Text size="xs" muted>Hiding prompts is set per repository, and this project has none. Use the global setting.</Text>
  const all = reduction.global === 'on' || reduction.global === 'unreadable'
  const repositories = `${state.repositories} ${state.repositories === 1 ? 'repository' : 'repositories'}`
  return <Stack gap="xs">
    {state.mode === 'mixed' && !all ? <>
      <Text size="xs">Prompts are hidden in some repositories of this project.</Text>
      <Row gap="xs" wrap>
        <Button size="xs" disabled={disabled} onPress={() => change({ action: 'reduction-project', on: true, projectKey: project.key }, signal)}>Hide in the whole project</Button>
        <Button size="xs" disabled={disabled} onPress={() => requestShowPrompts('project', project)}>Show in the whole project</Button>
      </Row>
    </> : <Switch label="Hide prompts for this project" checked={all || state.mode === 'on' || state.mode === 'unreadable'}
      disabled={disabled || all || state.mode === 'unreadable'}
      onChange={enabled => enabled
        ? change({ action: 'reduction-project', on: true, projectKey: project.key }, signal) : requestShowPrompts('project', project)} />}
    {all && <Text size="xs" muted>Prompts are hidden for all projects.</Text>}
    {!all && state.mode === 'on' && <Text size="xs" muted>Saved in .codemie/codemie-cli.config.json of {repositories}. Commit it to apply it for your team; teammates need CodeMie CLI 0.17.6 or later. A new worktree has it only if the file is committed.</Text>}
  </Stack>
}

function ProtobufWarning({ data, disabled, signal }) {
  const hidden = reductionMode(data.reduction)
  if (!data.reduction?.protobuf || !data.claude?.connected || !hidden || hidden === 'off') return null
  return <Callout tone="warning" title="Some Claude analytics are skipped">
    <Stack gap="xs">
      <Text size="xs">Claude Code sends native analytics in a format CodeMie cannot filter (http/protobuf), so those records are skipped while prompts are hidden.</Text>
      <Row><Button size="xs" disabled={disabled} onPress={() => change({ action: 'reconnect-json' }, signal)}>Switch to http/json</Button></Row>
    </Stack>
  </Callout>
}

function scopeText(view) {
  if (view.scope === 'user' || view.scope === 'global') return 'Connected for all projects.'
  if (view.scope === 'project') return `Connected for ${view.trackedProjects} selected ${view.trackedProjects === 1 ? 'project' : 'projects'}.`
  if (view.scope === 'mixed') return 'Chat and CLI are connected differently. Reconnect them in CodeMie to align them.'
  return 'Connected.'
}

function sectionSummary(view, active) {
  if (!view) return 'Not available'
  if (view.invalid) return 'Settings are invalid'
  if (!view.connected) return 'Not connected'
  if (active === 'project') {
    if (!view.rule) return view.enabled ? 'Collection on' : 'Collection paused'
    const mode = { included: 'Project included', excluded: 'Project excluded', mixed: 'Project partly included' }[view.rule.mode]
    return view.enabled ? mode : `${mode} · collection paused`
  }
  return view.enabled ? 'Collection on' : 'Collection paused'
}

// The profile a new connection reports with: the one picked here, else the destination already saved (so
// connecting does not replace it), else the workspace's own profile, else the first one that can.
function chosenProfile(data) {
  const list = data.profiles ?? []
  const saved = data.destination?.kind === 'project'
    ? list.find(profile => profile.name === data.destination.profile && profile.project === data.destination.project) : null
  return list.find(profile => profile.ref === read(chosen)) ?? saved ?? list.find(profile => profile.current) ?? list[0] ?? null
}

const profileLabel = profile => `${profile.name} · ${profile.project} at ${profile.environment}`

function DestinationPicker({ data, disabled }) {
  const needsConnect = ['claude', 'copilot'].some(name => data[name] && !data[name].connected && !data[name].invalid)
  if (!data.project || !needsConnect) return null
  const list = data.profiles ?? []
  if (!list.length) {
    return <Text size="xs" muted>No CodeMie SSO profile with a project was found. Create one in Profiles to connect.</Text>
  }
  const profile = chosenProfile(data)
  if (list.length === 1) return <Text size="xs" muted>New connections report to {profileLabel(profile)}.</Text>
  return <Stack gap="xs">
    <Select label="Report new connections to" value={profile.ref} disabled={disabled}
      options={list.map(item => ({ label: `${profileLabel(item)}${item.current ? ' (this workspace)' : ''}`, value: item.ref }))}
      onChange={ref => set(chosen, ref)} />
    {data.destination?.kind === 'project' && (data.destination.project !== profile.project || data.destination.environment !== profile.environment) &&
      <Text size="xs" muted>This replaces the saved destination {data.destination.project} at {data.destination.environment}.</Text>}
  </Stack>
}

function GlobalSection({ connector, data, busyNow, signal }) {
  const view = data[connector.name]
  const project = data.project
  const profile = chosenProfile(data)
  const canConnect = Boolean(project && profile)
  const destination = data.destination
  if (!view) return <Text size="xs" muted>This CodeMie CLI cannot manage this connector. Update it first.</Text>
  return <Stack gap="xs">
    {view.invalid && <Text size="xs">CodeMie found invalid settings for this connector. Fix them before changing collection.</Text>}
    {view.connected ? <>
      <Switch label="Collection" checked={view.enabled} disabled={busyNow || view.invalid}
        onChange={enabled => change({ action: 'global', connector: connector.name, enabled })} />
      <Text size="xs" muted>{scopeText(view)}</Text>
    </> : <>
      <Text size="xs" muted>{canConnect ? 'Collect every project on this machine. To collect only one project, connect it on the Project level.'
        : !project ? 'Select a workspace of an Orca project to connect.' : 'Create a CodeMie SSO profile with a project in Profiles to connect.'}</Text>
      <Row gap="xs" wrap>
        <Button size="xs" disabled={!canConnect || busyNow || view.invalid}
          onPress={() => requestConnect(connector, project, 'user', destination, profile)}>Connect globally</Button>
      </Row>
    </>}
    {connector.name === 'claude' && destination.kind === 'project' && <PersonalSessions destination={destination} disabled={busyNow} />}
    {connector.name === 'claude' && <ProtobufWarning data={data} disabled={busyNow} signal={signal} />}
  </Stack>
}

function PersonalSessions({ destination, disabled }) {
  const allowed = destination.consent === 'yes' || destination.consent === 'legacy'
  return <Stack gap="xs">
    <Row justify="between" align="center" gap="xs" wrap>
      <Text size="xs">Personal Claude subscriptions</Text>
      <Badge tone={allowed ? 'success' : 'neutral'}>{consentLabels[destination.consent] ?? 'Unavailable'}</Badge>
    </Row>
    <Row>
      <Button size="xs" disabled={disabled || destination.consent === 'unreadable'}
        onPress={() => requestConsent(destination, allowed)}>{allowed ? 'Withdraw consent' : 'Grant consent'}</Button>
    </Row>
  </Stack>
}

const workspaceWarning = 'New workspaces outside excluded folders will still be collected. Exclude them separately.'

function ProjectSection({ connector, data, busyNow, signal }) {
  const view = data[connector.name]
  const project = data.project
  const profile = chosenProfile(data)
  const canConnect = Boolean(profile)
  if (!view) return <Text size="xs" muted>This CodeMie CLI cannot manage this connector. Update it first.</Text>
  if (view.invalid) return <Text size="xs">CodeMie found invalid settings for this connector. Fix them before changing collection.</Text>
  if (!view.connected) {
    return <Stack gap="xs">
      <Text size="xs" muted>{canConnect ? 'Not connected.' : 'Not connected. Create a CodeMie SSO profile with a project in Profiles to connect.'}</Text>
      <Row>
        <Button size="xs" disabled={!canConnect || busyNow || Boolean(project.blocked)}
          onPress={() => requestConnect(connector, project, 'project', data.destination, profile)}>Connect this project</Button>
      </Row>
    </Stack>
  }
  const rule = view.rule
  if (!rule) return <Text size="xs" muted>{scopeText(view)} Project collection cannot be changed here.</Text>
  const blocked = busyNow || Boolean(project.blocked)
  if (rule.clients) return <Stack gap="xs">
    {rule.clients.map(client => <Stack key={client.id} gap="xs">
      <Text size="xs">{client.id === 'copilot-chat-otlp' ? 'Copilot Chat' : 'Copilot CLI'} · {scopeText(client)}</Text>
      {client.rule.paths.map(entry => <Row key={entry.label} justify="between" gap="xs" wrap>
        <Text size="xs" muted>{entry.label}</Text>
        <Badge>{!client.enabled ? 'Paused' : entry.included ? 'Collected' : 'Excluded'}</Badge>
      </Row>)}
      <Row gap="xs" wrap>
        {[true, false].map(enabled => <Button key={String(enabled)} size="xs"
          disabled={blocked || (enabled && client.rule.inherited) || client.rule.mode === (enabled ? 'included' : 'excluded')}
          onPress={() => change({ action: 'project', connector: connector.name, clientId: client.id, enabled, projectKey: project.key }, signal)}>
          {client.scope === 'project'
            ? (enabled ? 'Include project' : 'Exclude project')
            : (enabled ? 'Include current workspaces' : 'Exclude current workspaces')}
        </Button>)}
      </Row>
      {client.scope !== 'project' && <Text size="xs">{workspaceWarning}</Text>}
      {client.rule.inherited && <Text size="xs" muted>Excluded by a parent folder in CodeMie settings.</Text>}
      {project.linked && client.scope === 'project' && <Switch label="Add new workspaces automatically"
        checked={project.follow?.[connector.name] === true} disabled={blocked}
        onChange={enabled => change({ action: 'follow', connector: connector.name, enabled, projectKey: project.key }, signal)} />}
    </Stack>)}
  </Stack>
  const perProject = view.scope === 'project'
  const follows = project.follow?.[connector.name] === true
  return <Stack gap="xs">
    {rule.mode === 'mixed' ? <Stack gap="xs">
      <Text size="xs">Some workspaces are collected and others are not.</Text>
      {rule.paths.map(entry => <Row key={entry.label} justify="between" gap="xs" wrap>
        <Text size="xs" muted>{entry.label}</Text>
        <Badge tone={entry.included ? 'success' : 'neutral'}>{entry.included ? 'Collected' : 'Excluded'}</Badge>
      </Row>)}
      <Row gap="xs" wrap>
        <Button size="xs" disabled={blocked || rule.inherited}
          onPress={() => change({ action: 'project', connector: connector.name, enabled: true, projectKey: project.key }, signal)}>{perProject ? 'Include the whole project' : 'Include current workspaces'}</Button>
        <Button size="xs" disabled={blocked}
          onPress={() => change({ action: 'project', connector: connector.name, enabled: false, projectKey: project.key }, signal)}>{perProject ? 'Exclude the whole project' : 'Exclude current workspaces'}</Button>
      </Row>
    </Stack> : <Switch label={perProject ? 'Collect for this project' : 'Collect for current workspaces'} checked={rule.mode === 'included'} disabled={blocked || rule.inherited}
      onChange={enabled => change({ action: 'project', connector: connector.name, enabled, projectKey: project.key }, signal)} />}
    {rule.inherited && <Text size="xs" muted>Excluded by a parent folder in CodeMie settings.</Text>}
    {project.linked && perProject && <Switch label="Add new workspaces automatically" checked={follows}
      disabled={blocked || rule.mode === 'excluded'}
      onChange={enabled => change({ action: 'follow', connector: connector.name, enabled, projectKey: project.key }, signal)} />}
    {!perProject && <Text size="xs">{workspaceWarning}</Text>}
    {perProject && !follows && rule.mode !== 'excluded' && <Text size="xs" muted>New workspaces of this project are not collected until you include them.</Text>}
    {!view.enabled && <Text size="xs" muted>Collection is paused for the whole machine.</Text>}
  </Stack>
}

function differences(data) {
  const list = []
  const project = data.project
  for (const connector of connectors) {
    const view = data[connector.name]
    const rule = view?.rule
    if (!view?.connected || !rule) continue
    if (rule.mode === 'excluded' && view.enabled) list.push(`${connector.title}: this project is not collected while collection is on for the machine.`)
    else if (rule.mode === 'included' && !view.enabled) list.push(`${connector.title}: this project is included, but collection is paused for the machine.`)
    else if (rule.mode === 'mixed') list.push(`${connector.title}: some workspaces are collected and others are not.`)
  }
  const reduction = data.reduction
  if (reduction && !reduction.unavailable && reduction.project) {
    const mode = reduction.project.mode
    if (reduction.global === 'off' && mode === 'on') list.push('Prompts are hidden for this project only.')
    else if (reduction.global === 'off' && mode === 'mixed') list.push('Prompts are hidden in some repositories of this project only.')
    else if (mode === 'unreadable') list.push('A config file of this project cannot be read, so prompts stay hidden.')
  }
  const destination = data.destination
  const profile = project?.profile
  if (destination?.kind === 'project' && profile?.project &&
    (destination.project !== profile.project || destination.environment !== profile.environment)) {
    list.push(`Sessions started outside CodeMie go to ${destination.project}. Launches with this workspace's profile (${profile.name}) go to ${profile.project}.`)
  }
  return list
}

const journalText = {
  added: 'Added', removed: 'Removed', kept: 'Kept', failed: 'Could not change', skipped: 'Skipped'
}

function Journal({ entries }) {
  if (!entries?.length) return null
  const dates = new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'short' })
  return <Stack gap="xs">
    <Separator />
    <Text size="xs" weight="semibold">Automatic changes</Text>
    {entries.slice().reverse().map(entry => <Text key={`${entry.at}${entry.connector}${entry.label}`} size="xs" muted>
      {dates.format(new Date(entry.at))} · {journalText[entry.kind] ?? entry.kind} {entry.label} ({entry.connector === 'copilot' ? 'Copilot' : 'Claude'}){entry.detail ? ` · ${entry.detail}` : ''}
    </Text>)}
  </Stack>
}

function Segmented({ value, disabled }) {  // value: 'project' | 'global'
  return <Box columns={2} height={26} grow border radius="md" background="card" scroll="x">
    {[{ value: 'project', label: 'Project' }, { value: 'global', label: 'Global' }].map(item => <Box key={item.value}
      align="stretch" background={value === item.value ? 'muted' : 'none'}>
      <Button size="xs" variant="ghost" disabled={disabled}
        onPress={() => {
          if (value === item.value) return
          set(level, item.value)
          set(confirmation, null)
        }}>{item.label}</Button>
    </Box>)}
  </Box>
}

export function Analytics({ signal }) {
  const data = read(state)
  const pending = read(busy)
  const failure = read(error)
  const confirm = read(confirmation)
  // 'project' is what an earlier version stored for this level.
  // 'workspace' is what an earlier version stored for this level.
  const active = ['workspace', 'project'].includes(read(level)) ? 'project' : 'global'
  const busyNow = pending || Boolean(confirm)
  const project = data?.project

  return <Stack gap="sm">
    <Box direction="row" gap="xs" shrink={false} align="center">
      <Segmented value={active} disabled={pending} />
      <RefreshButton label="Refresh analytics settings" busyLabel={pending && 'Applying analytics settings'}
        disabled={Boolean(confirm)} onPress={() => refreshOtlp(signal)} />
    </Box>
    {confirm && <Confirm action={confirm} signal={signal} />}
    {failure && <Callout tone="warning" title={failure} />}
    {!data && !failure && <Text size="xs" muted>Reading settings</Text>}
    {data && active === 'project' && !project && <EmptyState title="Select a workspace in Orca"
      description="Project settings follow the project of the workspace you have open." />}
    {data && (active === 'global' || project) && <>
      {active === 'project' && <Stack gap="xs">
        <Text size="xs" weight="semibold">{project.name}</Text>
        <Text size="xs" muted>{project.profile ? `Profile: ${project.profile.name} · ${project.profile.source}` : 'No profile resolved for this workspace'}</Text>
        {project.blocked && <Text size="xs" muted>{project.blocked}</Text>}
        {!project.blocked && <Text size="xs" muted>{`Applies to the ${project.members} ${project.members === 1 ? 'workspace' : 'workspaces'} of this project.`}</Text>}
      </Stack>}
      {active === 'global'
        ? <>
          <Destination destination={data.destination} proxy={data.proxy} />
          <DestinationPicker data={data} disabled={busyNow} />
          <MachineReduction data={data} disabled={busyNow} signal={signal} />
        </>
        : <>
          <DestinationPicker data={data} disabled={busyNow} />
          {!project.blocked && <ProjectReduction data={data} project={project} disabled={busyNow} signal={signal} />}
        </>}
      <Separator />
      {connectors.map(connector => <Collapsible key={connector.name} title={connector.title}
        description={sectionSummary(data[connector.name], active)}
        open={read(sectionOpen[connector.name]) === true} onChange={open => set(sectionOpen[connector.name], open)}>
        <Stack gap="xs">
          <Text size="xs" muted>{connector.detail}</Text>
          {active === 'global'
            ? <GlobalSection connector={connector} data={data} busyNow={busyNow} signal={signal} />
            : <ProjectSection connector={connector} data={data} busyNow={busyNow} signal={signal} />}
        </Stack>
      </Collapsible>)}
      {active === 'project' && <Stack gap="xs">
        <Separator />
        <Text size="xs" weight="semibold">Differences from the machine settings</Text>
        {differences(data).length ? differences(data).map(note => <Text key={note} size="xs">{note}</Text>)
          : <Text size="xs" muted>None. This project follows the machine settings.</Text>}
      </Stack>}
      {active === 'project' && <Journal entries={data.journal} />}
    </>}
  </Stack>
}
