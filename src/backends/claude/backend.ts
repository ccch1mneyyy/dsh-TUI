/**
 * The Claude Agent backend: detection (SDK importable? executable found?
 * validated versions? a credential?), session creation and resume with the
 * credential plan of auth.ts, and the offline session catalog (catalog.ts).
 *
 * Resume: the session's record is looked up (its recorded working
 * directory is where the CLI must run), its model-visible transcript and
 * subagent transcripts are read and replayed (replay.ts), and only then is
 * the CLI started with `resume` — the replay fixes the turn / sequence
 * numbering the live session continues from. An unknown id or a transcript
 * the CLI refuses fails loudly; nothing falls back to a fresh session.
 */
import { randomUUID } from 'node:crypto'
import { isAbsolute, normalize } from 'node:path'
import type { AgentBackend, BackendDetection, BackendHost, OpenTarget } from '../../agent/backend.js'
import type { AgentSession } from '../../agent/session.js'
import { claudeText, installClaudeLocale } from './text.js'
import { CLAUDE_BACKEND_ID, CLAUDE_BACKEND_LABEL, cliVersionDrift, sdkVersionDrift, VALIDATED_SDK_VERSION, claudeResumeCommand } from './contract.js'
import { CLAUDE_OAUTH_PROVIDER, ClaudeChannelConflictError, channelMissingCredential, detectClaudeAuth, originHost, refreshFailureDebugDetail, refreshFailureStatus, resolveClaudeAuth, type ClaudeChannelConnectionInput, type ClaudeRouteSettings } from './auth.js'
import { createClaudeCatalog } from './catalog.js'
import { resolveStartPermissionMode, type StartPermissionMode } from './options.js'
import { fileClaudePrefs, memoryClaudePrefs, type ClaudePrefs } from './prefs.js'
import { buildClaudeEnv, probeClaudeVersion, resolveClaudeExecutable, type ClaudeExecutable } from './process.js'
import { normalizeEnv } from '../shared/cli-discovery.js'
import { activeProfileOf, fileClaudeChannels, memoryClaudeChannels, type ClaudeChannelProfile, type ClaudeChannels } from './channels.js'
import { fileClaudeChannelTokens, type ClaudeChannelTokens } from '../shared/channel-tokens.js'
import { replayClaudeTranscript, type ClaudeReplay, type ClaudeSubagentTranscript } from './replay.js'
import { installedSdkVersion, loadClaudeSdk, type ClaudeSessionStoreSdk } from './sdk.js'
import { openClaudeSession } from './session.js'
import { claudeConfigDir } from './transcript-file.js'
import { errorText } from './narrow.js'

/** The user-facing refresh failure: a fixed sentence, the HTTP status at most. */
function refreshFailedNotice(error: unknown): string {
  // A channel connection the session must not run on says so itself: the
  // refusal sentence is already the actionable one.
  if (error instanceof ClaudeChannelConflictError) return error.message
  const status = refreshFailureStatus(error)
  return claudeText('claude-auth-refresh-failed', { detail: status === undefined ? '' : claudeText('claude-auth-refresh-status', { status }) })
}

/** The settings credentials a channel connection replaces (named in a
 *  notice; a value never is). */
const SUPERSEDED_CREDENTIAL_KEYS: readonly string[] = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']

/** The first non-empty value of `key` in an env record, the name matched
 *  case-insensitively (auth.ts's `valuesOf` rule). */
function firstNonEmpty(env: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const upper = key.toUpperCase()
  for (const [name, value] of Object.entries(env)) {
    if (name.toUpperCase() === upper && typeof value === 'string' && value !== '') return value
  }
  return undefined
}

/**
 * The start notices of an active channel profile against the effective
 * settings `env`: a base URL that differs from the settings' (cc-switch),
 * and which settings credentials the channel replaces this session (key
 * names only, never values).
 */
export function channelStartNotices(
  channel: Pick<ClaudeChannelProfile, 'name' | 'baseUrl' | 'tokenRef'>,
  settingsEnv: Readonly<Record<string, unknown>>,
): string[] {
  const notices: string[] = []
  const settingsUrl = firstNonEmpty(settingsEnv, 'ANTHROPIC_BASE_URL')
  if (channel.baseUrl !== undefined && settingsUrl !== undefined && settingsUrl !== channel.baseUrl) {
    notices.push(claudeText('channel-conn-settings-mismatch', { name: channel.name }))
  }
  if (channel.baseUrl !== undefined || channel.tokenRef !== undefined) {
    const superseded = SUPERSEDED_CREDENTIAL_KEYS.filter(key => firstNonEmpty(settingsEnv, key) !== undefined)
    if (superseded.length > 0) notices.push(claudeText('channel-conn-creds-superseded', { keys: superseded.join(', ') }))
  }
  return notices
}

