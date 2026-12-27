/**
 * DSH backend session: one `Agent` (plus the `AgentHandle` that owns its
 * lifetime, when this process created or resumed it) presented as an
 * `AgentSession`. Each session has its own `createDshTranslator` instance, so
 * translator state (frame fence, open calls) lives as long as the session.
 * Inbox, status and compaction-stream bus events become `pending.changed`,
 * `session.status` and `compaction.progress`.
 *
 * DSH features that have no typed capability yet reach the agent through
 * `capabilities.native.dsh` (only `src/dsh-adapter/**` may read it).
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import { createUserMessage, MessageId, type ContentBlock, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { AgentEvent, AgentEventMeta, PendingItem } from '../../agent/events.js'
import type { AgentInput, AgentSession, AgentSessionStatus, CancelCause, SubmitPlacement } from '../../agent/session.js'
import { t } from '../../i18n.js'
import { isTokenDelta, tokenDeltaChars } from '../channel/usage.js'
import type { ToolsRegistryLike } from '../channel/types.js'
import { snapshotLiveSessionEvents } from '../compat/liveSession.js'
import { createDshTranslator, type DshTranslator } from './translate.js'

declare module '../../agent/capabilities.js' {
  interface DshNative {
    /** The live DSH agent this session drives. */
    readonly agent: Agent
    /** The lifetime handle, when this session owns the agent's lifetime;
     *  absent for a borrowed registry agent (agent-view attachment). */
    readonly handle: AgentHandle | undefined
    /** The plugin context the session's listeners are installed on. */
    readonly ctx: Context
    /** Raw durable events of the main session, in arrival order. Raw
     *  listeners registered before `subscribe` run before the projector sees
     *  the same event. */
    subscribeRaw(listener: (event: SessionEvent) => void): () => void
    /** The durable session log snapshot (`/trace`, fold restore, seeds). */
    rawHistory(): readonly SessionEvent[]
    /**
     * Synchronously translate a durable replay seed with this session's
     * translator. The channel's adoption transactions replay inside a
     * synchronous tail, which the async `history()` cannot serve.
     */
    translateReplay(events: readonly SessionEvent[]): readonly AgentEvent[]
    /** Forget the translator's per-session state (paired with a projector reset). */
    resetTranslation(): void
    /** The dsh-tools presenters, scoped to this session's agent. */
    readonly presentCallView: DshTranslator['presentCallView']
    readonly presentResultView: DshTranslator['presentResultView']
  }
}

/** What a DSH session wraps: an owned handle, or an agent plus the handle
 *  this process holds for it (`undefined` = a borrowed registry agent). */
export type DshSessionTarget = AgentHandle | { readonly agent: Agent; readonly handle: AgentHandle | undefined }

const SYNC: AgentEventMeta = { replay: false, wake: 'sync' }
const FRAME: AgentEventMeta = { replay: false, wake: 'frame' }
const QUIET: AgentEventMeta = { replay: false, wake: 'none' }

/** Shape-probed `Agent.wake()` (`0.4.0+`): resume inbox work an external
 *  `cancel(..., { keepInbox: true })` left parked after the driver went idle.
 *  Old hosts lack the method and stay inert. */
function wakePreservedInbox(agent: Agent): void {
  const target = agent as unknown as {
    readonly status?: string
    readonly wake?: unknown
    readonly inbox?: { readonly nextTurn?: readonly unknown[]; readonly nextStep?: readonly unknown[] }
  }
  if (target.status !== 'idle' || typeof target.wake !== 'function') return
  const pending = (Array.isArray(target.inbox?.nextTurn) ? target.inbox.nextTurn.length : 0)
    + (Array.isArray(target.inbox?.nextStep) ? target.inbox.nextStep.length : 0)
  if (pending === 0) return
  try {
    ;(target.wake as () => void).call(agent)
  } catch {
    // Optional host capability: a wake failure must not break status delivery.
  }
}

