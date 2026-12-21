import {
  atom, read, set, plugin, env,
  Badge, Box, Button, Callout, EmptyState, List, ListItem, Progress, Row, Select, Separator, Stack, Text, Toolbar
} from 'orca'

import { Profiles, refreshProfiles } from './profile-panel.jsx'
import { RefreshButton } from './refresh-button.jsx'
import { Sessions, loadSessions, refreshSessionActivity, refreshSessionScope } from './session-panel.jsx'
import { Analytics, backgroundOtlpProfile, refreshOtlp, resetOtlpContext } from './otlp-panel.jsx'

const budgets = atom(null)
const busy = atom(false)
const requestError = atom(null)
const selection = atom(null)
const tab = atom('sessions')
let panelSignal

function applySnapshot(value) {
  const previous = read(budgets)
  if (previous?.scopeKey !== value.scopeKey || previous?.checkedAt !== value.checkedAt) set(requestError, null)
  set(budgets, value)
}

async function load(name, signal) {
  const manual = name === 'budgets.refresh'
  set(busy, true)
  if (manual) set(requestError, null)
  try {
    const result = await plugin.request(name, undefined, { signal })
    if (manual) {
      if (result.snapshot) applySnapshot(result.snapshot)
      set(requestError, result.error)
    } else {
      applySnapshot(result)
    }
  } catch {
    if (manual && !signal?.aborted) set(requestError, 'Could not load CodeMie limits. Try refreshing.')
  } finally {
    if (!signal?.aborted) set(busy, false)
  }
}

export function setup(ctx) {
  panelSignal = ctx.signal
  ctx.subscriptions.push(plugin.on('sessions.workspaceChanged', () => {
    if (read(tab) === 'sessions') refreshSessionScope(ctx.signal)
    // The project shown in Analytics is the one of the workspace open in Orca.
    else if (read(tab) === 'analytics') resetOtlpContext(ctx.signal)
  }))
  ctx.subscriptions.push(plugin.on('otlp.profileChanged', () => resetOtlpContext(ctx.signal)))
  ctx.subscriptions.push(plugin.on('budgets.changed', applySnapshot))
  ctx.subscriptions.push(plugin.on('view.budgets', () => {
    set(tab, 'budgets')
    set(selection, null)
    void load('budgets.read', ctx.signal)
  }))
  void load('budgets.read', ctx.signal)
  void loadSessions({ signal: ctx.signal })
  void refreshOtlp(ctx.signal)
  const timer = setInterval(() => {
    if (read(ctx.visible) && read(tab) === 'sessions') refreshSessionActivity(ctx.signal)
  }, 30_000)
  return () => clearInterval(timer)
}

function BudgetRow({ budget }) {
  const dollars = new Intl.NumberFormat(env.locale, { style: 'currency', currency: 'USD' })
  const spending = budget.unavailable || budget.spending === null
    ? 'Unavailable' : dollars.format(budget.spending)
  const limit = budget.limit === null ? 'Unavailable' : dollars.format(budget.limit)
  const pct = budget.unavailable ? null : budget.percentage
  const reset = Date.parse(budget.resetAt)
  const percentage = pct === null ? null : `${Math.round(pct)}%`
  const resetDate = Number.isFinite(reset)
    ? new Intl.DateTimeFormat(env.locale, { dateStyle: 'medium' }).format(reset) : null

  return <Stack gap="xs">
    <Row justify="between" align="center" wrap>
      <Row gap="xs" align="center">
        <Text weight="semibold">{budget.label}</Text>
        {budget.shared && <Badge>Shared</Badge>}
      </Row>
      {percentage && <Text size="xs" weight="medium">{percentage} used</Text>}
    </Row>
    {pct !== null && <Progress label={`${budget.label}: ${percentage} used`} labelHidden
      value={Math.max(0, Math.min(100, pct))} />}
    <Row justify="between" gap="xs" wrap>
      <Text size="xs"><Text muted size="xs">Spent </Text>{spending}</Text>
      <Text size="xs"><Text muted size="xs">Limit </Text>{limit}</Text>
    </Row>
    {resetDate && <Text muted size="xs">Resets {resetDate}</Text>}
  </Stack>
}

