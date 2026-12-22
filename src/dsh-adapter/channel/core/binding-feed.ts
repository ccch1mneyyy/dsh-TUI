/**
 * A channel's transcript feed, for any backend: the shared projector, the
 * session-batch router that is its only writer, and the bind that follows
 * the bound session.
 *
 * `bind(seed?)` advances the binding generation, resets input convergence,
 * links the session's prompts to the stores Chat renders, and subscribes the
 * router to the captured session. By default it also paints the session's
 * durable history and seeds the session-level facts from the session's
 * capabilities. The history is the `seed` the caller read before the
 * adoption (a resume reads `history()` ahead of the synchronous adopt). It
 * is painted synchronously before the subscription, so no live event can
 * land ahead of it. Without a seed the history is read once,
 * asynchronously, and dropped if live rows painted first. An extension that
 * owns those facts and replays its seed synchronously itself (DSH) sets
 * `ownsSessionFacts`, and adds its raw per-binding listeners through
 * `onBind`.
 */
import type { ChannelHostLogger } from '../channel-host.js'
import type { AgentEvent, AgentEventMeta, AgentEventOf } from '../../../agent/events.js'
import type { AgentSession } from '../../../agent/session.js'
import { attachInteraction } from '../../../channel/interaction.js'
import { createChannelProjection, type ChannelProjection, type ChannelProjectionDeps } from '../../../channel/projection.js'
import { t } from '../../../i18n.js'
import { logForDebugging } from '../../../utils/debug.js'
import type { BindingCapture, ChannelBinding } from '../binding.js'
import type { InputConvergence } from '../input-actions.js'
import type { ChannelOwner } from '../owner.js'
import type { ChannelLaunchOptions } from '../state.js'
import { createTaskCompletion } from '../task-completion.js'
import type { ChannelState } from '../types.js'
import type { SessionControls } from './session-controls.js'

/** What one bind hands an extension's per-binding listeners. */
export interface BindingScope {
  readonly capture: BindingCapture
  /** Owner live and the binding still the captured one (ABA-safe). */
  current(): boolean
  /** Own a listener for this binding period (released on the next adoption). */
  register<T extends () => void>(dispose: T): T
}

/** Extension points of the feed (all optional; see the module comment). */
export interface BindingFeedHooks {
  /** Right after the generation advances (DSH: owner-level child listeners). */
  onGeneration?(): void
  /** After input convergence resets, before the session subscription. */
  onBind?(scope: BindingScope): void
  /** After the bind returned (outside its rollback). */
  afterBind?(): void
  /** The extension maintains the session-level facts and replays its seed
   *  synchronously: no history repaint, no capability observer. */
  readonly ownsSessionFacts?: boolean
  /** Forget the bound session's translator state with the projector's. */
  resetTranslation?(): void
  /** A live transaction observes its own progress across foreground rebinds. */
  ownsCompactionProgress?(): boolean
}

/**
 * The one session-batch writer path, shared by every channel composition:
 * binding-generation fence over the whole batch, session status and
 * pending-queue bookkeeping, compaction-progress gating, then the shared
 * projector and the renderer wake the backend asked for.
 */
