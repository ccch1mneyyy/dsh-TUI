/**
 * One ACP agent process serving one session: `initialize`, then
 * `session/new`, `session/load`, or `session/resume`, then one prompt per turn.
 * A non-replaying resume reads history through a separate short-lived loader
 * when supported; the replay and live stream share one translator.
 * ACP has no input queue, so a submission while a turn runs is refused
 * (never queued here and replayed later: the agent would run it twice if the
 * first answer was only lost).
 */
import { homedir } from 'node:os'
import type { BackendHost, OpenTarget } from '../../agent/backend.js'
import { normalizeEnv } from '../shared/cli-discovery.js'
import type { AgentInventory, PermissionDecision, SessionCapabilities } from '../../agent/capabilities.js'
import type { AgentEvent, AgentEventMeta, CommandInfo, ContentBlockView, PermissionRequestView } from '../../agent/events.js'
import type { AgentInput, AgentSession, AgentSessionStatus, CancelCause, CancelReceipt, SubmitPlacement } from '../../agent/session.js'
import { ACP_PROTOCOL_VERSION, type AcpContentBlock, type AcpInitializeResult, type AcpPermissionOutcome, type AcpPermissionRequest, type AcpPromptResult, type AcpSessionState, type AcpSessionUpdate } from './protocol.js'
import { supportsAcpResume, type AcpDiscovery } from './catalog.js'
import { AcpConnection, AcpRpcError, type AcpLaunch } from './rpc.js'
import { AcpTranslator } from './translate.js'
import { AcpConfig, type AcpPickedSettings } from './config.js'
import { createAcpAuth, isAcpAuthRequired } from './auth.js'
import { agyAuthLaunch, agyAuthStderr, authenticateAgy, logoutAgy, requireAgyAuthMethod, selectedAgyAuth, supportsAgyLogout } from './agy-auth.js'
import { agyBypassMode, pickedAgySettings, rememberAgySettings } from './agy.js'
import { acpText } from './text.js'
import { createAcpEventEmitter } from './events.js'

const SETUP_TIMEOUT_MS = 60_000
/** How long an unanswered `session/cancel` waits before terminating the agent. */
const DEFAULT_FORCE_SETTLE_MS = 15_000

