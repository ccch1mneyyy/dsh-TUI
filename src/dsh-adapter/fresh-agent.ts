import { Context } from '@deepseek-ai/cordis'
import type { AgentHandle, AgentSetup, CreateAgentOptions } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import { snapshotLiveSessionEvents } from './compat/liveSession.js'
import { concreteService, outsideActivation } from './host-access.js'
import { isJsonlPersistence, JSONL_PERSISTENCE } from './sessions/jsonl-provider.js'

interface SessionWriter {
  readonly id: string
  append(events: readonly SessionEvent[]): Promise<void>
  flush(): Promise<void>
  close(): Promise<void>
}

interface JsonlPersistence {
  /** Up to 0.2.2 only; 0.2.3+ instances carry no name. */
  readonly name?: string
  readonly ctx: Context
  create(header: SessionHeader, options?: unknown): Promise<SessionWriter>
  readonly open: unknown
}

/** Whether the mounted persistence is the official JSONL backend with its write handles. */
function isJsonlWriter(service: JsonlPersistence | undefined): service is JsonlPersistence {
  return service !== undefined && typeof service.open === 'function' && isJsonlPersistence(service)
}

type AgentCreator = { create(options: CreateAgentOptions): Promise<AgentHandle> }
type FilteredSession = Session & { [Context.filter]?: (ctx: Context) => boolean }

const captures = new WeakMap<JsonlPersistence, {
  receivers: Map<string, (writer: SessionWriter) => void>
  restore(): void
}>()

/** Capture only this factory's public write handle; concurrent creates share one tap. */
function captureWriter(source: JsonlPersistence, id: string, receive: (writer: SessionWriter) => void): () => void {
  let capture = captures.get(source)
  if (capture === undefined) {
    const descriptor = Object.getOwnPropertyDescriptor(source, 'create')
    const create = source.create
    const receivers = new Map<string, (writer: SessionWriter) => void>()
    const tapped: JsonlPersistence['create'] = async function (this: JsonlPersistence, header, options) {
      const writer = await create.call(this, header, options)
      receivers.get(writer.id)?.(writer)
      return writer
    }
    source.create = tapped
    capture = {
      receivers,
      restore() {
        if (source.create === tapped) {
          if (descriptor === undefined) delete (source as Partial<JsonlPersistence>).create
          else Object.defineProperty(source, 'create', descriptor)
        }
        captures.delete(source)
      },
    }
    captures.set(source, capture)
  }
  if (capture.receivers.has(id)) throw new Error(`dsh-tui: fresh session "${id}" is already being created`)
  capture.receivers.set(id, receive)
  return () => {
    capture.receivers.delete(id)
    if (capture.receivers.size === 0) capture.restore()
  }
}

interface SessionEntryStore {
  readonly ctx: Context
  enter(session: Session): unknown
}

const entryCaptures = new WeakMap<SessionEntryStore, {
  receivers: Map<string, (ctx: Context, session: FilteredSession) => void>
  restore(): void
}>()

/** Install the filter before newer stores snapshot it into their event carrier. */
function captureSessionEntry(store: SessionEntryStore, id: string, receive: (ctx: Context, session: FilteredSession) => void): () => void {
  let capture = entryCaptures.get(store)
  if (capture === undefined) {
    const descriptor = Object.getOwnPropertyDescriptor(store, 'enter')
    const enter = store.enter
    const receivers = new Map<string, (ctx: Context, session: FilteredSession) => void>()
    const tapped: SessionEntryStore['enter'] = function (this: SessionEntryStore, session) {
      receivers.get(String(session.id))?.(this.ctx, session)
      return enter.call(this, session)
    }
    store.enter = tapped
    capture = {
      receivers,
      restore() {
        if (store.enter === tapped) {
          if (descriptor === undefined) delete (store as Partial<SessionEntryStore>).enter
          else Object.defineProperty(store, 'enter', descriptor)
        }
        entryCaptures.delete(store)
      },
    }
    entryCaptures.set(store, capture)
  }
  if (capture.receivers.has(id)) throw new Error(`dsh-tui: fresh session "${id}" is already entering the store`)
  capture.receivers.set(id, receive)
  return () => {
    capture.receivers.delete(id)
    if (capture.receivers.size === 0) capture.restore()
  }
}

/**
 * Per-session policy facts that are pure event-folded state: held out of JSONL
 * until further activity and safe to replay verbatim into an unseeded
 * fork/rewind child after creation.
 */
export const REPLAYABLE_POLICY_EVENTS: ReadonlySet<string> = new Set([
  'permission/preset',
  'sandbox/mode',
  'approval/policy',
  'plan/mode',
  'model/selection',
  'team/mode',
])

/**
 * Initialization and session-policy facts held until the session has further
 * activity. Includes deferral-only events that `latestPolicyFacts` does not
 * blindly replay into unseeded fork/rewind children:
 * - `agent-preset/selected`: branch preset inheritance already runs through
 *   `composePreset()` + `meta.agentPreset`; raw replay without recomposing
 *   `child.ctx` desyncs fallback or rosterless sessions and adds spurious
 *   preset-switch notices on `/rewind`.
 * - `subagent/model-selection-policy`: deployment-level snapshot logged at
 *   creation on older DSH lines (retired in 0.3.0 in favor of live settings).
 */