export function createSessionBatchRouter(deps: {
  state: ChannelState
  projector: ChannelProjection
  inputConvergence: InputConvergence
  /** Drop channel-side context attached to a discarded input (DSH pre-step
   *  attachments); absent where nothing is ever attached. */
  retireAttachment?(messageId: string): void
  /** The backend reset the conversation in place (`session.reset`, live):
   *  the events before it in the batch are projected first, those after it
   *  land on the cleared view. Absent = the event is projected (ignored). */
  onReset?(event: AgentEventOf<'session.reset'>): void
  ownsCompactionProgress?(): boolean
  warn(message: string): void
  /** Tell the user about inputs held for them; absent = held silently. */
  notify?: ChannelProjectionDeps['notify']
  taskCompletion?: ReturnType<typeof createTaskCompletion>
  /** Drain the next channel-queued follow-up when a serial session settles to idle. */
  onSerialIdle?(): void
  /** Discard channel-queued follow-ups when a serial session is disposed. */
  onSerialDisposed?(): void
}) {
  const reconcileRetiredProjection = (status: 'idle' | 'disposed'): void => {
    if (!deps.state.working && !deps.state.cancelPending && !deps.inputConvergence.cancelInFlight) return
    deps.warn(`dsh-tui: agent became ${status} while the channel still held turn or cancellation gates; releasing volatile UI gates`)
    deps.inputConvergence.cancelInFlight = false
    deps.state.cancelPending = false
    deps.state.working = false
    deps.state.activeToolCount = 0
    deps.projector.settleStreaming()
    deps.projector.updateSpinnerMode()
  }

  /**
   * Hold previews no backend will run any more (#1651): the backend dropped
   * them on its own (`ids`), or the session ended (`'all'`), possibly after
   * its drop notices could no longer arrive. They join the dock, which never
   * re-sends by itself, and stay across the switch to the next session.
   */
  const holdOrphans = (ids: ReadonlySet<string> | 'all'): void => {
    let held = 0
    let changed = false
    deps.state.pending = deps.state.pending.map(item => {
      if (item.orphaned === true || (ids !== 'all' && !ids.has(item.id))) return item
      changed = true
      if (item.docked !== true) held += 1
      return { ...item, docked: true, orphaned: true }
    })
    if (!changed) return
    if (held > 0) deps.notify?.(t('input-orphans-held', { count: held }), { color: 'warning', timeoutMs: 8000 })
    deps.state.emit()
  }

  /** `session.status` as the backend reports it. */
  const applyStatus = (
    status: 'idle' | 'running' | 'requires-action' | 'disposed',
    options?: { readonly deferIdle?: boolean; readonly replay?: boolean },
  ): boolean => {
    if (status === 'disposed') {
      deps.state.status = 'disposed'
      reconcileRetiredProjection('disposed')
      // An automatic compaction's `compaction.end` will not come any more
      // (#1651). A manual one is the transaction's: it retires its own row.
      if (deps.state.compaction !== undefined && deps.ownsCompactionProgress?.() !== true) deps.state.compaction = undefined
      deps.onSerialDisposed?.()
      holdOrphans('all')
      deps.state.emit()
      return false
    }
    // The channel's status is idle/running only; a parked prompt is mid-turn.
    deps.state.status = status === 'idle' ? 'idle' : 'running'
    if (status === 'idle') reconcileRetiredProjection('idle')
    deps.state.emit()
    const shouldDrainSerial = status === 'idle'
      && options?.replay !== true
      && !deps.inputConvergence.cancelInFlight
      && !deps.state.cancelPending
    if (shouldDrainSerial && options?.deferIdle !== true) deps.onSerialIdle?.()
    return shouldDrainSerial
  }
  /**
   * The backend queue lost inputs. A claim and a discard both retire the
   * pending preview, but only a discard retires an attached-context entry. A
   * claim fires while the loop claims the batch, before the resident
   * `agent/pre-step` listener appends the attachment, so retiring there would
   * delete the context before it is ever injected.
   */
  const applyPending = (event: AgentEventOf<'pending.changed'>): void => {
    for (const messageId of [...event.discarded ?? [], ...event.dropped ?? []]) deps.retireAttachment?.(messageId)
    if (event.dropped !== undefined && event.dropped.length > 0) holdOrphans(new Set(event.dropped))
    // A discard of a docked preview only drops the backend copy. The dock
    // (where an interrupt parks inputs on the channel side) owns the row, so
    // it stays until sent (`deliverDocked`) or retracted. A claim always
    // retires the row: a fallback backend that kept its queue ran it.
    const dockedDiscards = new Set(event.discarded ?? [])
    for (const messageId of [...event.claimed ?? [], ...event.discarded ?? []]) {
      const before = deps.state.pending.length
      deps.state.pending = deps.state.pending.filter(item =>
        item.id !== messageId || (item.docked === true && dockedDiscards.has(messageId)))
      if (deps.state.pending.length !== before) deps.state.emit()
    }
  }

  /** Monotonic count of live turns that started on a bound session (`/new`
   *  compares it across its open: a whole turn may come and go meanwhile). */
  let turnStarts = 0
  let turnEnds = 0

  const route = (batch: readonly AgentEvent[], meta: AgentEventMeta, current: () => boolean): void => {
    // The generation fence covers the whole batch, whatever it carries. A
    // callback retained past a rebind (an in-flight dispatch, a compaction
    // summary stream that outlived the binding it started under) must never
    // write the replacement session's transcript.
    if (!current()) return
    let admitted: AgentEvent[] | undefined
    let progressOnly = batch.length > 0
    let triggerSerialIdle = false
    let sawIdleOrTurnEnd = false
    for (const [index, event] of batch.entries()) {
      switch (event.type) {
        case 'turn.start':
          if (!meta.replay) turnStarts += 1
          break
        case 'turn.end':
          if (!meta.replay) {
            turnEnds += 1
            sawIdleOrTurnEnd = true
          }
          break
        case 'session.status':
          triggerSerialIdle = applyStatus(event.status, { deferIdle: true, replay: meta.replay })
          if (event.status === 'idle' && !meta.replay) sawIdleOrTurnEnd = true
          break
        case 'pending.changed':
          applyPending(event)
          break
        case 'compaction.progress':
          // Summary output only advances a compaction row that is open; a
          // stale stream after the row closed finds nothing to advance.
          if (deps.state.compaction === undefined || deps.ownsCompactionProgress?.()) {
            admitted ??= batch.slice(0, index)
            continue
          }
          break
        default:
          break
      }
      if (event.type !== 'compaction.progress') progressOnly = false
      admitted?.push(event)
    }
    const events = admitted ?? batch
    if (progressOnly) {
      // Pure summary progress: frame-coalesced like the stream it counts.
      if (events.length === 0) return
      deps.projector.apply(events, meta)
      deps.state.emitStream()
      return
    }
    // The one writer of the foreground transcript. A live conversation
    // reset splits the batch: what came before it is projected first.
    const onReset = meta.replay ? undefined : deps.onReset
    if (onReset !== undefined && events.some(event => event.type === 'session.reset')) {
      let start = 0
      events.forEach((event, index) => {
        if (event.type !== 'session.reset') return
        if (index > start) deps.projector.apply(events.slice(start, index), meta)
        onReset(event)
        start = index + 1
      })
      if (start < events.length) deps.projector.apply(events.slice(start), meta)
    } else {
      deps.projector.apply(events, meta)
    }
    if (meta.wake === 'frame') deps.state.emitStream()
    else if (meta.wake !== 'none') deps.state.emit()
    deps.taskCompletion?.(events, meta, current)
    if (
      (triggerSerialIdle || sawIdleOrTurnEnd)
      && !meta.replay
      && current()
      && deps.state.status === 'idle'
      && !deps.inputConvergence.cancelInFlight
      && !deps.state.cancelPending
    ) {
      deps.onSerialIdle?.()
    }
  }

  return { route, reconcileRetiredProjection, observeStatus: (status: 'idle' | 'running' | 'requires-action' | 'disposed') => { applyStatus(status) }, turnStarts: (): number => turnStarts, turnEnds: (): number => turnEnds }
}