function Budgets() {
  const snapshot = read(budgets)
  const loading = read(busy)
  const error = read(requestError) || snapshot?.error
  const projects = snapshot?.projects ?? []
  const override = read(selection)
  const preferredId = override?.scopeKey === snapshot?.scopeKey ? override?.id : null
  const selected = projects.find(project => project.id === preferredId)
    ?? projects.find(project => project.id === snapshot?.preferredProjectId)

  return <Stack gap="sm">
    <Row justify="between" align="center" gap="xs">
      <Text size="xs" weight="semibold">Project budgets</Text>
      <RefreshButton label="Refresh budgets" busyLabel={loading && 'Checking budgets'}
        onPress={() => load('budgets.refresh')} />
    </Row>
    {error && <Callout tone="warning" title="Could not refresh budgets">
      <Text>{error}</Text>
    </Callout>}
    {projects.length > 0 && <Select label="Project" placeholder="Choose a project" value={selected?.id ?? ''}
      onChange={id => set(selection, { id, scopeKey: snapshot.scopeKey })}
      options={projects.map(project => ({
        value: project.id,
        label: project.isDefault ? `${project.label} (default)` : project.label
      }))} />}
    {selected?.profiles.length > 0 && <Text muted size="xs">CodeMie profiles: {selected.profiles.join(', ')}</Text>}
    {snapshot && !snapshot.environment && !error && <EmptyState
      title={snapshot.hasSsoProfiles ? 'Choose a CodeMie SSO profile' : 'No CodeMie SSO profiles'}
      description={snapshot.hasSsoProfiles ? undefined : 'Create a profile and sign in with SSO to view budgets.'}>
      <Button size="xs" onPress={() => {
        set(tab, 'profiles')
        void refreshProfiles()
      }}>Open Profiles</Button>
    </EmptyState>}
    {snapshot?.environment && !error && !projects.length && <EmptyState title="No budgets to display" />}
    {selected?.limits.length > 0 && <>
      <Separator />
      <List label="Budget limits">
        {selected.limits.map(budget => <ListItem key={budget.id}>
          <BudgetRow budget={budget} />
        </ListItem>)}
      </List>
    </>}
  </Stack>
}

function selectView(value) {
  if (value === read(tab)) return
  set(tab, value)
  if (value === 'profiles') void refreshProfiles()
  else if (value === 'sessions') void loadSessions({ signal: panelSignal })
  else if (value === 'analytics') resetOtlpContext(panelSignal)
  else {
    set(selection, null)
    void load('budgets.read', panelSignal)
  }
}

export default function Panel() {
  const active = read(tab)
  return <Box height="100%" gap="sm">
    <Toolbar label="CodeMie" gap="xs">
      {[
        { value: 'sessions', label: 'Sessions' },
        { value: 'budgets', label: 'Budgets' },
        { value: 'analytics', label: 'Analytics' },
        { value: 'profiles', label: 'Profiles' }
      ].map(({ value, label }) => <Button key={value} size="sm"
        variant={active === value ? 'solid' : 'ghost'}
        tooltip={active === value ? `${label} (selected)` : undefined}
        onPress={() => selectView(value)}>{label}</Button>)}
    </Toolbar>
    {active === 'sessions' ? <Sessions signal={panelSignal} />
      : <Box grow minHeight={0} scroll="y">
        {active === 'analytics' ? <Analytics signal={panelSignal} />
          : active === 'budgets' ? <Budgets />
            : <Profiles analyticsProfile={backgroundOtlpProfile()} openAnalytics={() => selectView('analytics')} />}
      </Box>}
  </Box>
}
