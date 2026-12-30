import {
  atom, read, set, plugin, Badge, Button, Callout, EmptyState, IconButton, Input,
  List, ListItem, Row, Select, Separator, Stack, Text
} from 'orca'

import { RefreshButton } from './refresh-button.jsx'

const state = atom(null)
const busy = atom(null)
const error = atom(null)
const draft = atom(null)
const projectNames = atom([])
const catalog = atom(null)
const expandedProfile = atom(null)

async function request(name, input, timeoutMs) {
  const result = await plugin.request(name, input, { timeoutMs })
  if (!result?.ok) throw new Error(result?.error || 'CodeMie could not complete this action.')
  return result.value
}

async function act(label, operation, showError = true) {
  if (read(busy)) return
  set(busy, label)
  set(error, null)
  try {
    await operation()
  } catch (reason) {
    if (showError) set(error, reason instanceof Error ? reason.message : 'CodeMie could not complete this action.')
  } finally {
    set(busy, null)
  }
}

export function refreshProfiles(manual = false) {
  return act('Checking sign-in', async () => {
    set(state, await request('profiles.read', { manual }))
  }, manual)
}

function signIn() {
  const environment = read(state)?.activeEnvironment
  return act('Waiting for browser sign-in', async () => {
    const next = await request('profiles.login', { environment }, 120_000)
    set(state, next)
    if (!next.signedIn) set(error, 'Could not verify the new sign-in.')
  })
}

function updateDraft(patch) {
  set(draft, { ...read(draft), ...patch })
}

function environmentInput(current) {
  return { environment: current.environment, name: current.name, edit: current.edit }
}

async function loadProjectCatalog(project, original) {
  set(catalog, null)
  updateDraft({ project, model: '', integration: '' })
  const available = await request('profiles.catalog', { ...environmentInput(read(draft)), project }, 45_000)
  set(catalog, available)
  const model = available.models.includes(original?.model) ? original.model : ''
  const integration = available.integrations.some(item => item.id === original?.integration)
    ? original.integration : available.integrations.length === 1 ? available.integrations[0].id : ''
  updateDraft({ model, integration })
}

function openEditor(profile) {
  set(error, null)
  set(projectNames, [])
  set(catalog, null)
  set(draft, {
    mode: 'edit', kind: profile ? 'sso' : null, step: profile ? 'environment' : 'type',
    name: profile?.name ?? '', edit: Boolean(profile),
    environment: profile?.environment ?? '', customEnvironment: !profile,
    needsSignIn: false, project: '', model: '', integration: '', claude: null, analytics: false
  })
}

export function startNewProfile() {
  openEditor()
}

function changeEnvironment(environment, customEnvironment) {
  updateDraft({ environment, customEnvironment, needsSignIn: false, project: '', model: '', integration: '' })
  set(projectNames, [])
  set(catalog, null)
}

function continueSetup(connect = false) {
  return act(connect ? 'Waiting for browser sign-in' : 'Checking environment', async () => {
    const current = read(draft)
    const result = await request(connect ? 'profiles.connect' : 'profiles.environment',
      environmentInput(current), connect ? 120_000 : 15_000)
    updateDraft({ environment: result.environment, needsSignIn: !result.signedIn })
    if (!result.signedIn) return

    set(projectNames, result.projects)
    if (current.kind === 'subscription') {
      updateDraft({ step: 'analytics-project', project: result.projects.length === 1 ? result.projects[0] : '' })
      return
    }
    updateDraft({ step: 'project' })
    const saved = read(state)?.profiles.find(profile => profile.name === current.name && profile.environment === result.environment)
    const project = [current.project, saved?.project].find(item => result.projects.includes(item))
      ?? (result.projects.length === 1 ? result.projects[0] : '')
    if (project) await loadProjectCatalog(project, saved?.project === project ? saved : null)
  })
}

function chooseProject(project) {
  const current = read(draft)
  const saved = read(state)?.profiles.find(profile =>
    profile.name === current.name && profile.environment === current.environment && profile.project === project)
  return act('Loading project models', () => loadProjectCatalog(project, saved))
}

function chooseKind(kind) {
  updateDraft({ kind, step: kind === 'sso' ? 'environment' : 'claude' })
  if (kind === 'subscription') return checkClaude()
}

function checkClaude() {
  return act('Checking Claude sign-in', async () => {
    updateDraft({ claude: await request('profiles.claude.status', {}, 15_000) })
  })
}

function claudeSignIn() {
  return act('Waiting for Claude sign-in', async () => {
    const claude = await request('profiles.claude.login', {}, 310_000)
    if (read(draft)) updateDraft({ claude })
    else set(state, await request('profiles.read', {}))
  })
}