/**
 * The bind that follows the bound session: shared by the channel feed below
 * and the DSH binding-events owner (which direct regressions drive alone).
 */
export function createSessionBinder(deps: {
  owner: ChannelOwner
  binding: Pick<ChannelBinding, 'bind' | 'capture' | 'isCurrent' | 'subscribe'>
  state: Pick<ChannelState, 'agentBindingGeneration' | 'status'>
  inputConvergence: InputConvergence
  route(batch: readonly AgentEvent[], meta: AgentEventMeta, current: () => boolean): void
  hooks(): BindingFeedHooks
  /** Forget the core's trajectory fold before the seed replay paints (a
   * session swap starts an empty raw-event log, exactly like the rows). */
  resetTrajectory?(): void
  /** The binding generation just changed (a session swap). */
  rebound?(): void
  /** The stores a session's prompts park in (`ChannelLaunchOptions.interaction`). */
  interaction?: ChannelLaunchOptions['interaction']
  /** The session-level facts kept unless the extension owns them. */
  facts?: {
    observe(batch: readonly AgentEvent[], session: AgentSession, current: () => boolean): void
    /** Paint the history read ahead of the bind (before the subscription). */
    replay(history: readonly AgentEvent[]): void
    /** After the subscription: `replayed` = the history was already painted. */
    seed(capture: BindingCapture, current: () => boolean, replayed: boolean): void
  }
}) {
  const { owner, binding, state, inputConvergence } = deps
  /**
   * Links the bound session's prompts to the stores Chat renders. One link
   * per binding: a replaced session (or a released channel) withdraws
   * everything it parked, so no panel outlives its session.
   */
  let interactionLink: ReturnType<typeof attachInteraction> | undefined
  if (deps.interaction !== undefined) owner.own(() => { interactionLink?.release() })

  /** Bind the current session: the one subscription feeding the projector. */
  const bind = (seed?: readonly AgentEvent[]): void => {
    const hooks = deps.hooks()
    try {
      state.agentBindingGeneration = binding.bind()
      deps.resetTrajectory?.()
      deps.rebound?.()
      hooks.onGeneration?.()
      inputConvergence.cancelInFlight = false
      inputConvergence.interruptSeq += 1
      const capture = binding.capture()
      const session = capture.session
      const current = (): boolean => owner.current() && binding.isCurrent(capture)
      const register = <T extends () => void>(dispose: T): T => {
        binding.subscribe(dispose)
        return dispose
      }
      hooks.onBind?.({ capture, current, register })
      const interaction = deps.interaction
      let link: ReturnType<typeof attachInteraction> | undefined
      if (interaction !== undefined) {
        interactionLink?.release()
        link = attachInteraction({ ...interaction, debug: logForDebugging }, { sessionId: session.ref.sessionId, capabilities: session.capabilities })
        interactionLink = link
      }
      const facts = hooks.ownsSessionFacts === true ? undefined : deps.facts
      // The history read ahead of the adoption paints first, so every live
      // event lands after it.
      if (facts !== undefined && seed !== undefined) facts.replay(seed)
      if (facts === undefined && link === undefined) {
        register(session.subscribe((batch, meta) => deps.route(batch, meta, current)))
      } else {
        register(session.subscribe((batch, meta) => {
          // Prompts first: a batch that also closes the turn must not leave
          // a panel behind it; the generation fence applies to both halves.
          if (current()) {
            link?.apply(batch)
            facts?.observe(batch, session, current)
          }
          deps.route(batch, meta, current)
        }))
      }
      facts?.seed(capture, current, seed !== undefined)
    } catch (error) {
      owner.dispose()
      throw error
    }
    hooks.afterBind?.()
  }
  return { bind }
}

