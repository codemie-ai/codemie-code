import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  ProfileError, buildSubscriptionProfile, claudeLogin, claudeStatus, parseClaudeStatus, profileName,
  saveSubscriptionProfile
} from '../src/subscription.mjs'

const claude = '/opt/claude'
const find = async () => claude
const missing = async () => null
const signedIn = async () => ({ installed: true, loggedIn: true })
const signedOut = async () => ({ installed: true, loggedIn: false })

// Stands in for the installed CodeMie SDK: an in-memory config with the same save semantics.
function fakeClient(profiles = {}, extra = {}) {
  let config = { version: 2, activeProfile: '', profiles, ...extra }
  const calls = { saveProfile: [], saveMultiProviderConfig: 0 }
  return {
    calls,
    read: () => config,
    ConfigLoader: {
      loadMultiProviderConfig: async () => structuredClone(config),
      saveProfile: async (name, profile) => {
        calls.saveProfile.push([name, profile])
        config = { ...config, profiles: { ...config.profiles, [name]: { ...profile, name } } }
      },
      saveMultiProviderConfig: async next => {
        calls.saveMultiProviderConfig += 1
        config = structuredClone(next)
      }
    }
  }
}

test('parseClaudeStatus keeps only the sign-in flag', () => {
  const raw = JSON.stringify({
    loggedIn: true, authMethod: 'oauth_token', apiProvider: 'firstParty',
    projectsDirectory: '/home/someone/.claude/projects', loginExpiresAt: '2027-01-01'
  })
  assert.deepEqual(parseClaudeStatus(raw), { installed: true, loggedIn: true })
})

test('parseClaudeStatus treats anything but true as signed out', () => {
  assert.equal(parseClaudeStatus('{"loggedIn":false}').loggedIn, false)
  assert.equal(parseClaudeStatus('{}').loggedIn, false)
  assert.equal(parseClaudeStatus('{"loggedIn":"true"}').loggedIn, false)
})

test('parseClaudeStatus rejects output that is not a status object', () => {
  for (const raw of ['', 'not json', 'null', '[]', '"x"', '12']) {
    assert.throws(() => parseClaudeStatus(raw), ProfileError, raw)
  }
})

test('claudeStatus reports a missing Claude Code without running anything', async () => {
  const exec = async () => assert.fail('must not run')
  assert.deepEqual(await claudeStatus({ find: missing, exec }), { installed: false, loggedIn: false })
})

test('claudeStatus runs the status command with fixed arguments and a timeout', async () => {
  const seen = []
  const exec = async (...args) => {
    seen.push(args)
    return { stdout: '{"loggedIn":true}' }
  }
  assert.deepEqual(await claudeStatus({ find, exec }), { installed: true, loggedIn: true })
  assert.equal(seen.length, 1)
  assert.equal(seen[0][0], claude)
  assert.deepEqual(seen[0][1], ['auth', 'status', '--json'])
  assert.ok(seen[0][2].timeout > 0)
})

test('claudeStatus reads the status a signed-out Claude prints before it fails', async () => {
  const exec = async () => { throw Object.assign(new Error('exit 1'), { stdout: '{"loggedIn":false}' }) }
  assert.deepEqual(await claudeStatus({ find, exec }), { installed: true, loggedIn: false })
})

test('claudeStatus hides raw process errors', async () => {
  const exec = async () => { throw Object.assign(new Error('spawn failed at /secret/path'), { stdout: '' }) }
  await assert.rejects(claudeStatus({ find, exec }), error => {
    assert.ok(error instanceof ProfileError)
    assert.doesNotMatch(error.message, /secret/)
    return true
  })
})

test('claudeLogin needs an installed Claude Code', async () => {
  await assert.rejects(claudeLogin({ find: missing, exec: async () => assert.fail('must not run') }), /not installed/)
})

test('claudeLogin runs the login command, then checks the status again', async () => {
  const calls = []
  const exec = async (executable, args, options) => {
    calls.push([executable, args, options])
    return { stdout: args[1] === 'status' ? '{"loggedIn":true}' : '' }
  }
  const controller = new AbortController()
  assert.deepEqual(await claudeLogin({ find, exec, signal: controller.signal }), { installed: true, loggedIn: true })
  assert.deepEqual(calls.map(call => call[1]), [['auth', 'login'], ['auth', 'status', '--json']])
  assert.equal(calls[0][2].signal, controller.signal)
  assert.ok(calls[0][2].timeout >= 60_000)
})

test('claudeLogin says when the sign-in was cancelled', async () => {
  const controller = new AbortController()
  const exec = async () => {
    controller.abort()
    throw new Error('aborted')
  }
  await assert.rejects(claudeLogin({ find, exec, signal: controller.signal }), /cancelled/)
})

test('claudeLogin fails without leaking the process error', async () => {
  const exec = async () => { throw new Error('token=abc123 in /home/someone') }
  await assert.rejects(claudeLogin({ find, exec }), error => {
    assert.ok(error instanceof ProfileError)
    assert.doesNotMatch(error.message, /abc123|someone/)
    return true
  })
})