export const INITIAL_POLICY_EVENTS: ReadonlySet<string> = new Set([
  ...REPLAYABLE_POLICY_EVENTS,
  'agent-preset/selected',
  'subagent/model-selection-policy',
])

/** The command envelope a session-policy switch runs through. */
const POLICY_ACTIVITY_EVENTS: ReadonlySet<string> = new Set(['command/run', 'command/done'])

/** Source-less legacy messages and explicit user messages count as human input. */
export function isHumanSource(source: unknown): boolean {
  if (source === undefined || source === null) return true
  if (typeof source !== 'object') return false
  return (source as Record<string, unknown>)['kind'] === 'user'
}

/** Policy commands also emit command envelopes and nonhuman inbox notices. */
export function isPolicyPlaneActivity(event: SessionEvent): boolean {
  if (INITIAL_POLICY_EVENTS.has(event.type) || POLICY_ACTIVITY_EVENTS.has(event.type)) return true
  if (event.type !== 'agent/inbox/spliced') return false
  const inserted = (event.data as { readonly inserted?: unknown } | undefined)?.inserted
  if (!Array.isArray(inserted)) return false
  for (const message of inserted) {
    if (message === null || typeof message !== 'object') continue
    const entry = message as Record<string, unknown>
    if (entry['role'] === 'user' && isHumanSource(entry['source'])) return false
  }
  return true
}

const unstoredSessions = new WeakSet<Session>()

// A fork's workspace ownership follows its first successful JSONL append.
// A discarded, never-written session must also stay unregistered if a late
// factory continuation tries to attach it after the writer closed.
export interface WorkspaceLease {
  ready: Promise<void>
  attach(): Promise<boolean>
  release(): void
}
type PrepareWorkspace = () => WorkspaceLease | undefined
interface WorkspacePublication {
  expectRegistry?: boolean
  prepare?: PrepareWorkspace
  lease?: WorkspaceLease
  writing?: boolean
  closed?: boolean
}
const pendingWorkspace = new WeakMap<Session, WorkspacePublication>()

export function deferFreshWorkspace(session: Session, prepare: PrepareWorkspace, expectRegistry = false): boolean {
  const pending = pendingWorkspace.get(session)
  if (pending === undefined) return false
  if (!pending.closed && pending.prepare === undefined) {
    pending.prepare = prepare
    pending.expectRegistry = expectRegistry
    // An agent/created listener can start the first append before the fork
    // factory returns. Claim its live provider even while that append awaits.
    if (pending.writing) pending.lease = prepare()
  }
  return true
}

/** Initialization-only fresh session with no persistence requested yet. */
export function isUnstoredFreshSession(session: Session | undefined): boolean {
  return session !== undefined && unstoredSessions.has(session)
}

