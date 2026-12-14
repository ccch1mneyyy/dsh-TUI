/**
 * One ACP agent process serving one session: `initialize`, then
 * `session/new` or `session/load`, then one `session/prompt` per turn.
 * ACP has no input queue, so a submission while a turn runs is refused
 * (never queued here and replayed later: the agent would run it twice if the
 * first answer was only lost).
 */
import type { BackendHost, OpenTarget } from '../../agent/backend.js'
import type { PermissionDecision, SessionCapabilities } from '../../agent/capabilities.js'
import type { AgentEvent, AgentEventMeta, CommandInfo, ContentBlockView, PermissionRequestView } from '../../agent/events.js'
import type { AgentInput, AgentSession, AgentSessionStatus, CancelCause, CancelReceipt, SubmitPlacement } from '../../agent/session.js'
import { ACP_PROTOCOL_VERSION, type AcpContentBlock, type AcpInitializeResult, type AcpPermissionOutcome, type AcpPermissionRequest, type AcpPromptResult, type AcpSessionState, type AcpSessionUpdate } from './protocol.js'
import { AcpConnection, AcpRpcError, type AcpLaunch } from './rpc.js'
import { AcpTranslator } from './translate.js'

const INITIALIZE_TIMEOUT_MS = 60_000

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
type Listener = (batch: readonly AgentEvent[], meta: AgentEventMeta) => void