function cancelClaudeSignIn() {
  return request('profiles.claude.cancel', {}, 5_000).catch(() => {})
}

function saveSubscription() {
  return act('Saving profile', async () => {
    const current = read(draft)
    const input = { name: current.name, ...(current.analytics ? { environment: current.environment, project: current.project } : {}) }
    set(state, await request('profiles.saveSubscription', input, 55_000))
    set(draft, null)
  })
}

function save() {
  return act('Saving profile', async () => {
    set(state, await request('profiles.save', read(draft), 55_000))
    set(draft, null)
  })
}

function manage(action, name, extra = {}) {
  return act(action === 'activate' ? 'Switching profile' : 'Saving profile changes', async () => {
    set(state, await request('profiles.manage', { action, name, ...extra }))
    set(draft, null)
    set(expandedProfile, null)
  })
}

function ActionButtons({ current, pending }) {
  if (current.mode === 'delete') {
    return <Stack gap="sm">
      <Text size="xs">Delete the global profile {current.name}?</Text>
      <Row wrap>
        <Button size="xs" tone="danger" disabled={pending} onPress={() => manage('delete', current.name, { confirmName: current.name })}>Delete profile</Button>
        <Button size="xs" variant="ghost" disabled={pending} onPress={() => set(draft, null)}>Cancel</Button>
      </Row>
    </Stack>
  }
  return <Stack gap="sm">
    <Input label="New profile name" value={current.newName} disabled={pending} onChange={newName => updateDraft({ newName })} />
    <Row wrap>
      <Button size="xs" disabled={pending || !current.newName.trim()} onPress={() => manage('rename', current.name, { newName: current.newName })}>Rename</Button>
      <Button size="xs" variant="ghost" disabled={pending} onPress={() => set(draft, null)}>Cancel</Button>
    </Row>
  </Stack>
}

function SubscriptionStep({ current, pending }) {
  const claude = current.claude
  const waiting = read(busy) === 'Waiting for Claude sign-in'
  return <Stack gap="sm">
    {!claude && !pending && <Button size="xs" variant="outline" onPress={checkClaude}>Check Claude sign-in</Button>}
    {claude && !claude.installed && <>
      <Text size="xs">Claude Code is not installed. Run <Text size="xs" weight="semibold">codemie install claude</Text>, then check again.</Text>
      <Button size="xs" variant="outline" disabled={pending} onPress={checkClaude}>Check again</Button>
    </>}
    {claude?.installed && !claude.loggedIn && <>
      <Text size="xs">Sign in with your Anthropic account. The browser opens, and no key is stored in CodeMie.</Text>
      <Row wrap>
        <Button size="xs" disabled={pending} onPress={claudeSignIn}>Sign in with Claude</Button>
        {waiting && <Button size="xs" variant="ghost" onPress={cancelClaudeSignIn}>Cancel sign-in</Button>}
      </Row>
    </>}
    {claude?.loggedIn && <>
      <Text size="xs" tone="success">Claude signed in</Text>
      <Input label="Profile name" value={current.name} disabled={pending} onChange={name => updateDraft({ name })} />
      <Select label="CodeMie analytics" value={current.analytics ? 'sync' : 'off'} disabled={pending}
        options={[{ label: 'Off', value: 'off' }, { label: 'Sync to a CodeMie project', value: 'sync' }]}
        onChange={value => updateDraft({ analytics: value === 'sync' })} />
      <Row wrap>
        {current.analytics
          ? <Button size="xs" disabled={pending || !current.name.trim()}
            onPress={() => updateDraft({ step: 'environment', needsSignIn: false })}>Continue</Button>
          : <Button size="xs" disabled={pending || !current.name.trim()} onPress={saveSubscription}>Save profile</Button>}
        <Button size="xs" variant="ghost" disabled={pending} onPress={() => updateDraft({ step: 'type', claude: null })}>Back</Button>
        <Button size="xs" variant="ghost" disabled={pending} onPress={() => set(draft, null)}>Cancel</Button>
      </Row>
    </>}
    {!claude?.loggedIn && <Row wrap>
      <Button size="xs" variant="ghost" disabled={pending} onPress={() => updateDraft({ step: 'type', claude: null })}>Back</Button>
      <Button size="xs" variant="ghost" disabled={pending} onPress={() => set(draft, null)}>Cancel</Button>
    </Row>}
  </Stack>
}