/** Keep initial policy facts live, but route them to JSONL only with subsequent work. */
function deferInitialPolicy(ctx: Context, session: FilteredSession, writer: SessionWriter, source: JsonlPersistence): void {
  if (session.seq !== 0) return
  const providerFiber = concreteService(source.ctx.fiber)
  // 0.2.1 publishes the service from a child; its named parent owns live
  // routing so it can outlive consumer unloads. Older providers route on the
  // service fiber itself. Never suppress the root's unrelated observers.
  const parentFiber = concreteService(providerFiber.parent.fiber)
  const routingFiber = parentFiber.name === JSONL_PERSISTENCE ? parentFiber : providerFiber
  const descriptor = Object.getOwnPropertyDescriptor(session, Context.filter)
  const originalFilter = session[Context.filter]
  const flush = writer.flush
  const close = writer.close
  let deferred = true
  let started = false
  let failed = false
  let storedCount = 0
  let draining: Promise<void> | undefined
  const start = (): void => {
    started = true
    unstoredSessions.delete(session)
  }
  const filter = (listener: Context): boolean =>
    (originalFilter?.call(session, listener) ?? true) &&
    (!deferred || concreteService(listener.fiber) !== routingFiber)
  let stopEvents: (() => void) | undefined
  let stopFlush: (() => void) | undefined
  let workspaceWrite: Promise<boolean> | undefined
  const workspace: WorkspacePublication = {}
  const release = (): void => {
    workspace.closed = true
    workspace.prepare = undefined
    deferred = false
    stopEvents?.()
    stopFlush?.()
    if (session[Context.filter] === filter) {
      if (descriptor === undefined) delete session[Context.filter]
      else Object.defineProperty(session, Context.filter, descriptor)
    }
    if (writer.flush === guardedFlush) writer.flush = flush
    if (writer.close === guardedClose) writer.close = close
  }
  // Live routing stays paused throughout the asynchronous handoff. Any events
  // arriving during append are part of the next suffix, never duplicated by
  // the backend's own router. A failed suffix remains available for a flush retry.
  const drain = (): Promise<void> => draining ??= (async () => {
    while (deferred) {
      const events = snapshotLiveSessionEvents(session)
      const suffix = events.slice(storedCount)
      if (suffix.length === 0) {
        // Let the provider route later events while flush/close still join the
        // first workspace write. Neither can finish ahead of that registration.
        deferred = false
        failed = false
        break
      }
      if (storedCount === 0) {
        workspace.writing = true
        workspace.lease = workspace.prepare?.()
        try {
          if (workspace.lease !== undefined) await workspace.lease.ready
          await writer.append(suffix)
        } catch (error) {
          workspace.lease?.release()
          workspace.lease = undefined
          throw error
        } finally { workspace.writing = false }
        // The factory can supply its lease during append. Consume it only
        // after the first suffix succeeds; a failure must allow a fresh retry.
        const lease = workspace.lease
        // A known registry may be between providers when the first suffix lands.
        if (lease !== undefined) workspaceWrite = lease.attach()
        else if (!workspace.expectRegistry) workspace.prepare = undefined
        workspace.lease = undefined
      } else {
        await writer.append(suffix)
      }
      storedCount = events.length
    }
    if (workspace.closed) return
    // JSONL routing now belongs to the provider. Retry only the registry on
    // the next event or flush, with the provider that owns that attempt.
    if (workspace.prepare !== undefined && storedCount > 0) {
      if (workspaceWrite === undefined) {
        const lease = workspace.prepare()
        if (lease === undefined) return
        workspaceWrite = lease.attach()
      }
      try {
        if (!await workspaceWrite) return
      } finally { workspaceWrite = undefined }
    }
    if (storedCount > 0) pendingWorkspace.delete(session)
    release()
  })().finally(() => { draining = undefined })

  const guardedFlush = async (): Promise<void> => {
    // Projection checkpoints flush on creation; only later activity publishes the session.
    if (!started) return
    await drain()
    await flush.call(writer)
  }
  const guardedClose = async (): Promise<void> => {
    // The provider can unload before the Agent scope. Its handle close must
    // wait for the suffix still being handed off, while idle policy is discarded.
    const failures: unknown[] = []
    try { if (started) await drain() } catch (error) { failures.push(error) }
    try { await close.call(writer) } catch (error) { failures.push(error) }
    finally { release() }
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) throw new AggregateError(failures, `dsh-tui: fresh session "${session.id}" close failed`)
  }

  ctx.effect(() => {
    unstoredSessions.add(session)
    pendingWorkspace.set(session, workspace)
    session[Context.filter] = filter
    writer.flush = guardedFlush
    writer.close = guardedClose
    return async () => {
      try { if (started) await drain() }
      finally { release() }
    }
  }, 'dsh-tui fresh session policy')
  stopEvents = ctx.on('session/event', (subject, event) => {
    if (subject !== session || (!started && isPolicyPlaneActivity(event))) return
    start()
    if (failed || draining !== undefined) return
    void drain().catch((error: unknown) => {
      failed = true
      ctx.logger.warn(`dsh-tui: fresh session "${session.id}" write failed (events retained for flush): ${String(error)}`)
    })
  }, { prepend: true })
  stopFlush = ctx.on('session/flush', subject => subject === session ? writer.flush() : undefined)
}

/**
 * Startup and `/new` use an unseeded DSH session. Permission initialization
 * alone must not publish a stored conversation; all facts still belong to
 * the real Session, and the official JSONL writer owns their eventual storage.
 */
export async function createFreshAgent(ctx: Context, agents: AgentCreator, options: CreateAgentOptions): Promise<AgentHandle> {
  const service = ctx.get('sessionPersistence') as JsonlPersistence | undefined
  // Legacy id-addressed stores and custom providers retain their own routing.
  if (!isJsonlWriter(service)) {
    return outsideActivation(() => agents.create(options))
  }
  const source = concreteService(service)
  let writer: SessionWriter | undefined
  let deferred = false
  const defer = (owner: Context, session: FilteredSession): void => {
    if (deferred || writer === undefined || session.seq !== 0) return
    deferInitialPolicy(owner, session, writer, source)
    deferred = true
  }
  const stopCapture = captureWriter(source, String(options.sessionId), value => { writer = value })
  let stopEntry = (): void => {}
  const setup: AgentSetup = async (agentCtx, agent) => {
    const commit = await options.setup?.(agentCtx, agent)
    if (commit === undefined) { defer(agentCtx, agent.session); return }
    // Older stores do not capture a carrier at entry; retain their original
    // post-commit fallback. New stores already own the gate before setup.
    return { commit() { commit.commit(); defer(agentCtx, agent.session) } }
  }
  try {
    const sessions = ctx.get('sessions') as SessionEntryStore | undefined
    if (typeof sessions?.enter === 'function') {
      stopEntry = captureSessionEntry(concreteService(sessions), String(options.sessionId), defer)
    }
    // The Host factory and its existing event observers are not the TUI row
    // that requested this agent. Nested plugins establish their own activation
    // tokens, so their root-capability and stale-generation guards stay active.
    return await outsideActivation(() => agents.create({ ...options, setup }))
  } finally {
    try { stopEntry() } finally { stopCapture() }
  }
}