/**
 * The start notices of the resolved permission mode. A remembered bypass
 * that was not carried into this session is said once and forgotten, so
 * the next start resolves quietly.
 */
export function startModeNotices(start: StartPermissionMode, prefs: Pick<ClaudePrefs, 'write'>): string[] {
  const notices: string[] = []
  if (start.downgradedFrom !== undefined) notices.push(claudeText('claude-start-mode-downgraded', { mode: start.downgradedFrom }))
  // The developer override is never silent: a live-test leftover in the
  // environment would otherwise change every approval without a trace.
  if (start.source === 'env') notices.push(claudeText('claude-start-mode-env', { mode: start.mode }))
  if (start.bypassNotCarried === true) {
    prefs.write({ permissionMode: null })
    notices.push(claudeText('claude-start-mode-bypass-not-carried'))
  }
  if (start.ignoredOverride !== undefined) notices.push(claudeText('claude-start-mode-env-ignored', { mode: start.ignoredOverride }))
  return notices
}

/**
 * Where a persisted session lives and what it replays as. Throws (with a
 * user-facing sentence) when the store has no such session.
 */
export async function loadClaudeTranscript(
  sdk: Pick<ClaudeSessionStoreSdk, 'getSessionInfo' | 'getSessionMessages' | 'listSubagents' | 'getSubagentMessages'>,
  target: { readonly sessionId: string; readonly cwd?: string },
  fallbackCwd: string,
  debug: (message: string) => void = () => undefined,
): Promise<{ readonly cwd: string; readonly replay: ClaudeReplay }> {
  const info = (target.cwd === undefined ? undefined : await sdk.getSessionInfo(target.sessionId, { dir: target.cwd }))
    ?? await sdk.getSessionInfo(target.sessionId)
  if (info === undefined) throw new Error(claudeText('claude-resume-not-found', { id: target.sessionId }))
  const cwd = info.cwd ?? target.cwd ?? fallbackCwd
  const [messages, subagentIds] = await Promise.all([
    sdk.getSessionMessages(target.sessionId, { dir: cwd, includeSystemMessages: true }),
    sdk.listSubagents(target.sessionId, { dir: cwd }),
  ])
  const subagents = new Map<string, ClaudeSubagentTranscript>()
  await Promise.all(subagentIds.map(async agentId => {
    const transcript = await sdk.getSubagentMessages(target.sessionId, agentId, { dir: cwd })
    // parent_agent_id: the agent that spawned this
    // child — null/absent = a depth-1 child (main loop) or old-format
    // metadata, never an orphan to drop. The transcript is keyed by the
    // delegating call when the messages carry one, and by the child's own
    // id as well, so replay can heal a nesting whose call attribution the
    // store never recorded.
    const parentAgent = transcript.find(message => typeof message.parent_agent_id === 'string')?.parent_agent_id
    const entry: ClaudeSubagentTranscript = { agentId, messages: transcript, ...(typeof parentAgent === 'string' ? { parentAgentId: parentAgent } : {}) }
    const parent = transcript.find(message => typeof message.parent_tool_use_id === 'string')?.parent_tool_use_id
    if (typeof parent === 'string') subagents.set(parent, entry)
    if (!subagents.has(agentId)) subagents.set(agentId, entry)
  }))
  const title = info.customTitle?.trim()
  const replay = replayClaudeTranscript(messages, { cwd, subagents, ...(title === undefined || title === '' ? {} : { title }), debug })
  return { cwd, replay }
}

/**
 * The catalog of the local session store (the SDK loads on first use).
 *
 * The catalog is a static property of the backend (no session is open when
 * the browser calls it), so it cannot be handed a host the way `open()` is;
 * it reads the one `detect()`/`open()` captured, exactly like codex's
 * catalog host. Both run before anything can list sessions (the boot probe
 * detects every registered backend), and when neither has run there is no
 * directory to take: `lastUsed` reads as empty and `snapshotKey` declines
 * disk caching, rather than this backend guessing a path (D2).
 */
let catalogHost: BackendHost | undefined

/** The prefs store of the captured host, or undefined when no host has been
 *  seen yet (see {@link catalogHost}). */