function ProfileEditor({ current, pending }) {
  const knownEnvironments = [...new Set((read(state)?.profiles ?? [])
    .map(profile => profile.environment).filter(Boolean))].sort()
  const available = read(catalog)
  return <Stack gap="sm">
    <Separator />
    <Text size="xs" weight="semibold">{current.edit ? 'Edit profile' : 'Create a profile'}</Text>
    {current.step === 'type' ? <>
      <Text muted size="xs">Choose how this profile signs in.</Text>
      <Row wrap>
        <Button size="xs" disabled={pending} onPress={() => chooseKind('sso')}>CodeMie SSO</Button>
        <Button size="xs" disabled={pending} onPress={() => chooseKind('subscription')}>Anthropic subscription</Button>
        <Button size="xs" variant="ghost" disabled={pending} onPress={() => set(draft, null)}>Cancel</Button>
      </Row>
    </> : current.step === 'claude' ? <SubscriptionStep current={current} pending={pending} />
    : current.step === 'analytics-project' ? <>
      <Text muted size="xs">CodeMie environment: {current.environment}</Text>
      <Select label="Project" placeholder="Choose a project" value={current.project} disabled={pending}
        options={read(projectNames).map(name => ({ label: name, value: name }))} onChange={project => updateDraft({ project })} />
      {!read(projectNames).length && <Text muted size="xs">No projects are available in this environment.</Text>}
      <Row wrap>
        <Button size="xs" disabled={pending || !current.project} onPress={saveSubscription}>Save profile</Button>
        <Button size="xs" variant="ghost" disabled={pending} onPress={() => updateDraft({ step: 'environment', needsSignIn: false })}>Back</Button>
        <Button size="xs" variant="ghost" disabled={pending} onPress={() => set(draft, null)}>Cancel</Button>
      </Row>
    </> : current.step === 'environment' ? <>
      {knownEnvironments.length > 0 && <Select label="Environment" value={current.customEnvironment ? 'custom' : current.environment}
        disabled={pending}
        options={[...knownEnvironments.map(url => ({ label: url, value: url })), { label: 'Enter another URL', value: 'custom' }]}
        onChange={value => changeEnvironment(value === 'custom' ? '' : value, value === 'custom')} />}
      {(current.customEnvironment || !knownEnvironments.length) && <Input label="Environment URL" value={current.environment}
        placeholder="https://codemie.example.com" disabled={pending}
        onChange={value => changeEnvironment(value, true)} />}
      <Row wrap>
        <Button size="xs" disabled={pending || !current.environment.trim()} onPress={() => continueSetup(current.needsSignIn)}>
          {current.needsSignIn ? 'Sign in with SSO' : 'Continue'}
        </Button>
        <Button size="xs" variant="ghost" disabled={pending}
          onPress={() => current.kind === 'subscription' ? updateDraft({ step: 'claude', needsSignIn: false }) : set(draft, null)}>
          {current.kind === 'subscription' ? 'Back' : 'Cancel'}
        </Button>
      </Row>
    </> : <>
      <Input label="Profile name" value={current.name} disabled={pending || current.edit} onChange={name => updateDraft({ name })} />
      <Select label="Project" placeholder="Choose a project" value={current.project} disabled={pending}
        options={read(projectNames).map(name => ({ label: name, value: name }))} onChange={chooseProject} />
      {!read(projectNames).length && <Text muted size="xs">No projects are available in this environment.</Text>}
      {current.project && !available && !pending && <Button size="xs" variant="outline" onPress={() => chooseProject(current.project)}>Retry loading models</Button>}
      {available && <Select label="Model" placeholder="Choose a model" value={current.model} disabled={pending}
        options={available.models.map(model => ({ label: model, value: model }))} onChange={model => updateDraft({ model })} />}
      {available?.integrations.length > 0 && <Select label="Integration" value={current.integration || 'none'} disabled={pending}
        options={[{ label: 'None', value: 'none' }, ...available.integrations.map(item => ({ label: item.label, value: item.id }))]}
        onChange={value => updateDraft({ integration: value === 'none' ? '' : value })} />}
      {available && !available.models.length && <Text muted size="xs">No models are available for this project.</Text>}
      <Row wrap>
        <Button size="xs" disabled={pending || !current.name.trim() || !current.project || !current.model} onPress={save}>Save profile</Button>
        <Button size="xs" variant="ghost" disabled={pending} onPress={() => updateDraft({ step: 'environment', needsSignIn: false })}>Back</Button>
        <Button size="xs" variant="ghost" disabled={pending} onPress={() => set(draft, null)}>Cancel</Button>
      </Row>
    </>}
  </Stack>
}