test('claudeLogin fails when Claude is still signed out afterwards', async () => {
  const exec = async (_executable, args) => ({ stdout: args[1] === 'status' ? '{"loggedIn":false}' : '' })
  await assert.rejects(claudeLogin({ find, exec }), /not completed/)
})

test('buildSubscriptionProfile without analytics stays off CodeMie and stores no key', () => {
  assert.deepEqual(buildSubscriptionProfile(null), {
    provider: 'anthropic-subscription',
    baseUrl: 'https://api.anthropic.com',
    apiKey: '',
    model: 'sonnet',
    authMethod: 'manual',
    codeMieProject: null
  })
})

test('buildSubscriptionProfile links CodeMie analytics when both parts are present', () => {
  const profile = buildSubscriptionProfile({
    codeMieUrl: 'https://codemie.example.com', codeMieProject: 'team', email: 'someone@example.com'
  })
  assert.equal(profile.codeMieUrl, 'https://codemie.example.com')
  assert.equal(profile.codeMieProject, 'team')
  assert.equal(profile.apiKey, '')
  assert.equal('email' in profile, false)
})

test('buildSubscriptionProfile ignores a half-filled analytics link', () => {
  for (const analytics of [{ codeMieUrl: 'https://codemie.example.com' }, { codeMieProject: 'team' }]) {
    const profile = buildSubscriptionProfile(analytics)
    assert.equal(profile.codeMieProject, null)
    assert.equal('codeMieUrl' in profile, false)
  }
})

test('profileName trims and validates', () => {
  assert.equal(profileName('  personal  '), 'personal')
  for (const bad of ['', '   ', undefined, 42, 'x'.repeat(101), 'a\nb', '__proto__', 'constructor', 'toString']) {
    assert.throws(() => profileName(bad), ProfileError, String(bad))
  }
})

test('saveSubscriptionProfile saves the profile and makes the first one active', async () => {
  const client = fakeClient()
  await saveSubscriptionProfile({ client, name: 'personal', analytics: null, checkStatus: signedIn })
  assert.equal(client.calls.saveProfile.length, 1)
  assert.equal(client.calls.saveProfile[0][0], 'personal')
  assert.deepEqual(client.calls.saveProfile[0][1], buildSubscriptionProfile(null))
  assert.equal(client.read().activeProfile, 'personal')
})

test('saveSubscriptionProfile leaves the active profile alone when others exist', async () => {
  const client = fakeClient({ work: { name: 'work', provider: 'ai-run-sso' } })
  client.read().activeProfile = 'work'
  await saveSubscriptionProfile({ client, name: 'personal', analytics: null, checkStatus: signedIn })
  assert.equal(client.read().activeProfile, 'work')
  assert.ok(client.read().profiles.personal)
  assert.equal(client.calls.saveMultiProviderConfig, 0)
})

test('saveSubscriptionProfile records the analytics link and the account email once', async () => {
  const client = fakeClient({ work: { name: 'work', provider: 'ai-run-sso' } })
  const analytics = { codeMieUrl: 'https://codemie.example.com', codeMieProject: 'team', email: 'someone@example.com' }
  await saveSubscriptionProfile({ client, name: 'personal', analytics, checkStatus: signedIn })
  assert.equal(client.read().profiles.personal.codeMieProject, 'team')
  assert.equal(client.read().userEmail, 'someone@example.com')

  await saveSubscriptionProfile({
    client, name: 'second', analytics: { ...analytics, email: 'other@example.com' }, checkStatus: signedIn
  })
  assert.equal(client.read().userEmail, 'someone@example.com')
})

test('saveSubscriptionProfile rejects a name that is taken, without writing', async () => {
  const client = fakeClient({ personal: { name: 'personal', provider: 'ai-run-sso' } })
  await assert.rejects(
    saveSubscriptionProfile({ client, name: 'personal', analytics: null, checkStatus: signedIn }),
    /already exists/)
  assert.equal(client.calls.saveProfile.length, 0)
  assert.equal(client.read().profiles.personal.provider, 'ai-run-sso')
})

test('saveSubscriptionProfile needs a signed-in Claude and touches nothing otherwise', async () => {
  const client = fakeClient()
  await assert.rejects(
    saveSubscriptionProfile({ client, name: 'personal', analytics: null, checkStatus: signedOut }),
    /Sign in with Claude/)
  await assert.rejects(
    saveSubscriptionProfile({
      client, name: 'personal', analytics: null, checkStatus: async () => ({ installed: false, loggedIn: false })
    }),
    /not installed/)
  assert.equal(client.calls.saveProfile.length, 0)
  assert.equal(client.calls.saveMultiProviderConfig, 0)
})

test('saveSubscriptionProfile does not hide a failing status check as success', async () => {
  const client = fakeClient()
  const checkStatus = async () => { throw new ProfileError('Could not check the Claude sign-in. Try again.') }
  await assert.rejects(saveSubscriptionProfile({ client, name: 'personal', analytics: null, checkStatus }), /Could not check/)
  assert.equal(client.calls.saveProfile.length, 0)
})