// The borrowed form always names its `handle` slot (possibly undefined);
// anything else is the handle itself.
const isHandle = (target: DshSessionTarget): target is AgentHandle => !('handle' in target)

/** Whether a value is an `AgentSession` rather than a raw DSH agent. */
export function isAgentSession(value: unknown): value is AgentSession {
  return typeof value === 'object' && value !== null &&
    typeof (value as { subscribe?: unknown }).subscribe === 'function' &&
    typeof (value as { capabilities?: unknown }).capabilities === 'object'
}

/**
 * Wrap a DSH agent (and the handle that owns it, if any) as an
 * `AgentSession`. Creating the wrapper acquires nothing: listeners exist only
 * while `subscribe`/`subscribeRaw` subscriptions are live, and only `dispose()`
 * releases the handle.
 *
 * `screenOutlivesContext`: the screen showing this session lives longer than
 * `ctx` (the entry's screen over its profile row), so when `ctx` unloads the
 * screen holds this session's queued inputs, and the agent must not run them.
 */
export function createDshSession(ctx: Context, target: DshSessionTarget, options: { readonly screenOutlivesContext?: boolean } = {}): AgentSession {
  const agent = target.agent
  const handle = isHandle(target) ? target : target.handle
  // The tools registry is read lazily, once per session, on the first
  // presenter call, so wrapping an agent touches no host service.
  let tools: { readonly registry: ToolsRegistryLike | undefined } | undefined
  const translatorDeps = {
    tools: () => (tools ??= { registry: ctx.get('tools') as ToolsRegistryLike | undefined }).registry,
    scope: () => agent,
    attachments: () => ctx.get('attachments'),
  }
  const translator = createDshTranslator(translatorDeps)
  let disposed = false
  /** Inputs this session queued that the inbox has not claimed or discarded. */
  const pending = new Map<string, PendingItem>()
  /** Set while this session's own call (a cancel, a retraction) drops queued
   *  inputs: the inbox reports those discards synchronously, inside the call.
   *  Any other discard is the kernel's own (the agent's teardown, a hook or
   *  parent cancel). */
  let dropping = false
  const dropOwn = <T>(drop: () => T): T => {
    dropping = true
    try { return drop() } finally { dropping = false }
  }

  // A targeted withdrawal owns only its own discard. Synchronous subscribers
  // may claim or discard a different input before inbox.remove returns.
  const retracting = new Set<string>()
  const removePending = (id: string): boolean => {
    retracting.add(id)
    try {
      const removed = agent.inbox.remove(MessageId(id))
      if (removed) pending.delete(id)
      return removed
    } finally {
      retracting.delete(id)
    }
  }

  /**
   * One `session/event` listener per subscription period, shared by raw and
   * translated subscribers. Raw subscribers (the DSH extensions) see each
   * main-session event before the translated batch reaches the projector, and
   * the bus only ever sees one foreground listener. A removed install is
   * inert.
   */
  const rawListeners = new Set<(event: SessionEvent) => void>()
  const eventListeners = new Set<(event: SessionEvent) => void>()
  let eventTap: { dispose(): void } | undefined
  const tapEvents = (): void => {
    if (eventTap !== undefined) return
    let live = true
    const dispose = ctx.on('session/event', (subject, event) => {
      if (!live || subject !== agent.session) return
      for (const listener of [...rawListeners]) listener(event)
      for (const listener of [...eventListeners]) listener(event)
    })
    eventTap = { dispose: () => { live = false; dispose() } }
  }
  const untapEvents = (): void => {
    if (rawListeners.size > 0 || eventListeners.size > 0 || eventTap === undefined) return
    const tap = eventTap
    eventTap = undefined
    tap.dispose()
  }

  /** Every listener install is owned at once; a throwing unsubscriber does not
   *  stop the rest (the first failure is rethrown after all ran). */
  const disposeAll = (disposers: (() => void)[]): void => {
    let failure: unknown
    for (const dispose of disposers.splice(0)) {
      try { dispose() } catch (error) { failure ??= error }
    }
    if (failure !== undefined) throw failure
  }

  const messageFor = (input: AgentInput): UserMessage => {
    // The channel's DSH input pipeline already built the durable message; its
    // id is the clientMessageId the channel tracks pending/selection/context
    // under. Any other caller gets a fresh message from its blocks.
    const native = input.native as UserMessage | undefined
    if (native !== undefined && native.id === input.clientMessageId) return native
    return createUserMessage({
      content: (input.blocks ?? [{ type: 'text', text: input.text }]) as ContentBlock[],
      source: { kind: 'user' },
    })
  }

  const native = {
    kind: 'dsh' as const,
    agent,
    handle,
    ctx,
    subscribeRaw(listener: (event: SessionEvent) => void): () => void {
      const entry = (event: SessionEvent): void => listener(event)
      rawListeners.add(entry)
      try {
        tapEvents()
      } catch (error) {
        rawListeners.delete(entry)
        throw error
      }
      return () => {
        rawListeners.delete(entry)
        untapEvents()
      }
    },
    rawHistory: (): readonly SessionEvent[] => snapshotLiveSessionEvents(agent.session),
    translateReplay: (events: readonly SessionEvent[]): readonly AgentEvent[] => translator.translateReplay(events),
    resetTranslation: (): void => translator.reset(),
    presentCallView: translator.presentCallView,
    presentResultView: translator.presentResultView,
  }

  const session: AgentSession = {
    get ref() { return { backendId: 'dsh', sessionId: String(agent.session.id) } },
    get cwd(): string {
      return (agent.session as { header?: { cwd?: string } }).header?.cwd ?? ''
    },
    get status(): AgentSessionStatus {
      if (disposed) return 'disposed'
      return agent.status === 'running' ? 'running' : 'idle'
    },
    capabilities: {
      pendingRetraction: {
        remove: removePending,
        interrupt(ids, { abortTurn }) {
          // A borrowed agent can still hold another screen's or producer's
          // input. Only success from the live inbox transfers a copy to us.
          const withdrawn = new Set<string>()
          for (const id of ids) {
            if (!pending.has(id)) continue
            try {
              if (removePending(id)) withdrawn.add(id)
            } catch { /* No withdrawal receipt: the backend keeps ownership. */ }
          }
          if (abortTurn) agent.cancel({ kind: 'user' }, { keepInbox: true })
          return withdrawn
        },
      },
      native: { dsh: native },
    },
    // A throwaway translator: `history()` is a read, so it must neither reset
    // the live translator's frame fence nor leave the replay's open calls in
    // the live open-call ledger. (Adoption seeds still go through
    // `native.translateReplay`, which is a deliberate live reset.)
    history: () => Promise.resolve(createDshTranslator(translatorDeps).translateReplay(snapshotLiveSessionEvents(agent.session))),

    subscribe(listener) {
      // A callback the bus retained past unsubscription (a dispatch already
      // in flight, an ABA rebind) is inert: nothing is translated for it.
      let active = true
      const disposers: (() => void)[] = [() => { active = false }]
      const own = (dispose: () => void): void => { disposers.push(dispose) }
      try {
        own(ctx.on('agent/status', ({ agent: subject, status }) => {
          if (!active || subject !== agent) return
          listener([{ type: 'session.status', status }], QUIET)
          // An external `cancel(..., { keepInbox: true })` (a plugin hook, a
          // peer surface, or the user's plain interrupt) leaves kept input in
          // the inbox and the driver idle. 0.4.0's `wake()` restarts it; the
          // dock path withdrew this session's own ids before cancelling, so an
          // empty inbox makes this a no-op there.
          if (status === 'idle' && active) wakePreservedInbox(agent)
        }))
        own(ctx.on('agent/disposed', ({ agent: subject }) => {
          if (!active || subject !== agent) return
          disposed = true
          listener([{ type: 'session.status', status: 'disposed' }], QUIET)
        }))
        // Every listener here lives on `ctx`. When its fiber unloads (the
        // dsh-tui row goes with the `agents` service it injects), they go
        // with it, and the agent's closing `agent/status` / `agent/disposed`
        // can no longer arrive: the screen would project the turn forever
        // (#1651). Nothing can reach this agent through this session any
        // more, so report it disposed. An unsubscribe has already cleared
        // `active` when it releases this effect, so it reports nothing.
        // Test doubles that serve only `on` have no fiber to follow.
        own(ctx.effect?.(() => () => {
          if (!active) return
          active = false
          // The agent can outlive the row (a borrowed agent, a row reloaded
          // alone) and would still run what this session queued, while the
          // screen holds those inputs as never sent: take them back, quietly
          // (the screen holds them from the status below). A screen that
          // unloads with `ctx` holds nothing: a surviving agent keeps them.
          if (options.screenOutlivesContext === true) {
            for (const id of [...pending.keys()]) {
              try { if (agent.inbox.remove(MessageId(id))) pending.delete(id) } catch {}
            }
          }
          disposed = true
          listener([{ type: 'session.status', status: 'disposed' }], QUIET)
        }, 'dsh-tui session listeners') ?? (() => undefined))
        /**
         * The inbox removed one message. Both events retire the pending entry;
         * the channel retires attached context only for a discard. A discard
         * this session did not ask for goes out as `dropped`: the input never
         * ran, and the channel keeps it for the user.
         * `agent/inbox/claimed` fires while the loop claims the batch, before
         * the resident `agent/pre-step` listener can append the attachment
         * (dsh-agent-loop: `inbox.claim()` → claimed event → `agent/pre-step`).
         */
        const retire = (payload: { agent: unknown; message: { id?: unknown } }, how: 'claimed' | 'discarded'): void => {
          if (!active || payload.agent !== agent) return
          const messageId = payload.message?.id
          if (typeof messageId !== 'string') return
          pending.delete(messageId)
          const items = [...pending.values()]
          listener([how === 'claimed'
            ? { type: 'pending.changed', items, claimed: [messageId] }
            : dropping || retracting.has(messageId)
              ? { type: 'pending.changed', items, discarded: [messageId] }
              : { type: 'pending.changed', items, dropped: [messageId] }], QUIET)
        }
        own(ctx.on('agent/inbox/claimed', payload => retire(payload, 'claimed')))
        own(ctx.on('agent/inbox/discarded', payload => retire(payload, 'discarded')))
        const onEvent = (event: SessionEvent): void => {
          if (!active) return
          if (event.type === 'request/context') {
            // A prepared step can still report A after the next route became B.
            // Keep that record in raw history, but do not publish its capacity
            // into B's live view (or warn on it before a later reconciliation).
            const route = event.data as { provider?: unknown; model?: unknown }
            const model = (agent as { readonly model?: { current?(): { provider: string; model: string } | undefined } }).model
            const selected = typeof model?.current === 'function' ? model.current() : undefined
            if (selected !== undefined && typeof route.provider === 'string' && route.provider !== '' &&
                typeof route.model === 'string' && route.model !== '' &&
                (route.provider !== selected.provider || route.model !== selected.model)) return
          }
          // Legacy per-token chunks arrive as session events; they wake the
          // renderer frame-coalesced like live stream frames.
          listener(translator.translateEvent(event), (event as { type: string }).type === 'assistant/chunk' ? FRAME : SYNC)
        }
        eventListeners.add(onEvent)
        own(() => {
          eventListeners.delete(onEvent)
          untapEvents()
        })
        tapEvents()
        // Live streaming (dsh 0.1.5+; older hosts never emit this): per-token
        // chunks are transient attempt frames on this agent-scoped event, and
        // the durable result still arrives through `session/event`. A start
        // frame alone changes nothing visible, so it does not wake the
        // renderer.
        own(ctx.on('agent/assistant-stream', ({ agent: subject, frame }) => {
          if (!active || subject !== agent) return
          listener(translator.translateFrame(frame), frame.type === 'chunk' ? FRAME : frame.type === 'end' ? SYNC : QUIET)
        }))
        // Live compaction progress. The summarizer is one `ctx.llm.stream()`
        // call, so its chunks are the only sign of work between
        // `compaction/start` and `compaction/end`. dsh-llm tags that call
        // `purpose: 'compaction'`, and a manual compaction runs while the
        // session is idle, so it cannot be mixed up with a turn's stream. Any
        // other purpose or session gets the original iterable back.
        // A summary stream that started while subscribed keeps reporting until
        // it ends; the channel decides what a late report may still touch.
        own(ctx.on('llm/stream', (options, next) => {
          const stream = next()
          if (!active || options.purpose !== 'compaction') return stream
          if (options.sessionId === undefined || String(options.sessionId) !== String(agent.session.id)) return stream
          return (async function* compactionStream() {
            for await (const chunk of stream) {
              if (isTokenDelta(chunk)) listener([{ type: 'compaction.progress', outputChars: tokenDeltaChars(chunk) }], FRAME)
              yield chunk
            }
          })()
        }))
      } catch (error) {
        try { disposeAll(disposers) } catch { /* the install failure stays primary */ }
        throw error
      }
      return () => disposeAll(disposers)
    },

    // Synchronous by contract for DSH: steer/followup run before this returns,
    // and a synchronous throw reaches the caller synchronously (the input
    // pipeline rolls its bookkeeping back on it).
    submit(input: AgentInput, placement: SubmitPlacement) {
      // A disposed agent can neither run nor report this input: refuse it
      // instead of queuing a preview nothing will ever retire.
      if (disposed) return Promise.resolve({ accepted: false, reason: t('input-session-disposed') })
      const message = messageFor(input)
      const queued = placement === 'steer' ? 'steer' : 'followup'
      pending.set(message.id, { id: message.id, text: input.text, placement: queued })
      try {
        if (placement === 'now') dropOwn(() => agent.cancel({ kind: 'user' }))
        if (placement === 'steer') agent.steer(message)
        else agent.followup(message)
      } catch (error) {
        pending.delete(message.id)
        throw error
      }
      return Promise.resolve({ accepted: true })
    },

    cancel(cause: CancelCause) {
      // `user` keeps the queue, so queued/steered inputs run as the next turn.
      // Every other cause drops it: after `interrupt` the channel parks those
      // inputs in a dock and re-delivers nothing until the user sends it, and
      // a switch/dispose never resumes the old queue. keepInbox is only for
      // the user-cancel and normal turn-end paths.
      if (cause === 'user') agent.cancel({ kind: 'user' }, { keepInbox: true })
      else dropOwn(() => agent.cancel({ kind: 'user' }))
      // The kernel cancel settles its bookkeeping synchronously: the answer
      // is definitive either way (kept ids for a 'user' cancel, an emptied
      // queue otherwise).
      return Promise.resolve({ stillQueued: cause === 'user' ? [...pending.keys()] : [], outcome: 'confirmed' })
    },

    dispose(): Promise<void> {
      return handle === undefined ? Promise.resolve() : handle.dispose()
    },
  }
  return session
}

/** The lifetime handle of a DSH session this process created or resumed;
 *  throws when the session borrows its agent (or is not a DSH session). */
export function dshHandleOf(session: AgentSession): AgentHandle {
  const handle = session.capabilities.native.dsh?.handle
  if (handle === undefined) throw new Error(`dsh-tui: session ${session.ref.backendId}:${session.ref.sessionId} owns no DSH handle`)
  return handle
}