function ProfileRow({ profile, active, analytics, pending, editing }) {
  const expanded = read(expandedProfile) === profile.name
  const confirming = editing?.name === profile.name && editing.mode !== 'edit'
  const disabled = pending || Boolean(editing)
  const details = profile.subscription
    ? ['Anthropic subscription', profile.project || 'CodeMie analytics off'].join(' · ')
    : [profile.environment ? profile.project || 'No project linked' : profile.provider, profile.model]
      .filter(Boolean).join(' · ')

  return <Stack gap="xs">
    <Row justify="between" align="center" gap="xs">
      <Row gap="xs" align="center" wrap>
        <Text weight="medium">{profile.name}</Text>
        {active && <Badge tone="accent">Active</Badge>}
        {analytics && <Badge>OTLP destination</Badge>}
      </Row>
      <IconButton icon={expanded ? 'collapse' : 'expand'} size="xs"
        label={expanded ? `Hide actions for ${profile.name}` : `Manage ${profile.name}`}
        disabled={disabled} onPress={() => set(expandedProfile, expanded ? null : profile.name)} />
    </Row>
    <Text muted size="xs">{details}</Text>
    {confirming && <ActionButtons current={editing} pending={pending} />}
    {expanded && !confirming && editing?.name !== profile.name && <Row wrap gap="xs">
      {!active && <Button size="xs" variant="outline" disabled={disabled}
        onPress={() => manage('activate', profile.name)}>Make active</Button>}
      {profile.environment && <Button size="xs" variant="ghost" disabled={disabled}
        onPress={() => openEditor(profile)}>Edit</Button>}
      <Button size="xs" variant="ghost" disabled={disabled}
        onPress={() => set(draft, { mode: 'rename', name: profile.name, newName: profile.name })}>Rename</Button>
      <Button size="xs" variant="ghost" tone="danger" disabled={disabled}
        onPress={() => set(draft, { mode: 'delete', name: profile.name })}>Delete</Button>
    </Row>}
  </Stack>
}

export function Profiles({ analyticsProfile, openAnalytics }) {
  const data = read(state)
  const activity = read(busy)
  const pending = Boolean(activity)
  const failure = read(error) ?? data?.authError
  const hasProfiles = Boolean(data?.profiles.length)
  const editing = read(draft)

  return <Stack gap="sm">
    {analyticsProfile && <Button size="xs" variant="ghost" onPress={openAnalytics}>Analytics settings</Button>}
    <Row justify="between" align="center" gap="xs" wrap>
      <Text size="xs" weight="semibold">Global profiles</Text>
      <Row gap="xs" align="center">
        {hasProfiles && <Button size="xs" icon="add" disabled={pending || Boolean(editing)} onPress={startNewProfile}>New profile</Button>}
        <RefreshButton label="Refresh profiles" busyLabel={activity} onPress={() => refreshProfiles(true)} />
      </Row>
    </Row>
    {data?.activeEnvironment && <Row justify="between" align="center" gap="xs" wrap>
      <Text size="xs" muted={!data.signedIn} tone={data.signedIn ? 'success' : 'neutral'}>
        {data.signedIn ? 'SSO connected' : data.signedIn === null ? 'SSO unverified' : 'SSO signed out'}
      </Text>
      <Button size="xs" variant="ghost" disabled={pending || Boolean(editing)} onPress={signIn}>
        {data.signedIn ? 'Sign in again' : 'Sign in with SSO'}
      </Button>
    </Row>}
    {data?.claudeSignedIn !== null && data?.claudeSignedIn !== undefined && <Row justify="between" align="center" gap="xs" wrap>
      <Text size="xs" muted={!data.claudeSignedIn} tone={data.claudeSignedIn ? 'success' : 'neutral'}>
        {data.claudeSignedIn ? 'Claude signed in' : 'Claude signed out'}
      </Text>
      {!data.claudeSignedIn && <Button size="xs" variant="ghost" disabled={pending || Boolean(editing)} onPress={claudeSignIn}>
        Sign in with Claude
      </Button>}
    </Row>}
    {failure && <Callout tone="warning"><Text>{failure}</Text></Callout>}
    {data?.activeProfile && !data.profiles.some(profile => profile.name === data.activeProfile) &&
      <Text muted size="xs">Active profile: {data.activeProfile}</Text>}
    {editing?.mode === 'edit' && <ProfileEditor current={editing} pending={pending} />}
    {data && !hasProfiles && !editing && <EmptyState title="Create a profile">
      <Button size="xs" disabled={pending} onPress={startNewProfile}>New profile</Button>
    </EmptyState>}
    {hasProfiles && <>
      <Separator />
      <List label="Global profiles">
        {data.profiles.map(profile => <ListItem key={profile.name}>
          <ProfileRow profile={profile} active={profile.name === data.activeProfile} analytics={profile.name === analyticsProfile}
            pending={pending} editing={editing} />
        </ListItem>)}
      </List>
    </>}
  </Stack>
}