const catalogPrefs = (): ClaudePrefs | undefined => {
  const dir = catalogHost?.dataDir
  const host = catalogHost
  return dir === undefined || host === undefined ? undefined : fileClaudePrefs(dir, message => host.debug(message))
}

/** Remember the host of the most recent detect / open: the catalog's only way
 *  to reach this backend's own directory without a host parameter, and where
 *  this backend's copy takes its language from (read live, so a `/lang`
 *  switch applies to the next string). */
const rememberHost = (host: BackendHost): void => {
  catalogHost = host
  installClaudeLocale(host.locale)
}

/**
 * The channel profile's connection, its token read from the credential
 * store; undefined when it shapes no spawn (no profile, a model mapping, a
 * token reference the store no longer holds). A custom endpoint the profile
 * gives no credential (no token, a dangling ref, no credential key in its
 * env) never spawns; the refusal says where to add the token.
 */
function channelConnectionOf(profile: ClaudeChannelProfile | undefined, tokens: ClaudeChannelTokens): ClaudeChannelConnectionInput | undefined {
  if (profile === undefined) return undefined
  const token = profile.tokenRef === undefined ? undefined : tokens.read(profile.tokenRef)
  if (profile.baseUrl === undefined && token === undefined && Object.keys(profile.env ?? {}).length === 0) return undefined
  const connection: ClaudeChannelConnectionInput = {
    ...(profile.baseUrl === undefined ? {} : { baseUrl: profile.baseUrl }),
    ...(token === undefined ? {} : { token }),
    ...(profile.env === undefined ? {} : { env: profile.env }),
  }
  if (channelMissingCredential(connection)) {
    throw new ClaudeChannelConflictError(claudeText('claude-channel-token-missing', { name: profile.name, host: originHost(profile.baseUrl ?? '') }))
  }
  return connection
}

function hostClaudeEnv(host: BackendHost): Record<string, string> {
  return host.env === undefined ? normalizeEnv(process.env) : normalizeEnv(process.env, host.env)
}

/** Reuse the winning probe; explicit env paths still need their first probe. */
async function resolvedCliProbe(
  executable: ClaudeExecutable,
  host: BackendHost,
  env: NodeJS.ProcessEnv,
): Promise<{ readonly version?: string; readonly diagnostic?: string }> {
  if (executable.version !== undefined) return { version: executable.version }
  if (executable.diagnostic !== undefined) return { diagnostic: executable.diagnostic }
  if (executable.path === undefined) return {}
  const probe = await probeClaudeVersion(executable.path, host.appVersion, env)
  return {
    ...(probe.version === undefined ? {} : { version: probe.version }),
    ...(probe.version === undefined && probe.diagnostic !== undefined ? { diagnostic: probe.diagnostic } : {}),
  }
}

/** Best-effort CLI note for an SDK-missing hint; preserves CLI metadata for UIs. */
async function foundClaudeCli(host: BackendHost, env: NodeJS.ProcessEnv): Promise<{
  readonly executable: ClaudeExecutable
  readonly hint?: string
  readonly version?: string
  readonly diagnostic?: string
} | undefined> {
  try {
    const executable = await resolveClaudeExecutable(env, {
      ...(host.executableOverride === undefined ? {} : { executableOverride: host.executableOverride }),
      cwd: host.cwd,
      ...(host.appVersion === undefined ? {} : { appVersion: host.appVersion }),
    })
    if (executable.path === undefined) {
      if (executable.candidatePath === undefined) return undefined
      return {
        executable,
        ...(executable.diagnostic === undefined ? {} : { diagnostic: executable.diagnostic }),
      }
    }
    const probed = await resolvedCliProbe(executable, host, env)
    const hint = probed.version === undefined
      ? claudeText('claude-sdk-missing-found-cli-path', { path: executable.path })
      : claudeText('claude-sdk-missing-found-cli', { version: probed.version, path: executable.path })
    return {
      executable,
      hint,
      ...(probed.version === undefined ? {} : { version: probed.version }),
      ...(probed.diagnostic === undefined ? {} : { diagnostic: probed.diagnostic }),
    }
  } catch (error) {
    host.debug(`claude: native CLI probe failed (${errorText(error)})`)
    return undefined
  }
}