export async function openAcpSession(backendId: string, launch: AcpLaunch, target: OpenTarget, host: BackendHost): Promise<AgentSession> {
  const listeners = new Set<Listener>()
  const publications: { events: readonly AgentEvent[]; wake: AgentEventMeta['wake']; audience: readonly Listener[] }[] = []
  let publishing = false
  const history: AgentEvent[] = []
  const permissions = new Map<string, { readonly view: PermissionRequestView; readonly settle: (outcome: AcpPermissionOutcome) => void }>()
  let status: AgentSessionStatus = 'starting'
  // Everything before the first `history()` read is its seed; after it,
  // events go to the subscribers (read history, then subscribe, in one tick).
  let seeded = false
  let sessionId = target.kind === 'resume' ? target.sessionId : ''
  let translator = new AcpTranslator(sessionId)
  let commands: readonly CommandInfo[] = []
  let permissionSeq = 0
  let preparing: { readonly controller: AbortController; announced: boolean } | undefined

  const emit = (events: readonly AgentEvent[], wake: AgentEventMeta['wake'] = 'sync'): void => {
    if (events.length === 0) return
    for (const event of events) if (event.type === 'commands.changed') commands = event.commands
    if (!seeded) {
      history.push(...events)
      return
    }
    // A listener can cancel or submit synchronously. Finish this batch's
    // audience before delivering any batch emitted by those callbacks.
    publications.push({ events, wake, audience: [...listeners] })
    if (publishing) return
    publishing = true
    try {
      for (const batch of publications) {
        for (const listener of batch.audience) listener(batch.events, { replay: false, wake: batch.wake })
      }
    } finally {
      publications.length = 0
      publishing = false
    }
  }
  const setStatus = (next: AgentSessionStatus): void => {
    if (next === status) return
    status = next
    if (next !== 'starting') emit([{ type: 'session.status', status: next }])
  }

  const connection = new AcpConnection(launch, {
    notification(method, params) {
      if (method !== 'session/update') return
      const { sessionId: target, update } = params as { sessionId: string; update: AcpSessionUpdate }
      if (target !== sessionId && sessionId !== '') return
      const events = translator.update(update)
      emit(events, update.sessionUpdate === 'agent_message_chunk' || update.sessionUpdate === 'agent_thought_chunk' ? 'frame' : 'sync')
    },
    request(method, params) {
      if (method !== 'session/request_permission') return Promise.reject(new AcpRpcError(-32601, `${method} is not supported by this client`))
      const request = params as AcpPermissionRequest
      const requestId = `${request.toolCall.toolCallId}:${++permissionSeq}`
      return new Promise<{ outcome: AcpPermissionOutcome }>(resolve => {
        const event = translator.permission(requestId, request)
        if (event.type !== 'permission.request') return
        permissions.set(requestId, { view: event.request, settle: outcome => resolve({ outcome }) })
        emit([event])
        setStatus('requires-action')
      })
    },
    stderr: line => host.stderr?.(line) ?? host.debug(`${backendId}: ${line}`),
    exit(info) {
      settleAll()
      if (status === 'disposed') return
      const message = info.error?.message ?? `agent process exited (${info.signal ?? info.code ?? 'unknown'})`
      emit([...translator.promptFailed(message), { type: 'notice', level: 'error', text: message }])
      setStatus('disposed')
    },
  })

  function settleAll(): void {
    for (const [requestId, pending] of permissions) {
      pending.settle({ outcome: 'cancelled' })
      emit([{ type: 'permission.settled', requestId, outcome: 'cancelled' }])
    }
    permissions.clear()
  }

  let init: AcpInitializeResult
  let state: AcpSessionState
  try {
    init = await withTimeout(connection.request<AcpInitializeResult>('initialize', {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'dsh-agent-backends', version: host.appVersion ?? '0' },
    }), INITIALIZE_TIMEOUT_MS, 'initialize')
    if (target.kind === 'create') {
      state = await connection.request<AcpSessionState>('session/new', { cwd: target.cwd, mcpServers: [] })
      sessionId = state.sessionId ?? ''
      translator = new AcpTranslator(sessionId)
    } else {
      if (init.agentCapabilities?.loadSession !== true) throw new Error(`${backendId} cannot resume a saved session`)
      state = await connection.request<AcpSessionState>('session/load', { sessionId: target.sessionId, cwd: target.cwd ?? host.cwd, mcpServers: [] })
      emit(translator.replayEnd())
    }
  } catch (error) {
    await connection.close()
    throw error
  }
  if (sessionId === '') {
    await connection.close()
    throw new Error(`${backendId}: session/new returned no session id`)
  }

  const cwd = target.kind === 'create' ? target.cwd : target.cwd ?? host.cwd
  let modelId = state.models?.currentModelId
  let modeId = state.modes?.currentModeId
  const head: AgentEvent[] = [{ type: 'session.ready', sessionId, cwd, model: modelId ?? '', ...(init.agentInfo?.version ? { backendVersion: init.agentInfo.version } : {}) }]
  if (modeId !== undefined) head.push({ type: 'mode.changed', modeId })
  history.unshift(...head)
  status = 'idle'

  const images = init.agentCapabilities?.promptCapabilities?.image === true

  async function promptBlocks(input: AgentInput, signal: AbortSignal): Promise<AcpContentBlock[]> {
    signal.throwIfAborted()
    const blocks: AcpContentBlock[] = [{ type: 'text', text: input.text }]
    if (images) {
      for (const image of input.images ?? []) {
        signal.throwIfAborted()
        const bytes = await image.read(signal)
        signal.throwIfAborted()
        blocks.push({ type: 'image', data: Buffer.from(bytes).toString('base64'), mimeType: image.mediaType ?? 'image/png' })
      }
    }
    return blocks
  }

  const capabilities: SessionCapabilities = {
    native: {},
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
    ...(state.models ? {
      models: {
        list: () => Promise.resolve((state.models?.availableModels ?? []).map(m => ({ id: m.modelId, label: m.name, ...(m.description ? { description: m.description } : {}) }))),
        current: () => ({ model: modelId ?? '' }),
        async set(ref) {
          try {
            await connection.request('session/set_model', { sessionId, modelId: ref.model })
          } catch (error) {
            return { kind: 'refused', reason: errorText(error) }
          }
          modelId = ref.model
          emit([{ type: 'model.changed', model: ref.model, source: 'user' }])
          return { kind: 'switched' }
        },
      },
    } : {}),
    ...(state.modes ? {
      modes: {
        list: () => (state.modes?.availableModes ?? []).map(m => ({ id: m.id, label: m.name, ...(m.description ? { description: m.description } : {}) })),
        current: () => modeId ?? '',
        async set(id: string) {
          await connection.request('session/set_mode', { sessionId, modeId: id })
          modeId = id
          emit([{ type: 'mode.changed', modeId: id }])
        },
      },
    } : {}),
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
      return () => { listeners.delete(listener) }
    },
    async submit(input: AgentInput, placement: SubmitPlacement) {
      if (status === 'disposed') return { accepted: false, reason: 'disposed', dropped: true }
      if (status !== 'idle' || placement === 'steer' || placement === 'followup') return { accepted: false, reason: 'busy', dropped: true }
      // Claim the session before the first await, so a second submission in
      // the same tick is refused too.
      status = 'running'
      const preparation = { controller: new AbortController(), announced: false }
      preparing = preparation
      const signal = preparation.controller.signal
      let abortRead!: () => void
      const cancelled = new Promise<never>((_, reject) => {
        abortRead = () => reject(new Error('cancelled'))
        signal.addEventListener('abort', abortRead, { once: true })
      })
      let prompt: AcpContentBlock[]
      try {
        // A reader may ignore AbortSignal. Withdrawal must not wait for it;
        // the race also consumes a later rejection from that abandoned read.
        prompt = await Promise.race([promptBlocks(input, signal), cancelled])
      } catch (error) {
        if (preparing === preparation) {
          preparing = undefined
          if (status === 'running') status = 'idle'
        }
        return { accepted: false, reason: errorText(error), dropped: true }
      } finally {
        signal.removeEventListener('abort', abortRead)
      }
      if (preparing !== preparation) return { accepted: false, reason: 'cancelled', dropped: true }
      const blocks: readonly ContentBlockView[] = input.blocks ?? [{ type: 'text', text: input.text }]
      preparation.announced = true
      emit([...translator.userPrompt(input.clientMessageId, input.text, blocks), { type: 'session.status', status: 'running' }])
      // A synchronous subscriber can cancel while the local input is emitted.
      if (preparing !== preparation) return { accepted: false, reason: 'cancelled', dropped: true }
      preparing = undefined
      // The session is idle again by the time a listener sees `turn.end`.
      const finish = (events: readonly AgentEvent[]): void => {
        settleAll()
        if (status === 'disposed') return emit(events)
        status = 'idle'
        emit([...events, { type: 'session.status', status: 'idle' }])
      }
      connection.request<AcpPromptResult>('session/prompt', { sessionId, prompt }).then(
        result => finish(translator.promptEnd(result)),
        (error: unknown) => finish(translator.promptFailed(errorText(error))),
      )
      return { accepted: true }
    },
    cancel(_cause: CancelCause): Promise<CancelReceipt> {
      if (preparing !== undefined) {
        const pending = preparing
        preparing = undefined
        const events = pending.announced ? translator.promptEnd({ stopReason: 'cancelled' }) : []
        if (status !== 'disposed') {
          status = 'idle'
          emit([...events, { type: 'session.status', status: 'idle' }])
        }
        pending.controller.abort()
      } else if (status === 'running' || status === 'requires-action') {
        connection.notify('session/cancel', { sessionId })
        settleAll()
      }
      return Promise.resolve({ stillQueued: [], outcome: 'confirmed' })
    },
    async dispose() {
      if (status === 'disposed') return
      settleAll()
      status = 'disposed'
      listeners.clear()
      await connection.close()
    },
  }
}
