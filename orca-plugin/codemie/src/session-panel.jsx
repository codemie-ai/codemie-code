import {
  atom, read, set, plugin, env, Box, Button, Callout, Checkbox, EmptyState,
  IconButton, Input, List, ListItem, Row, Separator, Text
} from 'orca'

import { RefreshButton } from './refresh-button.jsx'

const scope = atom('worktree')
const includeNative = atom('sessions.includeNative', false, { persist: 'plugin' })
const query = atom('')
const result = atom(null)
const busy = atom(false)
const error = atom(false)
const reporting = atom(false)
const reportNotice = atom(null)
let latestRequest = 0
let searchTimer

function changeQuery(value, signal) {
  set(query, value)
  ++latestRequest
  set(busy, true)
  set(error, false)
  set(result, null)
  set(reportNotice, null)
  clearTimeout(searchTimer)
  searchTimer = setTimeout(() => {
    if (!signal?.aborted) void loadSessions({ signal })
  }, 200)
}

export async function loadSessions({ page = 0, refresh = false, keepData = false, background = false, signal } = {}) {
  clearTimeout(searchTimer)
  const request = ++latestRequest
  if (!background) {
    set(busy, true)
    set(error, false)
    set(reportNotice, null)
  }
  if (!keepData) set(result, null)
  try {
    const data = await plugin.request('sessions.list', {
      scope: read(scope), includeNative: read(includeNative), query: read(query), page, refresh
    }, { signal, timeoutMs: 65_000 })
    if (request === latestRequest && !signal?.aborted) set(result, data)
  } catch {
    if (request === latestRequest && !signal?.aborted) {
      // A failed privacy check must not leave the previous titles visible.
      set(result, null)
      set(error, true)
    }
  } finally {
    if (request === latestRequest && !signal?.aborted) set(busy, false)
  }
}

export function refreshSessionActivity(signal) {
  const data = read(result)
  if (data?.available && !read(busy) && !read(reporting)) {
    void loadSessions({ page: data.page, keepData: true, background: true, signal })
  }
}

export function refreshSessionScope(signal) {
  if (read(scope) !== 'all') void loadSessions({ signal })
}

async function report(data, signal, sessionId) {
  set(reporting, true)
  set(reportNotice, null)
  try {
    const response = await plugin.request('sessions.report', {
      scope: read(scope), includeNative: read(includeNative), query: read(query),
      key: data.key, ...(sessionId ? { sessionId } : {})
    }, { signal, timeoutMs: 120_000 })
    if (signal?.aborted) return
    if (response.scopeChanged) {
      await loadSessions({ signal })
      set(reportNotice, { title: 'The selection changed', text: 'Choose the sessions for the report again.' })
    } else if (!response.opened) {
      set(reportNotice, { title: 'Report saved', text: response.path })
    }
  } catch {
    if (!signal?.aborted) set(reportNotice, { title: 'Could not generate the report', text: 'Try again or refresh the sessions.' })
  } finally {
    if (!signal?.aborted) set(reporting, false)
  }
}

function SessionRow({ session, dollars, dates, blocked, onReport }) {
  const subtitle = [session.agent, session.start ? dates.format(session.start) : ''].filter(Boolean).join(' · ')
  return <Box direction="row" align="center" justify="between" gap="xs">
    <Box direction="column" grow>
      <Text weight="medium" truncate>{session.title || 'Untitled session'}</Text>
      <Text muted size="xs" truncate>{subtitle}</Text>
    </Box>
    <Box direction="row" align="center" shrink={false} gap="xs">
      <Text size="xs" weight="medium">{session.cost === null ? '—' : dollars.format(session.cost)}</Text>
      <IconButton size="xs" icon="file-text" label="Generate session report"
        disabled={blocked} onPress={onReport} />
    </Box>
  </Box>
}

