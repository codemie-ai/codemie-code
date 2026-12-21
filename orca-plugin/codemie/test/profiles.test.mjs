import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, beforeEach, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const pluginRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const savedRoot = process.env.CODEMIE_PACKAGE_ROOT
let root
let profiles
let handlers
let changes

const sso = (name, project, url = 'https://codemie.example.com') => ({
  name, provider: 'ai-run-sso', codeMieUrl: url, baseUrl: `${url}/code-assistant-api`, codeMieProject: project, model: 'm1'
})

// A stand-in for the installed CodeMie package: dist/ modules over one in-memory config.
const modules = {
  'utils/config.js': `
    const state = () => globalThis.__fakeConfig
    export const ConfigLoader = {
      loadMultiProviderConfig: async () => structuredClone(state().config),
      saveMultiProviderConfig: async next => { state().saves += 1; state().config = structuredClone(next) },
      renameProfile: async (from, to) => {
        const { config } = state()
        config.profiles[to] = { ...config.profiles[from], name: to }
        delete config.profiles[from]
        if (config.activeProfile === from) config.activeProfile = to
      }
    }`,
  'providers/plugins/sso/auth/index.js': `
    export const resolveSSOAuthForUrl = async () => globalThis.__fakeConfig.session ?? null
    export const authMaterial = session => ({ token: session.token })`,
  'providers/core/codemie-auth-helpers.js': `
    export const codeMieUrlFromApiBase = value => value.replace(/\\/code-assistant-api$/, '')
    export const ensureApiBase = value => value.replace(/\\/$/, '') + '/code-assistant-api'
    export const fetchCodeMieUserInfo = async () => ({ username: 'me@example.com', projects: ['p1', 'p2'] })
    export const accountProjects = user => user.projects
    export const buildAuthHeaders = material => ({ authorization: 'Bearer ' + material.token })`,
  'providers/plugins/sso/sso.http-client.js': `
    export const fetchCodeMieModels = async () => ['m1', 'm2']
    export const fetchCodeMieIntegrations = async () => []`,
  'providers/plugins/sso/sso.auth.js': 'export class CodeMieSSO { async authenticate() { return { success: true } } }',
  'cli/commands/setup.js': 'export const autoSelectModelTiers = async () => ({ haikuModel: "h", sonnetModel: "s", opusModel: "o" })'
}

function seed(config, session) {
  globalThis.__fakeConfig = { config: { version: 2, activeProfile: '', profiles: {}, ...config }, saves: 0, session }
}

before(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'profiles-test-')))
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: '@codemieai/code', version: '9.9.9', type: 'module' }))
  for (const [path, source] of Object.entries(modules)) {
    await mkdir(dirname(join(root, 'dist', path)), { recursive: true })
    await writeFile(join(root, 'dist', path), source)
  }
  process.env.CODEMIE_PACKAGE_ROOT = root
  profiles = await import(pathToFileURL(join(pluginRoot, 'src', 'profiles.mjs')).href)
})

after(async () => {
  if (savedRoot === undefined) delete process.env.CODEMIE_PACKAGE_ROOT
  else process.env.CODEMIE_PACKAGE_ROOT = savedRoot
  delete globalThis.__fakeConfig
  await rm(root, { recursive: true, force: true })
})

beforeEach(() => {
  handlers = {}
  changes = 0
  profiles.registerProfiles({ panels: { handle: (name, fn) => { handlers[name] = fn } } }, () => { changes += 1 })
})

const manage = input => handlers['profiles.manage'](input)

test('activate switches the active profile and reports a change', async () => {
  seed({ activeProfile: 'a', profiles: { a: sso('a', 'p1'), b: sso('b', 'p2') } })
  const result = await manage({ name: 'b', action: 'activate' })
  assert.equal(result.ok, true)
  assert.equal(globalThis.__fakeConfig.config.activeProfile, 'b')
  assert.equal(result.value.activeProfile, 'b')
  assert.equal(changes, 1)
})

test('an action on a missing profile is refused and changes nothing', async () => {
  seed({ activeProfile: 'a', profiles: { a: sso('a', 'p1') } })
  const result = await manage({ name: 'gone', action: 'delete', confirmName: 'gone' })
  assert.equal(result.ok, false)
  assert.match(result.error, /no longer exists/)
  assert.equal(globalThis.__fakeConfig.saves, 0)
  assert.equal(changes, 0)
})

