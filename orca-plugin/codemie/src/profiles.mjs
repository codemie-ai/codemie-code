import { loadFromCodeMie } from './cli.mjs'
import { ProfileError } from './errors.mjs'
import {
  claudeLogin, claudeStatus, profileName, saveSubscriptionProfile, subscriptionProvider
} from './subscription.mjs'

const provider = 'ai-run-sso'
let sdkPromise

function loadCodeMie() {
  return loadFromCodeMie(async importDist => {
    const [{ ConfigLoader }, auth, helpers, models, { CodeMieSSO }, { autoSelectModelTiers }] = await Promise.all([
      importDist('utils/config.js'),
      importDist('providers/plugins/sso/auth/index.js'),
      importDist('providers/core/codemie-auth-helpers.js'),
      importDist('providers/plugins/sso/sso.http-client.js'),
      importDist('providers/plugins/sso/sso.auth.js'),
      importDist('cli/commands/setup.js')
    ])
    return { ConfigLoader, auth, helpers, models, CodeMieSSO, autoSelectModelTiers }
  })
}

function sdk() {
  return sdkPromise ??= loadCodeMie().catch(error => {
    sdkPromise = undefined
    throw error
  })
}

function serverUrl(value) {
  if (typeof value !== 'string' || !URL.canParse(value.trim())) return null
  const url = new URL(value.trim())
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return null
  return url.href.replace(/\/+$/, '')
}

function environmentFor(client, value) {
  const input = serverUrl(value)
  if (!input) throw new ProfileError('Enter an HTTPS CodeMie server URL.')
  const url = client.helpers.codeMieUrlFromApiBase(input)
  return { url, apiUrl: client.helpers.ensureApiBase(url), origin: new URL(url).origin }
}

function profileEnvironment(client, profile) {
  if (profile?.provider !== provider) return null
  const base = serverUrl(profile.baseUrl)
  const portal = serverUrl(profile.codeMieUrl)
  if (!base && !portal) return null
  // The provider API URL takes precedence if the profile carries a mismatched portal URL.
  const env = environmentFor(client, base && portal && new URL(base).origin !== new URL(portal).origin
    ? base : portal || base)
  return base ? { ...env, apiUrl: client.helpers.ensureApiBase(base) } : env
}

function profileProject(profile, workspace, environment) {
  if (profile.codeMieProject === null) return null
  const workspaceUrl = serverUrl(workspace?.codeMieUrl)
  return profile.codeMieProject?.trim() || (workspaceUrl && new URL(workspaceUrl).origin === environment.origin
    ? workspace.codeMieProject?.trim() || null : null)
}

async function account(client, environment) {
  if (!serverUrl(environment.apiUrl) || !serverUrl(environment.url)) return null
  const session = await client.auth.resolveSSOAuthForUrl(environment.url)
  if (!session) return null
  const sessionUrl = serverUrl(session.apiUrl)
  if (session.apiUrl && (!sessionUrl || new URL(sessionUrl).origin !== environment.origin)) return null
  const material = client.auth.authMaterial(session)
  try {
    const user = await client.helpers.fetchCodeMieUserInfo(environment.apiUrl, material, {
      followRedirects: false, maxRetries: 0, timeout: 5000
    })
    return { material, projects: client.helpers.accountProjects(user), email: user.username }
  } catch (error) {
    if ([401, 403].includes(error?.statusCode)) return null
    throw new ProfileError('Could not verify the CodeMie sign-in. Try again.')
  }
}

export async function readBudgetScope() {
  const client = await sdk()
  const config = await client.ConfigLoader.loadMultiProviderConfig()
  const profileName = Object.hasOwn(config.profiles, config.activeProfile) ? config.activeProfile : null
  const profile = profileName ? config.profiles[profileName] : null
  const environment = profileEnvironment(client, profile)
  const hasSsoProfiles = Object.values(config.profiles).some(stored => profileEnvironment(client, stored))
  if (!environment) return { environment: null, profileName, project: null, profiles: [], hasSsoProfiles }
  const projects = Object.entries(config.profiles).flatMap(([name, stored]) => {
    const scoped = profileEnvironment(client, stored)
    if (scoped?.apiUrl !== environment.apiUrl) return []
    const project = profileProject(stored, config.workspace, scoped)
    return project ? [{ name, project }] : []
  })
  return { environment, profileName, project: profileProject(profile, config.workspace, environment), profiles: projects, hasSsoProfiles }
}

export async function readBudgetAccount(environment) {
  const client = await sdk()
  const current = await account(client, environment)
  return current && { email: current.email, headers: client.helpers.buildAuthHeaders(current.material) }
}