export function Sessions({ signal }) {
  const activeScope = read(scope)
  const search = read(query)
  const data = read(result)
  const loading = read(busy)
  const failed = read(error)
  const generating = read(reporting)
  const notice = read(reportNotice)
  const dollars = new Intl.NumberFormat(env.locale, {
    style: 'currency', currency: 'USD', maximumFractionDigits: 4
  })
  const dates = new Intl.DateTimeFormat(env.locale, { dateStyle: 'medium' })

  return <Box grow minHeight={0} gap="sm">
    <Box direction="row" gap="xs" shrink={false}>
      <Box columns={2} height={26} grow border radius="md" background="card" scroll="x">
        {[
          { value: 'worktree', label: 'Workspace' },
          { value: 'project', label: 'Project' }
        ].map(({ value, label }) => <Box key={value} align="stretch"
          background={activeScope === value ? 'muted' : 'none'}>
          <Button size="xs" variant="ghost" disabled={generating}
            onPress={() => {
              if (activeScope === value) return
              set(scope, value)
              void loadSessions({ signal })
            }}>{label}</Button>
        </Box>)}
      </Box>
      <Button size="xs" variant={activeScope === 'all' ? 'solid' : 'ghost'} disabled={generating}
        onPress={() => {
          if (activeScope === 'all') return
          set(scope, 'all')
          void loadSessions({ signal })
        }}>All sessions</Button>
    </Box>
    <Input type="search" label="Search sessions" labelHidden placeholder="Search sessions"
      value={search} maxLength={200} disabled={generating}
      onChange={value => changeQuery(value, signal)} onSubmit={() => loadSessions({ signal })} />
    <Row justify="between" align="center" gap="xs">
      <Checkbox label="Show native sessions" checked={read(includeNative)} disabled={generating}
        onChange={checked => {
          set(includeNative, checked)
          void loadSessions({ signal })
        }} />
      <RefreshButton label="Refresh sessions" busyLabel={loading && 'Loading sessions'} disabled={generating}
        onPress={() => loadSessions({ page: data?.page, refresh: true, keepData: true, signal })} />
    </Row>
    {notice && <Callout title={notice.title}><Text>{notice.text}</Text></Callout>}
    {failed && <Callout tone="warning" title="Could not load sessions">
      <Text>Try refreshing a single workspace. Check that CodeMie CLI is installed and supports session privacy metadata.</Text>
    </Callout>}
    {data && !data.available && <EmptyState title="Open a local workspace" />}
    {data?.available && data.count === 0 && <EmptyState
      title={search.trim() ? 'No matching sessions' : 'No sessions with a calculated cost in this scope'} />}
    {data?.count > 0 && <>
      <Row justify="between" align="center" gap="xs" wrap>
        <Text muted size="xs">Estimated API cost</Text>
        <Button size="xs" icon="file-text" disabled={loading || generating}
          onPress={() => report(data, signal)}>{generating ? 'Generating report…' : `Report for ${data.count} ${data.count === 1 ? 'session' : 'sessions'}`}</Button>
      </Row>
      <Separator />
      <Box key={`results-${data.page}`} grow minHeight={0} scroll="y">
        {[true, false].map(active => {
          const sessions = data.sessions.filter(session => Boolean(session.active) === active)
          if (!sessions.length) return null
          const label = active ? 'Active' : 'Inactive'
          return <Box key={label} gap="xs">
            <Box paddingX="sm" paddingY="xs"><Text size="xs" weight="semibold" muted>{label}</Text></Box>
            <List label={label}>
              {sessions.map(session => <ListItem key={session.id}>
                <SessionRow session={session} dollars={dollars} dates={dates} blocked={loading || generating}
                  onReport={() => report(data, signal, session.id)} />
              </ListItem>)}
            </List>
          </Box>
        })}
      </Box>
      {data.pages > 1 && <Row justify="between" align="center" gap="xs">
        <Button size="xs" variant="ghost" disabled={loading || generating || data.page === 0}
          onPress={() => loadSessions({ page: data.page - 1, keepData: true, signal })}>Previous</Button>
        <Text muted size="xs">{data.page + 1} / {data.pages}</Text>
        <Button size="xs" variant="ghost" disabled={loading || generating || data.page + 1 === data.pages}
          onPress={() => loadSessions({ page: data.page + 1, keepData: true, signal })}>Next</Button>
      </Row>}
    </>}
  </Box>
}