export const claudeBackend: AgentBackend = {
  id: CLAUDE_BACKEND_ID,
  descriptor: { label: CLAUDE_BACKEND_LABEL },

  /** What is installed and whether it is the validated pair. Never throws. */
  async detect(host: BackendHost): Promise<BackendDetection> {
    rememberHost(host)
    const env = hostClaudeEnv(host)
    try {
      await loadClaudeSdk()
    } catch (error) {
      host.debug(`claude: SDK import failed (${errorText(error)})`)
      // A local CLI does not remove the SDK requirement.
      const missing = claudeText('claude-sdk-missing', { version: VALIDATED_SDK_VERSION })
      const found = await foundClaudeCli(host, env)
      if (found === undefined) {
        return { installed: false, status: 'not-installed', cliFound: false, hint: missing }
      }
      if (found.executable.path !== undefined) {
        return {
          installed: false,
          status: 'needs-component',
          cliFound: true,
          executablePath: found.executable.path,
          ...(found.executable.installSource === undefined ? {} : { source: found.executable.installSource }),
          ...(found.executable.offPath === undefined ? {} : { offPath: found.executable.offPath }),
          hint: found.hint === undefined ? missing : `${missing}\n${found.hint}`,
          ...(found.version === undefined ? {} : { version: found.version }),
          ...(found.diagnostic === undefined ? {} : { diagnostic: found.diagnostic }),
        }
      }
      const overrideMissing = found.executable.installSource === 'override'
      return {
        installed: false,
        status: 'broken',
        cliFound: !overrideMissing,
        ...(found.executable.candidatePath === undefined ? {} : { executablePath: found.executable.candidatePath }),
        ...(found.executable.installSource === undefined ? {} : { source: found.executable.installSource }),
        ...(found.executable.offPath === undefined ? {} : { offPath: found.executable.offPath }),
        ...(found.diagnostic === undefined ? {} : { diagnostic: found.diagnostic }),
        hint: missing,
      }
    }
    let auth: 'ok' | 'missing' | 'unknown' = 'unknown'
    let authHint: string | undefined
    try {
      const active = host.dataDir === undefined ? undefined : activeProfileOf(fileClaudeChannels(host.dataDir, host.debug).read())
      const connection = channelConnectionOf(active, fileClaudeChannelTokens(undefined, host.debug))
      // A channel connection replaces the ambient credentials, and open()
      // never adds the dsh-auth login alongside it.
      auth = connection === undefined
        ? await detectClaudeAuth(env, host.oauthCredential?.(CLAUDE_OAUTH_PROVIDER))
        : await detectClaudeAuth((await resolveClaudeAuth(buildClaudeEnv({ appVersion: host.appVersion, base: env }), undefined, { channel: connection })).env, undefined)
    } catch (error) {
      if (error instanceof ClaudeChannelConflictError) {
        auth = 'missing'
        authHint = error.message
      } else {
        host.debug(`claude: credential detection failed (${errorText(error)})`)
      }
    }
    try {
      const executable = await resolveClaudeExecutable(env, {
        ...(host.executableOverride === undefined ? {} : { executableOverride: host.executableOverride }),
        cwd: host.cwd,
        ...(host.appVersion === undefined ? {} : { appVersion: host.appVersion }),
      })
      if (host.executableOverride !== undefined && host.executableOverride.trim() !== '') {
        if (executable.path === undefined) {
          return {
            installed: false,
            status: 'broken',
            cliFound: false,
            auth,
            ...(executable.candidatePath === undefined ? {} : { executablePath: executable.candidatePath }),
            source: 'override',
            offPath: false,
            ...(executable.diagnostic === undefined ? {} : { diagnostic: executable.diagnostic, hint: executable.diagnostic }),
          }
        }
        if (executable.version === undefined) {
          const diagnostic = executable.diagnostic ?? 'Configured Claude executable failed version check'
          return {
            installed: false,
            status: 'broken',
            cliFound: true,
            auth,
            executablePath: executable.path,
            source: 'override',
            offPath: false,
            diagnostic,
            hint: diagnostic,
          }
        }
      }
      const probed = await resolvedCliProbe(executable, host, env)
      const version = probed.version
      const drift = cliVersionDrift(version) ?? sdkVersionDrift(installedSdkVersion())
      const source = executable.path === undefined ? 'native' : (executable.installSource ?? 'path')
      // The picker never blocks on a missing credential (the probe cannot see
      // a settings-file env or an apiKeyHelper), and `/login` plus
      // `/channel` work in-session: offer the sign-in-after-start note.
      return {
        installed: true,
        status: 'ready',
        cliFound: true,
        source,
        offPath: executable.offPath ?? false,
        ...(executable.path === undefined ? {} : { executablePath: executable.path }),
        auth,
        loginInSession: true,
        ...(version === undefined ? {} : { version }),
        ...(drift === undefined ? {} : { drift }),
        ...(auth === 'missing' ? { hint: authHint ?? claudeText('claude-auth-missing-hint') } : {}),
      }
    } catch (error) {
      host.debug(`claude: detection failed (${errorText(error)})`)
      return { installed: true, status: 'ready', cliFound: true, auth, loginInSession: true }
    }
  },

  launch: {
    sessionPrefs: host => {
      // The launcher asks before a session exists, so this store is built from
      // the host it is handed. A host that hands over no directory keeps
      // nothing: there is simply no remembered session to resume (D-3's
      // feature-detect, never a path this backend guessed — D2).
      const prefs = host.dataDir === undefined ? memoryClaudePrefs() : fileClaudePrefs(host.dataDir, host.debug)
      return {
        lastSession: () => prefs.read().lastSession,
        setLastSession: sessionId => { prefs.write({ lastSession: sessionId }) },
        touch: sessionId => { prefs.touch(sessionId) },
        forget: sessionId => { prefs.forget(sessionId) },
      }
    },
    resumeCommand: claudeResumeCommand,
  },

  catalog: createClaudeCatalog({
    loadSdk: loadClaudeSdk,
    cwd: () => process.cwd(),
    lastUsed: () => catalogPrefs()?.read().lastUsed ?? {},
    snapshotKey: () => {
      const home = claudeConfigDir(process.env)
      return isAbsolute(home) ? JSON.stringify(['claude', normalize(home)]) : undefined
    },
  }),

  /** Create a session in `target.cwd` (an explicit session id, so the TUI
   *  knows it before the CLI's first `init`), or resume a persisted one. */
  async open(target: OpenTarget, host: BackendHost): Promise<AgentSession> {
    rememberHost(host)
    let sdk: Awaited<ReturnType<typeof loadClaudeSdk>>
    try {
      sdk = await loadClaudeSdk()
    } catch (error) {
      host.debug(`claude: SDK import failed (${errorText(error)})`)
      throw new Error(claudeText('claude-sdk-missing', { version: VALIDATED_SDK_VERSION }))
    }
    const resumed = target.kind === 'resume'
      ? await loadClaudeTranscript(sdk, target, host.cwd, message => host.debug(message))
      : undefined
    const cwd = resumed?.cwd ?? (target.kind === 'create' ? target.cwd : host.cwd)
    // The backend-scoped prefs: the remembered model / effort / permission
    // picks. One store for the whole open — the start resolution reads the
    // mode here, the session's controls keep writing all three later. A host
    // that hands over no directory keeps them in memory for this process
    // (D-3's feature-detect): nothing is written to a path of our choosing.
    const prefs: ClaudePrefs = host.dataDir === undefined
      ? memoryClaudePrefs()
      : fileClaudePrefs(host.dataDir, message => host.debug(message))
    const effectiveEnv = hostClaudeEnv(host)
    const [executable, start] = await Promise.all([
      resolveClaudeExecutable(effectiveEnv, {
        ...(host.executableOverride === undefined ? {} : { executableOverride: host.executableOverride }),
        cwd,
        ...(host.appVersion === undefined ? {} : { appVersion: host.appVersion }),
      }),
      resolveStartPermissionMode(sdk, cwd, effectiveEnv, prefs.read().permissionMode),
    ])
    const sdkVersion = installedSdkVersion()
    // The credential: a dsh-auth login wins (refreshed now if
    // it is about to expire), else the environment, else the local login.
    const credentials = host.oauthCredential?.(CLAUDE_OAUTH_PROVIDER)
    const baseEnv = buildClaudeEnv({ appVersion: host.appVersion, base: effectiveEnv })
    // The route decides whether the subscription token may be injected at
    // all (auth.ts): the CLI applies the settings' `env`, so a base URL set
    // in ~/.claude/settings.json counts like one in the environment.
    const settings = async (): Promise<ClaudeRouteSettings> =>
      (await sdk.resolveSettings({ cwd, settingSources: ['user', 'project', 'local'] })).effective as ClaudeRouteSettings
    const channels: ClaudeChannels = host.dataDir === undefined
      ? memoryClaudeChannels({ channels: [] })
      : fileClaudeChannels(host.dataDir, message => host.debug(message))
    const tokens: ClaudeChannelTokens = fileClaudeChannelTokens(undefined, message => host.debug(message))
    // Capture the connection once: channel edits and token rotations belong
    // to the next session, not a replacement CLI in this one.
    const activeAtStart = activeProfileOf(channels.read())
    const connection = channelConnectionOf(activeAtStart, tokens)
    // Model labels describe this connection, while same-connection edits
    // remain live. Capture before settings/auth await: active may change
    // while this session is opening. Keep only the last observed mapping
    // if its profile is later removed or repointed at another connection.
    const connectionEnv = Object.entries(connection?.env ?? {})
    const sameConnection = (profile: ClaudeChannelProfile): boolean =>
      profile.baseUrl === connection?.baseUrl
      && (profile.tokenRef === undefined ? undefined : tokens.read(profile.tokenRef)) === connection?.token
      && Object.keys(profile.env ?? {}).length === connectionEnv.length
      && connectionEnv.every(([key, value]) => profile.env?.[key] === value)
    let modelProfileId = activeAtStart?.id
    let modelSource = activeAtStart === undefined ? undefined : { models: activeAtStart.models, tiers: activeAtStart.tiers }
    const currentModelSource = () => {
      const data = channels.read()
      const active = activeProfileOf(data)
      const profile = active !== undefined && sameConnection(active)
        ? active : data.channels.find(channel => channel.id === modelProfileId)
      if (profile !== undefined && sameConnection(profile)) {
        modelProfileId = profile.id
        modelSource = { models: profile.models, tiers: profile.tiers }
      }
      return modelSource
    }
    const startNotices: string[] = []
    // Once per start: which base URL wins this session (the profile's; the
    // settings file keeps its own for a plain `claude` run) and which
    // settings credentials the channel replaces (names only).
    try {
      const effective = await settings()
      const settingsEnv = typeof effective.env === 'object' && effective.env !== null ? effective.env as Record<string, unknown> : {}
      if (activeAtStart !== undefined) startNotices.push(...channelStartNotices(activeAtStart, settingsEnv))
    } catch {
      // The notices are informational; an unreadable settings file has
      // already failed closed in the route gate below.
    }
    let plan: Awaited<ReturnType<typeof resolveClaudeAuth>>
    try {
      plan = await resolveClaudeAuth(baseEnv, credentials, { settings, ...(connection === undefined ? {} : { channel: connection }) })
    } catch (error) {
      // A channel connection that must not run (an apiKeyHelper conflict)
      // refuses the start: never a silent fallback to ambient credentials
      // or an anonymous request.
      if (error instanceof ClaudeChannelConflictError) throw error
      // A failed refresh must not stop the start: the session runs on the
      // environment or the local login, and says why. The debug log gets a
      // fixed failure category and at most the HTTP status: the refresh
      // error can carry the OAuth endpoint's response body, which may echo
      // request material (auth.ts contract).
      host.debug(`claude: dsh-auth refresh failed (${refreshFailureDebugDetail(error)})`)
      startNotices.push(refreshFailedNotice(error))
      plan = await resolveClaudeAuth(baseEnv, undefined, { settings })
    }
    startNotices.push(...startModeNotices(start, prefs))
    if (sdkVersionDrift(sdkVersion) !== undefined) startNotices.push(claudeText('claude-sdk-drift', { version: sdkVersion ?? '', validated: VALIDATED_SDK_VERSION }))
    return openClaudeSession({
      sdk,
      store: sdk,
      cwd,
      sessionId: target.kind === 'resume' ? target.sessionId : randomUUID(),
      ...(resumed === undefined ? {} : { resume: resumed.replay }),
      start,
      executable,
      env: baseEnv,
      auth: {
        plan,
        // A reconnect re-reads the environment and settings, keeping this
        // session's channel connection. After an authentication failure the
        // refused token is refreshed only if dsh-auth still holds it
        // (compare-and-swap); `/login` uses the stored credential as is.
        renew: renewal => resolveClaudeAuth(buildClaudeEnv({ appVersion: host.appVersion, base: hostClaudeEnv(host) }), credentials, {
          settings,
          ...(renewal.rejected === undefined ? {} : { rejected: renewal.rejected }),
          ...(connection === undefined ? {} : { channel: connection }),
        }),
        failureNotice: refreshFailedNotice,
      },
      prefs,
      channels,
      modelSource: currentModelSource,
      host,
      ...(sdkVersion === undefined ? {} : { sdkVersion }),
      startNotices,
    })
  },
}
