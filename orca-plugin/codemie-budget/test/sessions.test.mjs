import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { registerSessions } from '../src/sessions.mjs'

test('a nonempty export requires the identity message even when no sessions were reduced', async t => {
  const root = await mkdtemp(join(tmpdir(), 'orca-cli-'))
  const previous = process.env.CODEMIE_PACKAGE_ROOT
  t.after(async () => {
    if (previous === undefined) delete process.env.CODEMIE_PACKAGE_ROOT
    else process.env.CODEMIE_PACKAGE_ROOT = previous
    await rm(root, { recursive: true, force: true })
  })
  process.env.CODEMIE_PACKAGE_ROOT = root
  await mkdir(join(root, 'dist'))
  await mkdir(join(root, 'bin'))
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: '@codemieai/code' }))
  const executable = join(root, 'bin', 'codemie.js')
  const script = `require('node:fs').writeFileSync(process.argv.at(-1), JSON.stringify({
    meta: {}, sessions: [{ sessionId: '1', agentSessionFile: __filename, costUSD: 1 }]
  }))`
  await writeFile(executable, script)
  const handlers = {}
  registerSessions({
    panels: { handle: (name, handler) => { handlers[name] = handler } },
    events: { on: () => {} }
  })
  await assert.rejects(handlers['sessions.list']({}), /Update CodeMie CLI/)
  await writeFile(executable, script + "\nprocess.send({ type: 'orca.sessionIdentity', identities: [] })")
  assert.equal((await handlers['sessions.list']({})).count, 1)
})

test('a session read in progress discards the old export after a privacy change', async () => {
  let complete
  const old = new Promise(resolve => { complete = resolve })
  const cache = new Map([[false, old]])
  const handlers = {}
  registerSessions({
    panels: { handle: (name, handler) => { handlers[name] = handler } },
    events: { on: () => {} }
  }, cache)
  const pending = handlers['sessions.list']({})
  cache.clear()
  cache.set(false, Promise.resolve({ rows: [] }))
  complete({ rows: [{ record: { sessionId: 'old', title: 'Private', agentSessionFile: import.meta.filename, costUSD: 1 } }] })
  assert.deepEqual((await pending).sessions, [])
})