const IMAGE_LIMITS = {
  mediaTypes: ['image/png', 'image/jpeg', 'image/gif', 'image/webp'],
  maxImageBytes: 5 * 1024 * 1024,
  maxImagesPerMessage: 8,
  maxMessageImageBytes: 20 * 1024 * 1024,
  maxImageDimension: 8000,
  maxImagePixels: 8000 * 8000,
} as const

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} timed out`)), ms) }),
  ]).finally(() => clearTimeout(timer))
}

const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error)

/**
 * Snapshot `process.env` overlaid with `overlay` while preserving explicit
 * `undefined` unsets so `AcpConnection`'s subsequent `normalizeEnv(process.env, launch.env)`
 * does not re-inherit unset parent variables.
 */
function snapshotLaunchEnv(overlay?: Readonly<Record<string, string | undefined>>): Record<string, string | undefined> {
  const merged: Record<string, string | undefined> = normalizeEnv(process.env, overlay)
  if (overlay !== undefined) {
    for (const [key, value] of Object.entries(overlay)) {
      if (value === undefined) merged[key] = undefined
    }
  }
  return merged
}

export async function openAcpSession(backendId: string, launch: AcpLaunch, target: OpenTarget, host: BackendHost, agentKey: string, discovery: AcpDiscovery): Promise<AgentSession> {
  const cwd = target.kind === 'create' ? target.cwd : target.cwd ?? host.cwd
  const paths = { cwd, home: homedir() }
  const listeners = new Set<(batch: readonly AgentEvent[], meta: AgentEventMeta) => void>()
  const history: AgentEvent[] = []
  const permissions = new Map<string, { readonly view: PermissionRequestView; readonly settle: (outcome: AcpPermissionOutcome) => void }>()
  let status: AgentSessionStatus = 'starting'
  /** The submission whose prompt is being prepared and not yet sent. */
  let preparing: AbortController | undefined
  let cancelTimer: ReturnType<typeof setTimeout> | undefined
  const clearCancel = (): void => {
    clearTimeout(cancelTimer)
    cancelTimer = undefined
  }
  // Buffer setup/replay until history is read or the first subscriber attaches.
  // Subscribing starts live delivery without replaying the earlier seed.
  let seeded = false
  let sessionId = target.kind === 'resume' ? target.sessionId : ''
  let translator = new AcpTranslator(sessionId, paths, agentKey)
  let commands: readonly CommandInfo[] = []
  let permissionSeq = 0
  let authentication: ReturnType<typeof createAcpAuth>
  const agy = agentKey === 'agy'
  const savedMethod = agy ? selectedAgyAuth(host, launch) : undefined
  const selectedLaunch = agy ? agyAuthLaunch(launch, host, savedMethod) : launch
  const initialLaunch = { ...selectedLaunch, env: snapshotLaunchEnv(selectedLaunch.env) }
  const candidates = new Set<AcpConnection>()

  const publish = createAcpEventEmitter(listeners)
  const emit = (events: readonly AgentEvent[], wake: AgentEventMeta['wake'] = 'sync'): void => {
    if (events.length === 0) return
    for (const event of events) if (event.type === 'commands.changed') commands = event.commands
    if (!seeded) {
      history.push(...events)
      return
    }
    publish(events, { replay: false, wake })
  }
  const setStatus = (next: AgentSessionStatus): void => {
    if (next === status || status === 'disposed') return
    status = next
    if (next !== 'starting') emit([{ type: 'session.status', status: next }])
  }
  const config = new AcpConfig((method, params, receive) => {
    const agent = connection
    return agent.request(method, { sessionId, ...params }, result => {
      if (connection !== agent) throw new Error('The agent connection was replaced')
      receive?.(result)
    })
  }, emit, agy ? {
    bypass: agyBypassMode(host),
    picked: settings => {
      try { rememberAgySettings(host, sessionId, settings) } catch (error) { host.warn(`${backendId}: the picked session settings were not saved (${errorText(error)})`) }
    },
  } : {})
  /** Put the conversation's explicit choices back on the new agy process. */
  const restoreSettings = async (picked?: AcpPickedSettings): Promise<void> => {
    try {
      await withTimeout(config.restore(picked), SETUP_TIMEOUT_MS, 'restoring session settings')
    } catch (error) {
      emit([{ type: 'notice', level: 'warning', text: acpText(host.locale(), 'agy-settings-restore-failed', { error: errorText(error) }) }])
    }
  }
  const notification = (method: string, params: unknown): void => {
    if (method !== 'session/update') return
    const { sessionId: target, update } = (params ?? {}) as { sessionId?: unknown; update?: AcpSessionUpdate | null }
    if (target !== sessionId && sessionId !== '') return
    if (typeof update?.sessionUpdate !== 'string') return
    emit([...translator.update(update), ...config.update(update)], update.sessionUpdate === 'agent_message_chunk' || update.sessionUpdate === 'agent_thought_chunk' ? 'frame' : 'sync')
  }

  const request = (method: string, params: unknown): Promise<unknown> => {
    if (method !== 'session/request_permission') return Promise.reject(new AcpRpcError(-32601, `${method} is not supported by this client`))
    const asked = params as AcpPermissionRequest
    // No approval UI exists while restoring history or after the end, and an
    // approval only belongs here for the session this connection opened.
    if (status === 'starting' || status === 'disposed' || asked?.sessionId !== sessionId) return Promise.resolve({ outcome: { outcome: 'cancelled' } })
    // Bypass mode: allowed here, once (a standing rule would outlast the mode).
    const allow = config.bypassed ? asked.options.find(option => option.kind === 'allow_once') : undefined
    if (allow !== undefined) return Promise.resolve({ outcome: { outcome: 'selected', optionId: allow.optionId } })
    const requestId = `${asked.toolCall.toolCallId}:${++permissionSeq}`
    return new Promise<{ outcome: AcpPermissionOutcome }>(resolve => {
      const event = translator.permission(requestId, asked)
      if (event.type !== 'permission.request') return
      permissions.set(requestId, { view: event.request, settle: outcome => resolve({ outcome }) })
      emit([event])
      // A subscriber may answer synchronously while the request is emitted.
      if (permissions.size > 0) setStatus('requires-action')
    })
  }
  const stderr = (line: string): void => host.stderr ? host.stderr(line) : host.debug(`${backendId}: ${line}`)

  let connection: AcpConnection
  const startConnection = (next: AcpLaunch): AcpConnection => {
    const agent = new AcpConnection(next, {
      notification: (method, params) => { if (connection === agent) notification(method, params) },
      request: (method, params) => connection === agent ? request(method, params)
        : method === 'session/request_permission' ? Promise.resolve({ outcome: { outcome: 'cancelled' } })
        : Promise.reject(new AcpRpcError(-32601, `${method} is not supported by this client`)),
      stderr: line => stderr(agy ? agyAuthStderr(next, line) : line),
      exit(info) {
        discovery.connections?.delete(agent)
        if (connection !== agent) return
        clearCancel()
        authentication?.dispose()
        if (status === 'disposed') return
        // Closed before the final events go out, so a listener reacting to them cannot submit.
        status = 'disposed'
        preparing?.abort()
        preparing = undefined
        const message = info.error?.message ?? `agent process exited (${info.signal ?? info.code ?? 'unknown'})`
        emit([...settleAll(), ...translator.promptFailed(message), { type: 'notice', level: 'error', text: message }, { type: 'session.status', status: 'disposed' }])
      },
    })
    return agent
  }
  connection = startConnection(initialLaunch)

  // A function, so a check after an await is not narrowed by the claim above it.
  const disposed = (): boolean => status === 'disposed'

  function settleAll(): AgentEvent[] {
    const pending = [...permissions]
    // Retire ownership before emitting: a synchronous listener may answer a
    // stale question, but must not settle it twice or restore running status.
    permissions.clear()
    return pending.map<AgentEvent>(([requestId, pending]) => {
      pending.settle({ outcome: 'cancelled' })
      return { type: 'permission.settled', requestId, outcome: 'cancelled' }
    })
  }

  let init: AcpInitializeResult
  const initialize = (agent: AcpConnection): Promise<AcpInitializeResult> =>
    withTimeout(agent.request<AcpInitializeResult>('initialize', {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'dsh-agent-backends', version: host.appVersion ?? '0' },
    }, result => {
      // The agent answers with the version it chose; a different one cannot be spoken here.
      if (result?.protocolVersion !== ACP_PROTOCOL_VERSION) throw new Error(`${backendId} answered with ACP protocol version ${String(result?.protocolVersion)}; this client supports ${ACP_PROTOCOL_VERSION}`)
    }), SETUP_TIMEOUT_MS, 'initialize')
  // ACP's stdio server shape; every ACP agent must accept stdio servers.
  const mcpServers = (host.mcpServers ?? []).map(server => ({
    name: server.name,
    command: server.command,
    args: [...server.args],
    env: Object.entries(server.env ?? {}).map(([name, value]) => ({ name, value })),
  }))
  try {
    init = await initialize(connection)
    discovery.init = init
    if (agy && savedMethod === 'gemini-api-key') {
      requireAgyAuthMethod(init, savedMethod)
      await withTimeout(connection.request('authenticate', { methodId: savedMethod }), SETUP_TIMEOUT_MS, 'authenticate')
    }
    if (target.kind === 'create') {
      await withTimeout(connection.request<AcpSessionState>('session/new', { cwd: target.cwd, mcpServers }, state => {
        sessionId = typeof state.sessionId === 'string' ? state.sessionId : ''
        translator = new AcpTranslator(sessionId, paths, agentKey)
        emit(config.seed(state))
      }), SETUP_TIMEOUT_MS, 'session/new')
    } else {
      const params = { sessionId: target.sessionId, cwd: target.cwd ?? host.cwd, mcpServers }
      // Replay ends, and the setup state applies, where the response arrives:
      // after the replayed updates and before any later notification.
      const loaded = (state: AcpSessionState): void => emit([...translator.replayEnd(), ...config.seed(state)])
      if (supportsAcpResume(init)) {
        if (init.agentCapabilities?.loadSession === true) {
          const replay = new AcpConnection(initialLaunch, { notification, request, stderr: line => stderr(agy ? agyAuthStderr(initialLaunch, line) : line), exit() {} })
          try {
            await initialize(replay)
            if (agy && savedMethod === 'gemini-api-key') await withTimeout(replay.request('authenticate', { methodId: savedMethod }), SETUP_TIMEOUT_MS, 'authenticate')
            await withTimeout(replay.request('session/load', params, loaded), SETUP_TIMEOUT_MS, 'session/load')
          } finally {
            await replay.close()
          }
        }
        // Fields the resume answer omits keep what the load (and later updates) set.
        await withTimeout(connection.request<AcpSessionState>('session/resume', params, state => emit(config.seed(state))), SETUP_TIMEOUT_MS, 'session/resume')
      } else {
        if (init.agentCapabilities?.loadSession !== true) throw new Error(`${backendId} cannot resume a saved session`)
        await withTimeout(connection.request('session/load', params, loaded), SETUP_TIMEOUT_MS, 'session/load')
      }
    }
  } catch (error) {
    await connection.close()
    if (isAcpAuthRequired(error)) throw new Error(acpText(host.locale(), agy ? 'agy-open-required' : 'auth-open-required'))
    if (agy && error instanceof Error) throw new Error(agyAuthStderr(initialLaunch, error.message))
    throw error
  }
  if (sessionId === '') {
    await connection.close()
    throw new Error(`${backendId}: session/new returned no session id`)
  }
  if (agy && target.kind === 'resume') {
    await restoreSettings(pickedAgySettings(host, sessionId))
    if (disposed()) throw new Error(`${backendId}: the agent process exited while the session opened`)
  }

  const head: AgentEvent[] = [{ type: 'session.ready', sessionId, cwd, model: config.model ?? '', ...(init.agentInfo?.version ? { backendVersion: init.agentInfo.version } : {}) }]
  history.unshift(...head)
  status = 'idle'
  authentication = createAcpAuth(init.authMethods, {
    locale: () => host.locale(), idle: () => status === 'idle',
    authenticate: (methodId, ask) => agy
      ? authenticateAgy(methodId, launch, host, ask, async (next, id, signal, confirmed) => {
        const env = snapshotLaunchEnv(next.env)
        const candidate = startConnection({ ...next, env })
        candidates.add(candidate)
        const abort = (): void => { void candidate.close().catch(() => host.warn(acpText(host.locale(), 'agy-auth-failed'))) }
        signal.addEventListener('abort', abort, { once: true })
        let previous: AcpConnection | undefined
        try {
          const candidateInit = await initialize(candidate)
          signal.throwIfAborted()
          await candidate.request('authenticate', { methodId: id })
          signal.throwIfAborted()
          if (disposed()) throw new Error('The session is closed')
          const resume = supportsAcpResume(candidateInit) ? 'session/resume'
            : candidateInit.agentCapabilities?.loadSession === true ? 'session/load' : undefined
          if (resume === undefined) throw new Error('The agent cannot restore the existing session')
          await withTimeout(candidate.request<AcpSessionState>(resume, { sessionId, cwd, mcpServers }, state => {
            if (disposed()) throw new Error('The session is closed')
            if (state.sessionId !== undefined && state.sessionId !== sessionId) throw new Error('The agent returned a different session')
            // Adopt exactly where the restore reply arrives. Any replay before
            // it is ignored; subsequent live updates belong to this process.
            const releaseQuestion = confirmed()
            previous = connection
            candidates.add(previous)
            discovery.connections?.delete(previous)
            clearCancel()
            connection = candidate
            init = candidateInit
            discovery.init = init
            discovery.connections ??= new Map()
            discovery.connections.set(connection, { init, host, env })
            const settled = [...settleAll(), ...translator.connectionReplaced()]
            status = 'idle'
            emit([...settled, ...config.seed(state), { type: 'session.status', status: 'idle' }])
            releaseQuestion()
          }), SETUP_TIMEOUT_MS, resume)
          await restoreSettings()
        } finally {
          signal.removeEventListener('abort', abort)
          if (connection !== candidate) await candidate.close()
          candidates.delete(candidate)
          if (previous !== undefined) {
            try { await previous.close(); candidates.delete(previous) }
            catch { host.warn(acpText(host.locale(), 'agy-close-failed')) }
          }
        }
      })
      : connection.request('authenticate', { methodId }),
    ...(agy ? { interactive: true, ...(supportsAgyLogout(init) ? { logout: () => logoutAgy(connection, init, host) } : {}) } : {}),
    emit,
  })

  const images = init.agentCapabilities?.promptCapabilities?.image === true

  async function promptBlocks(input: AgentInput, signal: AbortSignal): Promise<AcpContentBlock[]> {
    const blocks: AcpContentBlock[] = []
    for (const block of input.blocks ?? []) {
      if (block.type === 'text' && block.text) blocks.push({ type: 'text', text: block.text })
    }
    if (blocks.length === 0) blocks.push({ type: 'text', text: input.text })
    if (images) {
      for (const image of input.images ?? []) {
        const bytes = await image.read(signal)
        signal.throwIfAborted()
        blocks.push({ type: 'image', data: Buffer.from(bytes).toString('base64'), mimeType: image.mediaType ?? 'image/png' })
      }
    }
    return blocks
  }

  const capabilities: SessionCapabilities = {
    native: {},
    // Startup confirms which servers were supplied, not whether they connected.
    inventory: () => Promise.resolve<AgentInventory>({
      mcpServers: mcpServers.map(server => ({ name: server.name, status: 'pending', scope: null })),
      skills: [],
      subagents: [],
      instructionFiles: [],
    }),
    ...(authentication === undefined ? {} : { auth: authentication.capability, ...(authentication.questions === undefined ? {} : { questions: authentication.questions }) }),
    permissions: {
      respond(requestId: string, decision: PermissionDecision) {
        const pending = permissions.get(requestId)
        if (pending === undefined) return
        permissions.delete(requestId)
        const wanted = decision.kind === 'reject' ? 'reject' : decision.kind
        const option = decision.kind === 'allow-always' && decision.optionId !== undefined
          ? pending.view.options.find(o => o.id === decision.optionId)
          : pending.view.options.find(o => o.kind === wanted)
        pending.settle(option === undefined ? { outcome: 'cancelled' } : { outcome: 'selected', optionId: option.id })
        emit([{ type: 'permission.settled', requestId, outcome: option === undefined ? 'cancelled' : decision.kind === 'reject' ? 'rejected' : decision.kind }])
        if (permissions.size === 0 && status === 'requires-action') setStatus('running')
      },
      pending: () => [...permissions.values()].map(p => p.view),
    },
    commands: { list: () => Promise.resolve(commands) },
    ...(images ? { images: { limits: IMAGE_LIMITS } } : {}),
    get models() { return config.models },
    get modes() { return config.modes },
    get effort() { return config.effort },
  }

  if (connection.alive) {
    discovery.connections ??= new Map()
    discovery.connections.set(connection, { init, host, env: initialLaunch.env })
  }
  return {
    ref: { backendId, sessionId },
    cwd,
    get status() { return status },
    capabilities,
    history() {
      seeded = true
      return Promise.resolve([...history])
    },
    subscribe(listener) {
      listeners.add(listener)
      seeded = true
      return () => { listeners.delete(listener) }
    },
    async submit(input: AgentInput, placement: SubmitPlacement) {
      if (status === 'disposed') return { accepted: false, reason: 'disposed', dropped: true }
      if (status !== 'idle' || authentication?.busy || placement === 'steer') return { accepted: false, reason: 'busy', dropped: true }
      // Claim the session before the first await, so a second submission in
      // the same tick is refused too.
      status = 'running'
      const preparation = new AbortController()
      preparing = preparation
      let prompt: AcpContentBlock[]
      try {
        prompt = await promptBlocks(input, preparation.signal)
      } catch (error) {
        if (disposed()) return { accepted: false, reason: 'disposed', dropped: true }
        if (preparing !== preparation) return { accepted: false, reason: 'cancelled', dropped: true }
        preparing = undefined
        if (status === 'running') status = 'idle'
        return { accepted: false, reason: errorText(error), dropped: true }
      }
      // The session may have ended, or the input been withdrawn, while the images were read.
      if (disposed()) return { accepted: false, reason: 'disposed', dropped: true }
      if (preparing !== preparation) return { accepted: false, reason: 'cancelled', dropped: true }
      preparing = undefined
      const blocks: readonly ContentBlockView[] = input.blocks ?? [{ type: 'text', text: input.text }]
      const started: AgentEvent[] = [...translator.userPrompt(input.clientMessageId, input.text, blocks, input.images), { type: 'session.status', status: 'running' }]
      // The session is idle again by the time a listener sees `turn.end`.
      let finished = false
      const finish = (events: readonly AgentEvent[]): void => {
        clearCancel()
        finished = true
        const settled = settleAll()
        if (status === 'disposed') return emit([...settled, ...events])
        status = 'idle'
        emit([...settled, ...events, { type: 'session.status', status: 'idle' }])
      }
      const failed = (error: unknown): void => {
        if (!isAcpAuthRequired(error)) return finish(translator.promptFailed(errorText(error)))
        authentication?.required()
        const message = acpText(host.locale(), authentication === undefined ? 'auth-open-required' : 'auth-required')
        finish([...translator.promptFailed(message), { type: 'notice', level: 'error', text: message }])
      }
      // The reply closes the turn before the next line from the agent is read,
      // so output sent right after it opens a turn of its own.
      void connection.request<AcpPromptResult>('session/prompt', { sessionId, prompt }, result => finish(translator.promptEnd(result)), failed)
        .catch((error: unknown) => { if (!finished) failed(error) })
      // An observer can cancel synchronously: its notification must follow this prompt.
      emit(started)
      return { accepted: true }
    },
    cancel(_cause: CancelCause): Promise<CancelReceipt> {
      if (preparing !== undefined) {
        // Not sent yet: withdraw it here, the agent never saw it.
        preparing.abort()
        preparing = undefined
        if (status === 'running') status = 'idle'
      } else if (status === 'running' || status === 'requires-action') {
        connection.notify('session/cancel', { sessionId })
        // A notification has no RPC reply; only the prompt's end releases the turn.
        const agent = connection
        if (cancelTimer === undefined) {
          cancelTimer = setTimeout(() => {
            cancelTimer = undefined
            if (connection !== agent || status === 'disposed') return
            host.warn(`${backendId}: session/cancel timed out; terminating agent`)
            void agent.close().catch((error: unknown) => agent.finish({
              code: null,
              signal: null,
              error: error instanceof Error ? error : new Error(String(error)),
            }))
          }, DEFAULT_FORCE_SETTLE_MS)
          cancelTimer.unref?.()
        }
        emit(settleAll())
      }
      return Promise.resolve({ stillQueued: [], outcome: 'confirmed' })
    },
    async dispose() {
      clearCancel()
      discovery.connections?.delete(connection)
      // An exited process already disposed the session; candidates may remain.
      if (status !== 'disposed') {
        authentication?.dispose()
        status = 'disposed'
        preparing?.abort()
        preparing = undefined
        emit(settleAll())
        listeners.clear()
      }
      await Promise.all([connection.close(), ...[...candidates].map(candidate => candidate.close())])
    },
  }
}