test('delete needs the confirmation name and removes only that profile', async () => {
  seed({ activeProfile: 'a', profiles: { a: sso('a', 'p1'), b: sso('b', 'p2') } })
  const refused = await manage({ name: 'b', action: 'delete', confirmName: 'a' })
  assert.equal(refused.ok, false)
  assert.deepEqual(Object.keys(globalThis.__fakeConfig.config.profiles), ['a', 'b'])

  const done = await manage({ name: 'b', action: 'delete', confirmName: 'b' })
  assert.equal(done.ok, true)
  assert.deepEqual(Object.keys(globalThis.__fakeConfig.config.profiles), ['a'])
  assert.equal(globalThis.__fakeConfig.config.activeProfile, 'a')
})

test('deleting the active profile moves the active one to a remaining profile', async () => {
  seed({ activeProfile: 'a', profiles: { a: sso('a', 'p1'), b: sso('b', 'p2') } })
  await manage({ name: 'a', action: 'delete', confirmName: 'a' })
  assert.equal(globalThis.__fakeConfig.config.activeProfile, 'b')
})

test('rename refuses an existing name and renames otherwise', async () => {
  seed({ activeProfile: 'a', profiles: { a: sso('a', 'p1'), b: sso('b', 'p2') } })
  const clash = await manage({ name: 'a', action: 'rename', newName: 'b' })
  assert.equal(clash.ok, false)
  assert.match(clash.error, /already exists/)

  const done = await manage({ name: 'a', action: 'rename', newName: 'c' })
  assert.equal(done.ok, true)
  assert.deepEqual(Object.keys(globalThis.__fakeConfig.config.profiles).sort(), ['b', 'c'])
  assert.equal(globalThis.__fakeConfig.config.activeProfile, 'c')
})

test('an unknown action is refused', async () => {
  seed({ activeProfile: 'a', profiles: { a: sso('a', 'p1') } })
  const result = await manage({ name: 'a', action: 'explode' })
  assert.equal(result.ok, false)
  assert.match(result.error, /Unknown profile action/)
})

test('profiles.save creates an SSO profile and rejects a duplicate name', async () => {
  seed({}, { apiUrl: 'https://codemie.example.com/code-assistant-api', token: 't' })
  const input = { name: 'new', environment: 'https://codemie.example.com', project: 'p1', model: 'm1', integration: '' }
  const saved = await handlers['profiles.save'](input)
  assert.equal(saved.ok, true)
  const stored = globalThis.__fakeConfig.config.profiles.new
  assert.equal(stored.codeMieProject, 'p1')
  assert.equal(stored.model, 'm1')
  assert.equal(globalThis.__fakeConfig.config.activeProfile, 'new')

  const again = await handlers['profiles.save'](input)
  assert.equal(again.ok, false)
  assert.match(again.error, /already exists/)
})

test('profiles.save rejects a project the account does not have', async () => {
  seed({}, { apiUrl: 'https://codemie.example.com/code-assistant-api', token: 't' })
  const result = await handlers['profiles.save']({
    name: 'new', environment: 'https://codemie.example.com', project: 'other', model: 'm1'
  })
  assert.equal(result.ok, false)
  assert.deepEqual(globalThis.__fakeConfig.config.profiles, {})
})

test('readBudgetScope reports the active SSO profile and its siblings on the same server', async () => {
  seed({
    activeProfile: 'a',
    profiles: { a: sso('a', 'p1'), b: sso('b', 'p2'), c: sso('c', 'p3', 'https://other.example.com') }
  })
  const scope = await profiles.readBudgetScope()
  assert.equal(scope.profileName, 'a')
  assert.equal(scope.project, 'p1')
  assert.equal(scope.hasSsoProfiles, true)
  assert.deepEqual(scope.profiles, [{ name: 'a', project: 'p1' }, { name: 'b', project: 'p2' }])
})

test('readBudgetScope has no environment when the active profile is not SSO', async () => {
  seed({ activeProfile: 'x', profiles: { x: { provider: 'openai' }, b: sso('b', 'p2') } })
  const scope = await profiles.readBudgetScope()
  assert.equal(scope.environment, null)
  assert.equal(scope.hasSsoProfiles, true)
})

test('readBudgetAccount is null when signed out and carries auth headers when signed in', async () => {
  seed({})
  const environment = { url: 'https://codemie.example.com', apiUrl: 'https://codemie.example.com/code-assistant-api', origin: 'https://codemie.example.com' }
  assert.equal(await profiles.readBudgetAccount(environment), null)

  seed({}, { apiUrl: environment.apiUrl, token: 't' })
  assert.deepEqual(await profiles.readBudgetAccount(environment), {
    email: 'me@example.com', headers: { authorization: 'Bearer t' }
  })

  seed({}, { apiUrl: 'https://evil.example.com/code-assistant-api', token: 't' })
  assert.equal(await profiles.readBudgetAccount(environment), null)
})