function findProfile(config, name) {
  if (Object.hasOwn(config.profiles, name)) return config.profiles[name]
  throw new ProfileError('This profile no longer exists.')
}

export function registerProfiles(orca, onChange) {
  let queue = Promise.resolve()

  async function readProfiles(client, input) {
    const config = await client.ConfigLoader.loadMultiProviderConfig()
    const profiles = Object.entries(config.profiles).map(([name, profile]) => {
      const environment = profileEnvironment(client, profile)
      return {
        name,
        environment: environment?.url ?? null,
        provider: profile.provider ?? '',
        subscription: profile.provider === subscriptionProvider,
        project: profile.codeMieProject ?? '',
        model: profile.model ?? '',
        integration: profile.codeMieIntegration?.id ?? ''
      }
    })
    const active = profiles.find(profile => profile.name === config.activeProfile)
    let signedIn = null
    let authError = null
    if (active?.environment) {
      try {
        signedIn = Boolean(await account(client, profileEnvironment(client, config.profiles[active.name])))
      } catch (error) {
        if (input?.manual) authError = error instanceof ProfileError ? error.message : 'Could not verify the CodeMie sign-in.'
      }
    }
    // The Claude login is only worth a process start when the active profile depends on it.
    let claudeSignedIn = null
    if (active?.subscription) {
      claudeSignedIn = await claudeStatus().then(status => status.installed ? status.loggedIn : false, () => null)
    }
    return {
      signedIn, authError, claudeSignedIn,
      activeProfile: Object.hasOwn(config.profiles, config.activeProfile) ? config.activeProfile : null,
      activeEnvironment: active?.environment ?? null,
      profiles
    }
  }

  async function setupEnvironment(client, input) {
    const environment = environmentFor(client, input?.environment)
    const config = await client.ConfigLoader.loadMultiProviderConfig()
    if (input?.edit && Object.hasOwn(config.profiles, input.name)) {
      const current = profileEnvironment(client, config.profiles[input.name])
      if (current?.url === environment.url) return current
    }
    const candidates = Object.values(config.profiles).map(profile => profileEnvironment(client, profile))
      .filter(candidate => candidate?.url === environment.url)
    if (candidates.length && candidates.every(candidate => candidate.apiUrl === candidates[0].apiUrl)) {
      return candidates[0]
    }
    return environment
  }

  async function signIn(client, environment) {
    const result = await new client.CodeMieSSO().authenticate({ codeMieUrl: environment.url, timeout: 100_000, quiet: true })
    if (!result.success) throw new ProfileError('Browser sign-in was not completed. Try again.')
  }

  async function checkEnvironment(client, input, authenticate = false) {
    const environment = await setupEnvironment(client, input)
    if (authenticate) await signIn(client, environment)
    const current = await account(client, environment)
    return { environment: environment.url, signedIn: Boolean(current), projects: current?.projects ?? [] }
  }

  async function projectCatalog(client, input) {
    const environment = await setupEnvironment(client, input)
    const current = await account(client, environment)
    if (!current) throw new ProfileError('Sign in to this CodeMie environment first.')
    const project = input?.project
    if (typeof project !== 'string' || !current.projects.includes(project)) {
      throw new ProfileError('Choose a project available to your CodeMie account.')
    }
    const [models, integrations] = await Promise.all([
      client.models.fetchCodeMieModels(environment.apiUrl, current.material, project),
      client.models.fetchCodeMieIntegrations(environment.apiUrl, current.material)
    ])
    return {
      environment,
      email: current.email,
      models: [...new Set(models)],
      integrations: integrations.filter(item => item.project_name === project)
        .map(({ id, alias }) => ({ id, label: alias || id }))
    }
  }

  async function saveProfile(client, input) {
    const name = profileName(input?.name)
    const catalog = await projectCatalog(client, input)
    if (!catalog.models.includes(input.model)) throw new ProfileError('Choose an available model.')
    const selected = catalog.integrations.find(item => item.id === input.integration)
    if (input.integration && !selected) throw new ProfileError('Choose an available integration.')

    // Chosen before the config is read: the config is loaded, changed and saved without waiting in between.
    const tiers = await client.autoSelectModelTiers(catalog.models, input.model)
    const config = await client.ConfigLoader.loadMultiProviderConfig()
    const previous = input.edit ? findProfile(config, name) : null
    if (previous && !profileEnvironment(client, previous)) {
      throw new ProfileError('Only CodeMie SSO profiles can be edited in this form.')
    }
    if (!input.edit && Object.hasOwn(config.profiles, name)) {
      throw new ProfileError('A profile with this name already exists.')
    }
    config.profiles[name] = {
      ...previous,
      name, provider,
      codeMieUrl: catalog.environment.url,
      baseUrl: catalog.environment.apiUrl,
      codeMieProject: input.project,
      apiKey: 'sso-provided',
      model: input.model,
      ...(profileEnvironment(client, previous)?.apiUrl === catalog.environment.apiUrl &&
      previous.codeMieProject === input.project && previous.model === input.model
        ? {} : { haikuModel: tiers.haikuModel, sonnetModel: tiers.sonnetModel, opusModel: tiers.opusModel })
    }
    if (selected) config.profiles[name].codeMieIntegration = { id: selected.id, alias: selected.label }
    else delete config.profiles[name].codeMieIntegration
    if (Object.keys(config.profiles).length === 1) config.activeProfile = name
    if (catalog.email && !config.userEmail) config.userEmail = catalog.email
    config.workspace ??= {}
    await client.ConfigLoader.saveMultiProviderConfig(config)
  }

  let login

  async function subscriptionAnalytics(client, input) {
    if (!input?.environment) return null
    const environment = await setupEnvironment(client, input)
    const current = await account(client, environment)
    if (!current) throw new ProfileError('Sign in to this CodeMie environment first.')
    if (typeof input.project !== 'string' || !current.projects.includes(input.project)) {
      throw new ProfileError('Choose a project available to your CodeMie account.')
    }
    return { codeMieUrl: environment.url, codeMieProject: input.project, email: current.email }
  }

  async function saveSubscription(client, input) {
    const name = profileName(input?.name)
    const analytics = await subscriptionAnalytics(client, input)
    await saveSubscriptionProfile({ client, name, analytics })
  }

  async function claudeSignIn() {
    if (login) throw new ProfileError('A Claude sign-in is already in progress.')
    login = new AbortController()
    try {
      return await claudeLogin({ signal: login.signal })
    } finally {
      login = undefined
    }
  }

  function register(name, action, changes = false) {
    return orca.panels.handle(name, async input => {
      async function run() {
        try {
          const value = await action(await sdk(), input)
          if (changes) onChange()
          return { ok: true, value }
        } catch (error) {
          return { ok: false, error: error instanceof ProfileError
            ? error.message : 'CodeMie could not complete this action. Try again.' }
        }
      }
      if (!changes) return run()
      const result = queue.then(run)
      queue = result.then(() => undefined, () => undefined)
      return result
    })
  }

  return [
    register('profiles.read', readProfiles),
    register('profiles.login', async (client, input) => {
      await signIn(client, await setupEnvironment(client, input))
      return readProfiles(client, { manual: true })
    }, true),
    register('profiles.environment', checkEnvironment),
    register('profiles.connect', (client, input) => checkEnvironment(client, input, true), true),
    register('profiles.catalog', async (client, input) => {
      const { models, integrations } = await projectCatalog(client, input)
      return { models, integrations }
    }),
    register('profiles.save', async (client, input) => {
      await saveProfile(client, input)
      return readProfiles(client)
    }, true),
    register('profiles.claude.status', () => claudeStatus()),
    register('profiles.claude.login', claudeSignIn),
    register('profiles.claude.cancel', () => {
      login?.abort()
      return null
    }),
    register('profiles.saveSubscription', async (client, input) => {
      await saveSubscription(client, input)
      return readProfiles(client)
    }, true),
    register('profiles.manage', async (client, input) => {
      const name = profileName(input?.name)
      const config = await client.ConfigLoader.loadMultiProviderConfig()
      findProfile(config, name)
      switch (input.action) {
        case 'activate':
          config.activeProfile = name
          await client.ConfigLoader.saveMultiProviderConfig(config)
          break
        case 'rename': {
          const newName = profileName(input.newName)
          if (newName !== name) {
            if (Object.hasOwn(config.profiles, newName)) throw new ProfileError('A profile with this name already exists.')
            await client.ConfigLoader.renameProfile(name, newName)
          }
          break
        }
        case 'delete':
          if (input.confirmName !== name) throw new ProfileError('Confirm which profile to delete.')
          delete config.profiles[name]
          if (config.activeProfile === name) config.activeProfile = Object.keys(config.profiles)[0] ?? ''
          await client.ConfigLoader.saveMultiProviderConfig(config)
          break
        default:
          throw new ProfileError('Unknown profile action.')
      }
      return readProfiles(client)
    }, true)
  ]
}