export function createBindingFeed(ctx: { readonly logger: ChannelHostLogger }, deps: {
  owner: ChannelOwner
  binding: ChannelBinding
  state: ChannelState
  options: Pick<ChannelLaunchOptions, 'interaction' | 'onTaskComplete'>
  inputConvergence: InputConvergence
  /** The projector's channel-side dependencies; `jobs` and `pricingWindow`
   *  stay writable until the channel starts (`configureProjection`). */
  projection: Omit<ChannelProjectionDeps, 'inputConvergence'>
  retireAttachment(messageId: string): void
  controls: SessionControls
  hooks(): BindingFeedHooks
  /** A live `session.reset` (see createSessionBatchRouter). */
  onReset?(event: AgentEventOf<'session.reset'>): void
  /** Passed to the binder: resets the core trajectory fold per bind. */
  resetTrajectory?(): void
  /** Passed to the binder: the binding generation just changed. */
  rebound?(): void
  /** Drain the next channel-queued follow-up when a serial session settles to idle. */
  onSerialIdle?(): void
  /** Discard channel-queued follow-ups when a serial session is disposed. */
  onSerialDisposed?(): void
}) {
  const { owner, binding, state, inputConvergence, controls } = deps
  // The projector reads its deps per use, so an extension can install its
  // job feed and pricing policy before any event is projected.
  const projectorDeps: ChannelProjectionDeps = {
    ...deps.projection, inputConvergence,
    backendLabel: () => state.backendCapabilities.backendId === 'dsh' ? undefined : state.backendCapabilities.backendLabel,
  }
  const projector = createChannelProjection(state, projectorDeps)
  const router = createSessionBatchRouter({
    state,
    projector,
    inputConvergence,
    retireAttachment: deps.retireAttachment,
    notify: deps.projection.notify,
    ownsCompactionProgress: () => deps.hooks().ownsCompactionProgress?.() ?? false,
    ...(deps.onReset === undefined ? {} : { onReset: deps.onReset }),
    ...(deps.onSerialIdle === undefined ? {} : { onSerialIdle: deps.onSerialIdle }),
    ...(deps.onSerialDisposed === undefined ? {} : { onSerialDisposed: deps.onSerialDisposed }),
    warn: message => ctx.logger.warn(message),
    taskCompletion: deps.options.onTaskComplete === undefined ? undefined : createTaskCompletion(state, owner, deps.options.onTaskComplete),
  })

  /** Forget every per-session projection ledger: the projector's and the
   *  bound session translator's, together. */
  const resetProjection = (): void => {
    projector.reset()
    deps.hooks().resetTranslation?.()
  }

  /** Paint a settled history: no live toasts, no open turn left behind. */
  const paintHistory = (events: readonly AgentEvent[]): void => {
    if (events.length === 0) return
    projector.apply(events, { replay: true })
    projector.settleStreaming()
    state.working = false
    state.cancelPending = false
  }

  /**
   * Fallback for a bind without a history read ahead of it (an embedder
   * handing `createChannel` a session whose history it never read): read it
   * once, asynchronously, and paint it only if nothing live has painted yet.
   * Painting it after live rows that already arrived would misorder both.
   * Every core adoption (`/new`, `/resume`, a rewind's fork) and the plugin's
   * startup session pass the history in instead.
   */
  let historyReplay: Promise<void> | undefined
  const replayHistory = (capture: BindingCapture, current: () => boolean): Promise<void> => {
    return capture.session.history().then(events => {
      if (events.length === 0 || !current()) return
      if (state.rows.length > 0) {
        logForDebugging('channel: history arrived after live rows; not replayed')
        return
      }
      paintHistory(events)
      state.emit()
    }).catch((error: unknown) => {
      logForDebugging(`channel: history failed (${error instanceof Error ? error.message : String(error)})`)
    })
  }

  const statusOf = (session: AgentSession): ChannelState['status'] =>
    session.status === 'running' || session.status === 'requires-action'
      ? 'running'
      : session.status === 'disposed' ? 'disposed' : 'idle'

  const binder = createSessionBinder({
    owner,
    binding,
    state,
    inputConvergence,
    route: router.route,
    hooks: deps.hooks,
    ...(deps.resetTrajectory === undefined ? {} : { resetTrajectory: deps.resetTrajectory }),
    ...(deps.rebound === undefined ? {} : { rebound: deps.rebound }),
    interaction: deps.options.interaction,
    facts: {
      observe: controls.observe,
      replay: paintHistory,
      seed(capture, current, replayed) {
        state.status = statusOf(capture.session)
        if (!replayed) historyReplay = replayHistory(capture, current)
        controls.seed(capture.session, current)
      },
    },
  })

  // Only an outstanding cancellation observes backend status. A lost terminal
  // notification must not leave the UI gates stuck; elapsed time never ends
  // a running/requires-action session. One owned timer, no idle polling.
  let cancelStatusTimer: ReturnType<typeof setTimeout> | undefined
  let cancelWatchGeneration = 0
  const clearCancelStatusTimer = (): void => {
    if (cancelStatusTimer !== undefined) clearTimeout(cancelStatusTimer)
    cancelStatusTimer = undefined
  }
  owner.own(clearCancelStatusTimer)
  const watchCancellation = (session: AgentSession): void => {
    const capture = binding.capture()
    if (capture.session !== session) return
    const starts = router.turnStarts()
    const interrupt = inputConvergence.interruptSeq
    const current = (): boolean => owner.current() && binding.isCurrent(capture)
      && router.turnStarts() === starts && inputConvergence.interruptSeq === interrupt
      && (state.cancelPending || inputConvergence.cancelInFlight)
    if (!current()) return
    clearCancelStatusTimer()
    const watch = ++cancelWatchGeneration
    const observe = (): void => {
      if (watch !== cancelWatchGeneration) return
      cancelStatusTimer = undefined
      if (!current()) return
      let status: AgentSession['status']
      try { status = session.status } catch {
        if (current() && watch === cancelWatchGeneration) ctx.logger.warn('dsh-tui: cancellation status observation failed; waiting for a backend terminal notification')
        return
      }
      // A getter can start another cancellation, dispatch events, or replace
      // the bound session. Only the latest observer keeps the timer.
      if (!current() || watch !== cancelWatchGeneration) return
      if (status === 'idle' || status === 'disposed') {
        router.observeStatus(status)
        return
      }
      schedule()
    }
    const schedule = (): void => {
      cancelStatusTimer = setTimeout(observe, 1000)
      cancelStatusTimer.unref()
    }
    schedule()
  }

  let endsBeforeBind = 0
  return {
    projector,
    router,
    watchCancellation,
    get historyReplay() { return historyReplay },
    liveTurnEnds: (): number => router.turnEnds() - endsBeforeBind,
    bind(seed?: readonly AgentEvent[]): void {
      historyReplay = undefined
      clearCancelStatusTimer()
      // Capture before subscribe can synchronously deliver an entire live turn.
      endsBeforeBind = router.turnEnds()
      binder.bind(seed)
    },
    resetProjection,
    /** Install the backend's job-registry feed and pricing policy (before start). */
    configureProjection(update: Partial<Pick<ChannelProjectionDeps, 'jobs' | 'pricingWindow'>>): void {
      if (update.jobs !== undefined) projectorDeps.jobs = update.jobs
      if (update.pricingWindow !== undefined) projectorDeps.pricingWindow = update.pricingWindow
    },
  }
}

export type BindingFeed = ReturnType<typeof createBindingFeed>
