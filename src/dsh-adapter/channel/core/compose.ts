/**
 * The backend-neutral channel core: one composition for every
 * `AgentSession`, whatever backend serves it.
 *
 * `createCoreChannel` acquires, in one owner transaction, the binding, the
 * host seams and decision gate, the emitter, notifications, context
 * bookkeeping, the IDE selection link, the composer and input pipeline (FIFO,
 * `tui/input` decisions, `@` mentions, staged images, IDE selection) ending in
 * `session.submit`, the shared projector feed, session switching (`/new`),
 * local actions, files, reports and the capability-backed actions, and builds
 * the common half of the `ChannelState`. Nothing is subscribed and no action
 * is callable yet.
 *
 * An extension (the DSH extensions, `../extensions.ts`) then `extend`s the
 * core: hooks into the feed and the emitter, state fields it serves, and its
 * action delegates on top of the core's. `start()` installs the action table
 * once, starts the runtime subscriptions, binds the session, and hands the
 * channel lifetime to Cordis. A session no extension claims is served by the
 * core alone: every action is backed by a capability, the core, or explicitly
 * unavailable.
 */
import { markChannelReadDirty } from '../../../adapter/channel/read-view.js'
import type { AgentCapabilities } from '../../../adapter/ports/channel-capabilities.js'
import type { AgentIdentity, AgentMessageSubmitInput, AgentMessageSubmitResult } from '../../../adapter/ports/channel-view.js'
import type { OAuthSetupHost } from '../../../adapter/ports/channel-settings.js'
import type { AgentEvent } from '../../../agent/events.js'
import type { AgentSession } from '../../../agent/session.js'
import { createActivityProjection } from '../../../channel/activity.js'
import { channelCapabilities } from '../../../channel/capabilities.js'
import { anchoredRow, prependHistoryRows, projectHistorySlice, restoreFoldedRows } from '../../../channel/history-restore.js'
import { t } from '../../../i18n.js'
import { WORKING_GATE_NOTICES } from '../../../commands.js'
import { markBoot } from '../../../utils/bootTrace.js'
import { logForDebugging } from '../../../utils/debug.js'
import { DEFAULT_SESSION_MODES } from '../../../sessionModes.js'
import { resolveContextBreakdown, resolveContextOccupancy } from '../../context-occupancy.js'
import { IdeChannel, ideLockDir, type SelectionSnapshot } from '../../ide-channel.js'
import { createChannelActionMethods, createChannelActionReadiness, type ChannelActionDelegates } from '../action-readiness.js'
import { createAttachedContextRegistry } from '../attached-context.js'
import { createChannelBinding, type ChannelBinding } from '../binding.js'
import { channelCommands } from '../commands.js'
import { createComposerImages } from '../composer-images.js'
import { createContextBookkeeping } from '../context-bookkeeping.js'
import { createChannelEmitter } from '../emitter.js'
import { createSelectionAttachments } from '../ide-selection.js'
import { createInputActions, type InputConvergence } from '../input-actions.js'
import { createInputDelivery, type UserTextOrigin } from '../input-delivery.js'
import { createChannelNotifications } from '../notifications.js'
import { registerChannelOwner, type ChannelOwner } from '../owner.js'
import { unavailablePermissionPresetSnapshot } from '../permissions.js'
import { createPreferences } from '../preferences.js'
import { createSettingsHosts } from '../settings-host.js'
import { StartupOpenError, createInitialChannelView, type ChannelLaunchOptions, type ChannelStartup } from '../state.js'
import type { ChannelState, SubagentTranscriptView } from '../types.js'
import { createCapabilityDelegates, installChannelActions } from './actions.js'
import { createBindingFeed, type BindingFeedHooks } from './binding-feed.js'
import { createSerialFollowupQueue } from './followup-queue.js'
import { createCoreFiles, NO_COMPLETION_CATALOG, type CompletionCatalog } from './files.js'
import { createGitBranchRefresher, resolveCoreHost, startHostSubscriptions, type CoreHost } from './host.js'
import { createCoreLocalActions } from './local-actions.js'
import { createLocalImageStore, type LocalImageStore } from './local-images.js'
import { createCoreReports } from './reports.js'
import { createSessionControls, localCommandsFor } from './session-controls.js'
import { createCoreSessionActions } from './sessions.js'
import { createWorkspaceActions } from '../workspace-actions.js'
import type { ChannelHost } from '../channel-host.js'
import { createBackendOpener, createSessionSwitch, SESSION_MOUNT_LEDGER, type NewSessionOpener, type ResumeSessionOpener } from './session-switch.js'
import { createAgentTrajectorySource } from '../../trajectory/agent-source.js'

/** Token buffer below the context window at which the context-low warning fires. */
const CONTEXT_WARNING_BUFFER_TOKENS = 20_000

/** No image may be staged (a session lost the capability mid-call). */
const NO_IMAGES = Object.freeze({ mediaTypes: Object.freeze([]), maxImageBytes: 0, maxImagesPerMessage: 0, maxMessageImageBytes: 0, maxImageDimension: 0, maxImagePixels: 0 })

/** The job registry feed is a DSH host service; nothing feeds it by default. */
const NO_JOB_FEED = { onOutputSeen: () => undefined, onStarted: () => undefined }

/**
 * What an extension contributes (every member optional; `extend` merges, a
 * later call wins per member, `delegates` merge by action name).
 */
export interface ChannelExtension {
  /** The object a parked decision's staleness is judged by (default: the
   *  session object; DSH: its agent, which rebinds keep across wrappers). */
  conversationKey?(session: AgentSession): object
  /** Flush deferred projection work before a frame wake; true = the
   *  renderer-visible data changed (DSH: the subagent stream batcher). */
  flushDeferred?(): boolean
  /** Restore folded rows from the backend's durable history. Its presence
   *  enables folding past the transcript window; absent, the session's
   *  `transcript` capability does (folding only the rows it can restore),
   *  and without either nothing folds. */
  loadOlder?(): number
  /** The extension projects subagents and background jobs itself (DSH, from
   *  its host services): the core's event-driven activity projection stays
   *  inert and its controls are the extension's. */
  readonly ownsActivity?: boolean
  /** The extension serves the trajectory surface itself (DSH: the raw
   *  session history is the source): the core's AgentEvent fold stays inert
   *  and its accessors are replaced by the extension's. */
  readonly ownsTrajectory?: boolean
  /** Whether the local disk stands in for a missing host `fs` service
   *  (default true; the DSH workspace may be remote, so DSH says false). */
  localFs?: boolean
  /** Rows of extension projections that `/clear` drops with the transcript. */
  dropRows?(): void
  /** Move a used session to the front of the `/resume` MRU. */
  touchSession?(sessionId: string): void
  /** Record a resolved git branch against the bound session. */
  noteBranch?(branch: string): void
  /** Argument catalogs for slash completion. */
  completions?: CompletionCatalog
  /** What the bound agent's composition mounts (`ChannelUi.capabilities()`;
   *  DSH: resolved from its live services, `../capabilities.ts`). Absent, the
   *  core describes the session from its typed capabilities. */
  agentCapabilities?(): AgentCapabilities
  /** Hooks into every bind (core/binding-feed.ts). */
  bind?: BindingFeedHooks
  /** How `/new` opens a fresh session (default: `options.openSession`). */
  newSession?: NewSessionOpener
  /** How the core `/resume` reopens a persisted session (default:
   *  `options.openSession`; DSH serves `/resume` itself). */
  resumeSession?: ResumeSessionOpener
  /** Actions served on top of the core's. */
  delegates?: Partial<ChannelActionDelegates>
  /** Runtime starts around the core's host subscriptions, before the bind. */
  start?: { before?(): void; after?(): void }
}

/** The core as an extension sees it. */
export type CoreChannel = ReturnType<typeof createCoreChannel>

export function createCoreChannel(
  ctx: ChannelHost,
  initialSession: AgentSession,
  options: ChannelLaunchOptions,
  owner: ChannelOwner,
) {
  const rowIds = { value: 0 }
  const binding: ChannelBinding = createChannelBinding(initialSession, owner)
  // A session that owns its own lifetime (no host registry disposes it, i.e.
  // any non-DSH backend) is closed when the channel releases. Registered
  // first, so a throw anywhere later in construction still stops it. Replaced
  // sessions are closed by the binding at adoption.
  owner.own(() => { binding.releaseOwned() })
  const host: CoreHost = resolveCoreHost(ctx, owner)

  let extension: ChannelExtension = {}
  let started = false
  /** One hook may extend the core during the first adoption; extend throws otherwise. */
  let adoptHook: {
    attach(session: AgentSession): void
    approvalStore?: Parameters<ChannelState['bindApprovalStore']>[0]
    questionStore?: Parameters<ChannelState['bindQuestionStore']>[0]
  } | undefined
  let adoptPrepareHook: ((session: AgentSession) => Promise<void>) | undefined
  let adoptWindow = false

  const emitter = createChannelEmitter(() => state, () => extension.flushDeferred?.() ?? false, {
    // Folding drops a row's full text on the promise that `loadOlder`
    // restores it; without a history slicer every row stays whole. A
    // session's durable transcript restores only rows with a stable anchor.
    fold: () => extension.loadOlder !== undefined || binding.session.capabilities.transcript !== undefined,
    restorable: row => extension.loadOlder !== undefined || anchoredRow(row),
  })
  // The emitter exists before the complete state surface. Put it in the
  // construction rollback funnel immediately; normal release remains
  // idempotent through the same disposer.
  owner.own(() => emitter.dispose())
  const notify: ChannelState['notify'] = (...args) => {
    if (!owner.current()) return () => undefined
    return channelCommands(state).notify(...args)
  }
  /** The explicit failure every unbacked action reports. */
  const unavailable = (name: string): void => {
    notify(t('capability-unavailable-backend', { name }), { color: 'warning', timeoutMs: 4000 })
  }
  const unavailableLines = (name: string): string[] => [t('capability-unavailable-backend', { name })]
  const guarded = async <T>(name: string, fallback: T, run: () => Promise<T>, current = () => owner.current()): Promise<T> => {
    try {
      return await run()
    } catch (error) {
      if (current()) notify(t('capability-failed', { name, err: error instanceof Error ? error.message : String(error) }), { color: 'error', timeoutMs: 8000 })
      return fallback
    }
  }
  // A backend host belongs to one session and binding generation. Its
  // controls, reports and notices must not reach a replacement session.
  const mcpFence = () => {
    const capture = binding.capture()
    return { session: capture.session, current: () => binding.isCurrent(capture) }
  }
  /**
   * Subagents and background jobs of a session no extension projects: fed by
   * the shared projector in stream order. Output tails are read through the
   * session's `tasks` capability while a card is watched.
   */
  const activity = createActivityProjection(() => state, {
    rowIds,
    notify: (...args) => notify(...args),
    emit: () => { if (owner.current()) state.emit() },
    readOutput: taskId => binding.session.capabilities.tasks?.readOutput?.(taskId),
  })
  owner.own(() => { activity.dispose() })
  const activityOwned = (): boolean => extension.ownsActivity !== true
  /**
   * The core's own trajectory source: an incremental fold of the neutral
   * AgentEvent stream into the raw-event vocabulary the trajectory
   * projection consumes. Sessions without a durable DSH log (Claude today)
   * use it, so they report 'empty'/'supported' instead of 'unsupported'.
   * When an extension owns the trajectory (DSH: raw history) this fold stays
   * inert, the same ownership rule as the activity projection above.
   */
  const agentTrajectory = createAgentTrajectorySource()
  const trajectoryOwned = (): boolean => extension.ownsTrajectory !== true
  /**
   * The binding generation the view was last `/clear`ed in. `/clear` is
   * view-only on every backend. Until another session is bound, history
   * older than the cleared view must not come back through "load earlier"
   * (rows folded after the clear still restore) and the divider is hidden.
   */
  let clearedGeneration: number | undefined
  const viewCleared = (): boolean => clearedGeneration !== undefined && clearedGeneration === state.agentBindingGeneration
  /** "Load earlier" through the session's durable transcript: restore the
   *  folded rows first, then prepend the next older slice. */
  const transcriptLoadOlder = (): number => {
    const transcript = binding.session.capabilities.transcript
    if (transcript === undefined) return 0
    const failed = (error: unknown): number => {
      notify(t('capability-failed', { name: 'load earlier', err: error instanceof Error ? error.message : String(error) }), { color: 'error', timeoutMs: 8000 })
      return 0
    }
    try {
      if (state.rows.some(row => row.folded === true)) {
        const record = transcript.record()
        const restored = record === undefined ? 0 : restoreFoldedRows(state.rows, record)
        if (restored > 0) return restored
      }
      if (viewCleared() || !transcript.hasOlder()) return 0
      return prependHistoryRows(state.rows, projectHistorySlice(transcript.older(), state.thinkingFold))
    } catch (error) {
      return failed(error)
    }
  }
  const bookkeeping = createContextBookkeeping(
    () => state,
    (text, notifyOptions) => notify(text, notifyOptions),
    percent => t('context-low-warning', { percent }),
    CONTEXT_WARNING_BUFFER_TOKENS,
  )
  const { resetContextWarning, checkContextWarning, trackPending, untrackPending } = bookkeeping

  // IDE selection link: one IdeChannel per channel, started in the
  // background against the session cwd (lock discovery needs it; env
  // direct-connect does not). start() never throws and degrades on its
  // own, so a missing IDE costs nothing and startup never waits on the
  // loopback dial.
  const ideChannel = new IdeChannel(async current => {
    if (!owner.current()) return
    notify(t('ide-discovery-ambiguous'), { color: 'warning', timeoutMs: 8000 })
    // An embedder may still be loading history. Local output must follow it
    // without reserving the transcript ahead of a genuine live event.
    const history = feed.historyReplay
    if (history !== undefined) await history
    if (!owner.current() || !current()) return
    channelCommands(state).pushLocal(t('ide-discovery-ambiguous'), [
      t('ide-discovery-ambiguous-reason'), t('ide-discovery-ambiguous-recovery'),
    ])
  })
  // The loopback link lives outside every other owner: own its stop at once
  // so a construction failure past this line releases it (`stop` is
  // idempotent; `releaseContributions` stops it again in its finally).
  owner.own(() => { ideChannel.stop() })
  let currentSelection: SelectionSnapshot | undefined
  ideChannel.onSelection(snapshot => {
    // The channel already clears empty snapshots internally; mirror that here
    // so consumption reads one consistent variable.
    currentSelection = snapshot.isEmpty ? undefined : snapshot
    // Live prompt-footer badge: the selection must reach the screen before
    // the user submits. emit() bumps `version` so the useSyncExternalStore
    // tree re-renders with the new badge immediately.
    state.selection = currentSelection
    state.emit()
  })
  /**
   * Re-target the IDE selection link when the session's working directory
   * changes (/resume, /workspace, /new, an adopted background session).
   * Otherwise a selection from the old workspace stays visible (the badge
   * shows it and the next submit attaches the wrong file) and the old link
   * keeps pushing the old window's selections into the new one. rebind()
   * drops the link and rediscovers against the new cwd. Callers set
   * state.cwd before this runs, so it reads the fresh value.
   */
  const resetIdeSelection = (): void => {
    currentSelection = undefined
    state.selection = undefined
    state.emit()
    void ideChannel.rebind(state.cwd).catch(() => {})
  }
  const selectionAttachments = createSelectionAttachments()
  // "Send to Chat": staged panel contexts are session-scoped like the
  // selection above. The registry writes through the live state, so every
  // session-projection reset clears them with everything else, and the
  // submit path takes them all in one step. Backend-neutral: the context is
  // sent as one more text block of the submission.
  const contextRegistry = createAttachedContextRegistry(() => state, () => state.emit())
  /**
   * Images for a session that takes them itself (the `images` capability):
   * held in memory by the core (local-images.ts), under the bound session's
   * limits; a DSH session keeps the attachments service.
   */
  let localImageStore: LocalImageStore | undefined
  const localImages = (): LocalImageStore | undefined => {
    if (binding.session.capabilities.images === undefined) return undefined
    localImageStore ??= createLocalImageStore(() => binding.session.capabilities.images?.limits ?? NO_IMAGES)
    return localImageStore
  }
  const composer = createComposerImages(ctx, owner, {
    generation: () => state.agentBindingGeneration,
    sessionId: () => state.agentId,
    localImages,
    retainedStageIds: () => new Set(state.pending.filter(item => item.orphaned === true).flatMap(item => item.images.map(image => image.stageId))),
  })
  const files = createCoreFiles(ctx, {
    owner,
    binding,
    state: () => state,
    host,
    localFallback: () => extension.localFs !== false,
    // Read late: the session controls are built after the files.
    mcpServers: () => controls.mcpServers(),
  })
  const serialQueue = createSerialFollowupQueue<UserTextOrigin>()
  owner.own(() => { serialQueue.clear() })
  let serialDrainPending = false
  const drainSerialQueue = (): void => {
    const capture = binding.capture()
    const session = capture.session
    if (session.inputConcurrency !== 'serial') return
    if (!owner.current() || !binding.isCurrent(capture)) return
    if (inputConvergence.cancelInFlight || state.cancelPending) return
    if (session.status !== 'idle' || serialQueue.size === 0) return
    if (serialQueue.draining) {
      serialDrainPending = true
      return
    }
    void serialQueue.drainNext(session, {
      isCurrent: entry => owner.current()
        && binding.session === entry.origin.session
        && state.agentBindingGeneration === entry.origin.generation,
    }).then(outcome => {
      if (outcome.kind === 'stale') {
        inputDelivery.retireAttachment(outcome.entry.id)
        untrackPending(outcome.entry.id)
      } else if (outcome.kind === 'submitted') {
        if (!outcome.result.accepted) {
          inputDelivery.retireAttachment(outcome.entry.id)
          const hold = session.status === 'disposed' || (outcome.result.dropped === true && outcome.result.command !== true)
          untrackPending(outcome.entry.id, hold)
          const reason = outcome.result.reason !== undefined && outcome.result.reason !== ''
            ? outcome.result.reason
            : t('input-not-accepted')
          if (owner.current()) {
            if (hold) notify(t('input-refused-held', { reason }), { color: 'warning', timeoutMs: 6000 })
            else notify(reason, { color: 'warning', timeoutMs: 4000 })
          }
        }
      } else if (outcome.kind === 'error') {
        inputDelivery.retireAttachment(outcome.entry.id)
        untrackPending(outcome.entry.id)
        const message = outcome.error instanceof Error ? outcome.error.message : String(outcome.error)
        logForDebugging(`submit: serial followup delivery failed (${message})`)
        if (owner.current()) notify(t('send-failed', { err: message }), { color: 'error' })
      }
      const continueAfterFailure =
        (outcome.kind === 'stale' || outcome.kind === 'error' || (outcome.kind === 'submitted' && !outcome.result.accepted))
        && serialQueue.size > 0
        && session.status === 'idle'
      if (serialDrainPending || continueAfterFailure) {
        serialDrainPending = false
        drainSerialQueue()
      }
    })
  }
  const inputDelivery = createInputDelivery(ctx, owner, binding, () => state,
    (...args) => notify(...args), trackPending, untrackPending, composer,
    () => currentSelection, (messageId, info) => selectionAttachments.remember(messageId, info),
    files.fallbackFs, localImages, () => contextRegistry.consume(),
    serialQueue, () => drainSerialQueue())
  const { dispatchUserText, withDecisionPending, clearStagedImages } = inputDelivery
  /** Monotonic token: only the latest `interruptAndDeliver` re-queues, so a
   *  second interrupt while the abort settles cannot double-deliver. */
  const inputConvergence: InputConvergence = { interruptSeq: 0, cancelInFlight: false, cancelCause: undefined }
  /**
   * Monotonic counter for parent-mediated message intents. The intentId
   * names the local submission only. It is never a durable message id, and
   * the parent's own SendMessage call (whenever the model makes it) is
   * matched by its call id, not by this.
   */
  let agentMessageIntents = 0

  const actionReadiness = createChannelActionReadiness()
  const getReadyActions = (): ChannelActionDelegates => {
    owner.assertActive()
    return actionReadiness.getReadyActions()
  }
  const actionMethods = createChannelActionMethods(getReadyActions)

  const backendLabel = options.backendLabel ?? initialSession.ref.backendId
  const snapshotOf = (session: AgentSession) => channelCapabilities({
    backendId: session.ref.backendId,
    backendLabel,
    capabilities: session.capabilities,
    dsh: false,
    resume: options.openSession !== undefined && options.sessionCatalog !== undefined,
    deleteAction: options.sessionCatalog?.deleteAction,
    ...(session.inputConcurrency === undefined ? {} : { inputConcurrency: session.inputConcurrency }),
  })
  const initialCapabilities = snapshotOf(initialSession)
  /**
   * `ChannelUi.capabilities()` for a session no extension describes: what the
   * session itself serves, in the composition-fact vocabulary the UI routes
   * `/compact` and `/plan` by. `/compact` is the channel's compact action
   * (delegated to the session's `compact` capability); `/plan` has no
   * registry route (a backend's plan mode is one of its native modes).
   */
  const sessionAgentCapabilities = (): AgentCapabilities => {
    const caps = binding.session.capabilities
    const compact = caps.compact !== undefined
    return {
      compact: compact ? { route: 'local' } : { route: 'none', reasonKey: 'capability-reason-no-compaction' },
      plan: { route: 'none', reasonKey: 'capability-reason-no-plan-command' },
      compaction: compact,
      pruner: false,
      questionTool: caps.questions !== undefined,
      skills: false,
    }
  }
  // Official occupancy source (absent in compositions without the token meter,
  // and never holding a non-DSH session's id): `read` is a cached lookup, so
  // the accessor on the state below stays cheap.
  const contextPressure = options.contextPressure
  const team = options.team
  const timeline = options.timeline
  const executionHost = options.executionHost

  /**
   * The subagent control for `session`: interrupt always; the transcript read
   * and messaging only while the session serves them. Rebuilt per adoption.
   */
  const subagentControlFor = (session: AgentSession): ChannelState['subagentControl'] => {
    const messaging = session.capabilities.subagents?.messaging
    return {
      interrupt: agentId => {
        const control = binding.session.capabilities.subagents
        if (control === undefined) { unavailable('agents'); return false }
        const subagent = activity.subagent(agentId)
        if (subagent === undefined || (subagent.status !== 'running' && subagent.status !== 'starting')) return false
        void control.interrupt(subagent.agentId).then(stopped => {
          if (!stopped && owner.current()) notify(t('subagent-interrupt-failed', { id: subagent.agentId.slice(0, 8) }), { color: 'warning', timeoutMs: 6000 })
        }, (error: unknown) => {
          if (owner.current()) notify(t('capability-failed', { name: 'agents', err: error instanceof Error ? error.message : String(error) }), { color: 'error', timeoutMs: 8000 })
        })
        return true
      },
      // The child transcript source exists only while the bound session's
      // `subagents.history` capability does (Claude's store read; the DSH
      // extension replaces this whole control with one backed by its own
      // child transcript reader). The detail scene renders a Transcript page
      // only when this method exists. A failed read resolves null, so the
      // scene shows "unavailable" rather than an empty transcript.
      ...(session.capabilities.subagents?.history === undefined ? {} : {
        history: (agentId: string, window?: import('../../../agent/capabilities.js').SubagentTranscriptWindow): Promise<SubagentTranscriptView | null> => {
          const history = binding.session.capabilities.subagents?.history
          if (history === undefined) return Promise.resolve(null)
          return history(agentId, window).catch(() => null)
        },
      }),
      /** Parent-mediated messaging uses the session's submit pipeline. */
      ...(messaging === undefined ? {} : {
        message: {
          via: messaging,
          steer: false as const,
          listTargets: (): Promise<readonly AgentIdentity[]> => Promise.resolve(state.subagents.map(sub => ({
            agentId: sub.agentId,
            ...(sub.sessionId === undefined ? {} : { sessionId: sub.sessionId }),
            label: sub.description,
            ...(sub.mode === undefined ? {} : { mode: sub.mode }),
            status: sub.status,
          }))),
          submit: (input: AgentMessageSubmitInput): Promise<AgentMessageSubmitResult> => {
            const text = input.text.trim()
            if (text === '') return Promise.resolve({ ok: false, reason: 'failed', message: 'empty text' })
            const name = input.targetName !== undefined && input.targetName.trim() !== '' ? input.targetName.trim() : input.targetId
            const tool = binding.session.capabilities.subagents?.messagingTool
            const envelope = tool === undefined ? t('agent-message-envelope', { name, id: input.targetId, text }) : t('agent-message-native-envelope', { tool, name, id: input.targetId, text })
            const intentId = `agent-message-${(agentMessageIntents += 1)}`
            dispatchUserText(envelope, 'followup', [], undefined)
            return Promise.resolve({ ok: true, intentId, state: 'issued' })
          },
          messages: () => activity.agentMessages(),
        },
      }),
    }
  }

  const state: ChannelState = {
    ...createInputActions(() => state, () => binding.session, owner, inputConvergence,
      composer,
      (text, placement, images, attach, contexts) => dispatchUserText(text, placement, images, attach, contexts),
      (command, includeInContext) => getReadyActions().runLocalCommand(command, includeInContext),
      sessionId => { extension.touchSession?.(sessionId) },
      session => feed.watchCancellation(session),
      serialQueue,
      inputDelivery.retireAttachment),
    subscribe: emitter.subscribe,
    emit: emitter.emit,
    emitStream: emitter.emitStream,
    ...createSettingsHosts(ctx, owner.assertActive),
    ...createPreferences(() => state),
    /** Mount-owned settings namespace: the section registers under it, so this
     *  is the only ns whose section carries the TUI's user layer. */
    settingsNamespace: options.settingsNs ?? 'dsh-tui',
    // The open-time recap is an extension feature (DSH: one LLM call).
    autoRecapOnOpen: false,
    ...createInitialChannelView(options, {
      agentId: initialSession.ref.sessionId,
      sessionId: initialSession.ref.sessionId,
      // The unmarked base mode: backend-native modes are a capability.
      mode: DEFAULT_SESSION_MODES[0]!,
      cwdDescription: host.workspaceService.describe(options.cwd).description ?? options.cwd,
    }),
    // Deprecated pre-rename alias of `minimalUi`. An accessor is required here
    // (a field set in createInitialChannelView would be copied by the spread
    // into a stale data property). Read-only on purpose: the only supported
    // write path is `setMinimalUi()` / its `setMinimal()` alias.
    get minimal(): boolean {
      return state.minimalUi
    },
    /**
     * Context occupancy is derived on read, not stored: the cached host
     * projection value (a map lookup) combined with this channel's own
     * fallback sample and capacity. An accessor avoids republishing it from
     * every site that can move the window or the sample (replay, resume,
     * model switch, reset).
     */
    get contextOccupancy() {
      return resolveContextOccupancy(
        contextPressure?.read(state.sessionId),
        state.lastUsage,
        state.contextWindow,
        feed.projector.contextUsage(),
      )
    },
    /**
     * The composition half of the same meter unit, derived on read for the same
     * reason (and refreshed by the same change feed). `undefined` on a harness
     * whose meter publishes no `contextBreakdown`: the bar then weights its
     * fills with this channel's own per-content-type estimates alone.
     */
    get contextBreakdown() {
      return resolveContextBreakdown(contextPressure?.readBreakdown?.(state.sessionId))
    },
    /** The bound session's Agent Team, a cached read of the team source. */
    get team() {
      return team?.teamOf(state.sessionId)
    },
    /** The bound session's task timeline, a cached read of the timeline source. */
    get timeline() {
      return timeline?.timelineOf(state.sessionId)
    },
    /** The bound session's execution host (absent while it runs locally). */
    get executionHost() {
      return executionHost?.hostOf(state.sessionId)
    },
    editTimeline: async request => {
      if (!owner.current() || timeline === undefined) return { ok: false, reason: 'unavailable' }
      // The edit and the message it posts belong to the session that asked:
      // a switch while the service call is in flight must not post the
      // request into the next session.
      const sessionId = state.sessionId
      return await timeline.edit(sessionId, request, {
        working: () => state.working,
        post: text => {
          if (!owner.current() || state.sessionId !== sessionId) return Promise.resolve(false)
          // The web client's rule: steer into a running turn, otherwise queue.
          // Through the generated-text entry, not the composer's submit: a plan
          // title never reads as a `!` shell route, the chat draft's staged
          // attachments stay for the user's own next submit, and the result is
          // the real admission (a cancelled or refused message is not posted).
          return inputDelivery.deliverGeneratedText(text, state.working ? 'steer' : 'followup')
        },
      })
    },
    commandList: localCommandsFor(initialCapabilities.commands),
    backendCapabilities: initialCapabilities,
    capabilities: () => extension.agentCapabilities?.() ?? sessionAgentCapabilities(),
    get sessionRef() {
      const ref = binding.session.ref
      return { backendId: ref.backendId, sessionId: ref.sessionId }
    },
    get liveTurnEnds() { return feed.liveTurnEnds() },
    costReport: undefined,
    rateLimit: undefined,
    get olderHistory(): boolean {
      return extension.loadOlder === undefined && !viewCleared() && (binding.session.capabilities.transcript?.hasOlder() ?? false)
    },
    backendInit: () => {
      const fence = mcpFence()
      const init = fence.session.capabilities.init
      if (extension.delegates?.initWorkspace !== undefined || init === undefined) return undefined
      return { run: () => guarded('init', false, async () => {
        if (!fence.current()) return false
        await init.run()
        return true
      }, fence.current) }
    },
    backendAuth: () => {
      const fence = mcpFence()
      const auth = fence.session.capabilities.auth
      if (auth === undefined) return undefined
      const oauth = (ctx.get('dshAuth') as { api?: OAuthSetupHost } | undefined)?.api
      const backend = state.backendCapabilities.backendLabel
      return { login: async present => {
        const login = auth.login?.bind(auth)
        if (login !== undefined) {
          const loginOAuth = oauth === undefined || auth.oauthProvider === undefined ? undefined : async () => {
            const outcome = await present(oauth, auth.oauthProvider!)
            return outcome === 'added' || outcome === 'updated'
          }
          await guarded('login', undefined, () => login(loginOAuth))
          return
        }
        const lines = await auth.status().then(report => report.lines)
          .catch((error: unknown) => [t('capability-failed', { name: 'login', err: error instanceof Error ? error.message : String(error) })])
        channelCommands(state).pushLocal('/login', [t('login-backend-heading', { backend }), ...lines, ...(oauth === undefined ? [t('login-backend-no-oauth')] : [])])
        if (oauth === undefined || auth.oauthProvider === undefined) return
        const outcome = await present(oauth, auth.oauthProvider)
        if (outcome !== 'added' && outcome !== 'signed-out') return
        try {
          await auth.reconnect()
          notify(t('login-backend-reconnected', { backend }), { color: 'success' })
        } catch (error) {
          notify(t('login-backend-reconnect-failed', { err: error instanceof Error ? error.message : String(error) }), { color: 'error', timeoutMs: 8000 })
        }
      },
      logout: () => guarded('logout', false, async () => {
          if (!fence.current()) return false
          if (auth.logout !== undefined) {
            await auth.logout()
            return true
          }
          if (oauth === undefined || auth.oauthProvider === undefined) {
            notify(t('login-backend-no-oauth'), { color: 'warning' })
            return false
          }
          const removed = await oauth.logout(auth.oauthProvider)
          if (fence.current()) notify(t(removed ? 'login-backend-oauth-removed' : 'login-backend-oauth-missing', { provider: auth.oauthProvider }), { color: removed ? 'success' : 'warning', timeoutMs: 8000 })
          // Do not reconnect or call the native auth capability: a native
          // login is not ours to erase; already-loaded tokens need a restart.
          return removed
        }, fence.current),
      }
    },
    backendChannels: () => {
      const fence = mcpFence()
      const channels = fence.session.capabilities.channels
      if (channels === undefined) return undefined
      const activeId = channels.activeId()
      // Keep the connection before this host's writes: save may replace the
      // active row under the same id before activate decides whether to restart.
      const fingerprint = channels.list().find(option => option.id === activeId)?.connection?.fingerprint
      const restartFor = (option: import('../../../adapter/ports/channel-view.js').BackendChannelOption): boolean =>
        fingerprint !== option.connection?.fingerprint
      const write = <T>(fallback: T, run: () => T): T => {
        if (!fence.current()) return fallback
        try {
          return run()
        } catch (error) {
          if (fence.current()) notify(t('capability-failed', { name: 'channel', err: error instanceof Error ? error.message : String(error) }), { color: 'error', timeoutMs: 8000 })
          return fallback
        }
      }
      return {
        snapshot: () => ({ channels: channels.list(), activeId: channels.activeId() }),
        activate: id => write({ ok: false, restart: false }, () => {
          const option = channels.list().find(option => option.id === id)
          if (option === undefined) { unavailable('channel'); return { ok: false, restart: false } }
          const restart = restartFor(option)
          if (restart && state.working) {
            notify(t(WORKING_GATE_NOTICES.channel), { color: 'warning' })
            return { ok: false, restart }
          }
          channels.setActive(id)
          try {
            controls.refreshModelDisplay(fence.session)
            state.emit()
          } catch (error) {
            logForDebugging(`channel: model display refresh failed (${error instanceof Error ? error.message : String(error)})`)
          }
          return { ok: true, restart }
        }),
        importFromSettings: () => write(undefined, () => {
          const importingActiveId = channels.activeId()
          const option = channels.importFromSettings()
          // Report here, where a normal empty import is distinct from failure.
          notify(option === undefined ? t('channel-import-none') : t('channel-import-done', { name: option.name }), { color: option === undefined ? 'warning' : 'success' })
          return option === undefined ? undefined : { option, restart: option.id === importingActiveId && restartFor(option) }
        }),
        save: input => write(undefined, () => channels.save(input)),
        remove: id => write(false, () => channels.remove(id)),
        peekImport: () => {
          try { return channels.peekSettingsImport() } catch { return undefined }
        },
      }
    },
    backendModes: () => {
      const fence = mcpFence()
      const modes = fence.session.capabilities.modes
      if (modes === undefined) return undefined
      return {
        snapshot: () => {
          const list = modes.list()
          return {
            modes: list.map(mode => ({ id: mode.id, name: mode.label, ...(mode.description === undefined ? {} : { description: mode.description }) })),
            currentIndex: list.findIndex(mode => mode.id === modes.current()),
          }
        },
        set: id => guarded('mode', false, async () => {
          if (!fence.current()) return false
          if (!modes.list().some(mode => mode.id === id)) { unavailable('mode'); return false }
          await modes.set(id)
          return true
        }, fence.current),
      }
    },
    backendMcp: () => {
      const fence = mcpFence()
      const mcp = fence.session.capabilities.mcp
      if (mcp?.reconnect === undefined || mcp.toggle === undefined) return undefined
      const run = (name: string, key: 'mcp-reconnected' | 'mcp-enabled' | 'mcp-disabled', action: () => Promise<void>): Promise<boolean> =>
        guarded('mcp', false, async () => {
          if (!fence.current()) return false
          await action()
          if (fence.current()) {
            notify(t(key, { name }), { color: 'success' })
            controls.mcpReport(fence.session, fence.current)
          }
          return true
        }, fence.current)
      return {
        reconnect: name => run(name, 'mcp-reconnected', () => mcp.reconnect!(name)),
        toggle: (name, enabled) => run(name, enabled ? 'mcp-enabled' : 'mcp-disabled', () => mcp.toggle!(name, enabled)),
      }
    },
    backendGoals: () => {
      const fence = mcpFence()
      const goals = fence.session.capabilities.goals
      if (goals === undefined) return undefined
      // The capability only asks for the change: the goal itself arrives as
      // `goal.change` (projected like every other session fact).
      const run = (key: 'goal-backend-set' | 'goal-backend-paused' | 'goal-backend-resumed' | 'goal-backend-cleared', action: () => Promise<void>): Promise<boolean> =>
        guarded('goal', false, async () => {
          if (!fence.current()) return false
          await action()
          if (fence.current()) notify(t(key), { color: 'success' })
          return true
        }, fence.current)
      return {
        set: (objective, options) => run('goal-backend-set', () => goals.set(objective, options?.tokenBudget === undefined ? undefined : { tokenBudget: options.tokenBudget })),
        pause: () => run('goal-backend-paused', () => goals.pause()),
        resume: () => run('goal-backend-resumed', () => goals.resume()),
        clear: () => run('goal-backend-cleared', () => goals.clear()),
      }
    },
    ...actionMethods,
    subagentControl: subagentControlFor(initialSession),
    jobControl: {
      kill: id => {
        const tasks = binding.session.capabilities.tasks
        if (tasks === undefined) { unavailable('jobs'); return false }
        const job = activity.job(id)
        if (job === undefined || (job.status !== 'running' && job.status !== 'stopping')) return false
        void tasks.stop(id).then(stopped => {
          if (!stopped && owner.current()) notify(t('jobs-kill-failed', { id }), { color: 'error', timeoutMs: 6000 })
        }, (error: unknown) => {
          if (owner.current()) notify(t('capability-failed', { name: 'jobs', err: error instanceof Error ? error.message : String(error) }), { color: 'error', timeoutMs: 8000 })
        })
        return true
      },
      watchOutput: id => activity.watchOutput(id),
    },
    stagedImageGeneration: composer.stagedImageGeneration,
    stageImage: composer.stageImage,
    stageComposerImage: composer.stageComposerImage,
    hasStagedImage: composer.hasStagedImage,
    discardStagedImage: composer.discardStagedImage,
    stagedImage: composer.stagedImage,
    stagedImageLimits: composer.stagedImageLimits,
    // "Send to Chat" projection + actions (see `contextRegistry` above; its
    // methods close over the registry's own state, so they carry no `this`).
    attachedContexts: [],
    attachContext: contextRegistry.attach,
    detachContext: contextRegistry.detach,
    // The core rewind prompt (capability-backed); the DSH extension
    // replaces it with its plugin-decision prompt.
    promptRewind: row => sessionActions.promptRewind(row),
    buildSessionTree: () => {
      unavailable('tree')
      return Promise.resolve(null)
    },
    notify: createChannelNotifications(() => state, owner),
    permissionPresets: () => unavailablePermissionPresetSnapshot(),
    settingsSections: () => host.settingsSectionsRuntime?.list() ?? [],
    subscribeSettingsSections: listener => emitter.subscribe(listener),
    pluginScene: host.sceneRuntime?.active,
    openPluginScene: id => host.sceneRuntime?.open(id) ?? false,
    closePluginScene: () => { host.sceneRuntime?.close() },
    releaseContributions() {
      // Owner cleanup is exhaustive, but it can report an external cleanup
      // failure. The emitter and the IDE loopback link live outside the owner
      // and must still stop whichever earlier step throws; a plain trailing
      // ideChannel.stop() would be skipped when owner.dispose() throws and
      // leak the socket.
      try {
        owner.dispose()
      } finally {
        try { emitter.dispose() } finally { ideChannel.stop() }
      }
    },
    // The core trajectory uses the same raw-event port shape as each source.
    traceEvents: () => agentTrajectory.events(),
    // Per-agent lane drilldown from the same fold. When an extension owns the
    // trajectory (DSH: raw history) the fold receives no events, so lanes()
    // is empty and the scope filter is not offered; the raw DSH log has no
    // lane attribution to filter by.
    trajectoryLanes: () => agentTrajectory.lanes(),
    trajectoryLaneEvents: (agentId: string, descendants?: boolean) =>
      descendants === true ? agentTrajectory.descendantEvents(agentId) : agentTrajectory.laneEvents(agentId),
    // The source label: the core serves the trajectory from the neutral
    // AgentEvent fold; the DSH extension overrides the label together with
    // the source accessors.
    trajectoryBackendLabel: () => t('trajectory-backend-agent-events'),
    // Trajectory availability: the core mounts the neutral AgentEvent fold,
    // so a session it serves alone reports 'empty' before the first mapped
    // event and 'supported' after. 'unsupported' is only for a composition
    // that mounted no source at all (decided from the composition, never by
    // backendId). The DSH extension overrides both accessors with its raw
    // history.
    trajectorySource: () => (agentTrajectory.events().length === 0 ? 'empty' : 'supported'),
  }

  // Register the raw state before any extension can synchronously publish a
  // callback. The renderer lease binds its external authority later, but this
  // owner already makes teardown and construction failure fail closed.
  registerChannelOwner(state, owner)

  // The projection's change feed is the only thing that can move occupancy
  // between session events (a compaction rewriting the surface, the prompt
  // growing before the next request); republish so the footer, the status
  // commands and the warning read the fresh value immediately. The store is
  // host-wide and the emit is unconditional; the accessor already ignores
  // another session's value.
  if (contextPressure !== undefined) {
    owner.own(contextPressure.subscribe(() => {
      if (owner.current()) state.emit()
    }))
  }
  // Same for the team roster: the Lead log moves it between this session's events.
  if (team !== undefined) {
    owner.own(team.subscribe(() => {
      if (owner.current()) state.emit()
    }))
  }
  // And the timeline and execution host: service edits and plugin toggles
  // move them without a transcript event.
  for (const source of [timeline, executionHost]) {
    if (source === undefined) continue
    owner.own(source.subscribe(() => {
      if (owner.current()) state.emit()
    }))
  }

  const controls = createSessionControls({ state: () => state, backendLabel: () => state.backendCapabilities.backendLabel })
  const feed = createBindingFeed(ctx, {
    owner,
    binding,
    state,
    options,
    inputConvergence,
    projection: {
      rowIds, resetContextWarning,
      jobs: NO_JOB_FEED,
      activity: { apply: (event, replaying) => { if (activityOwned()) activity.apply(event, replaying) } },
      trajectory: { observe: (event, replaying) => { if (trajectoryOwned()) agentTrajectory.observe(event, replaying) } },
      checkContextWarning, notify: (...args) => notify(...args),
      // Read per event (late row).
      get renderer() { return host.rendererRuntime },
      selectionAttached: messageId => selectionAttachments.take(messageId),
    },
    resetTrajectory: () => { if (trajectoryOwned()) agentTrajectory.reset() },
    // The image store follows the swap now, while the held rows that keep
    // their images are still listed (#1651): delivering or editing one
    // later must not be what notices the swap.
    rebound: () => {
      composer.stagedImageGeneration()
      for (const entry of serialQueue.takeAll()) inputDelivery.retireAttachment(entry.id)
    },
    onSerialIdle: () => drainSerialQueue(),
    onSerialDisposed: () => {
      for (const entry of serialQueue.takeAll()) inputDelivery.retireAttachment(entry.id)
    },
    retireAttachment: inputDelivery.retireAttachment,
    controls,
    hooks: () => extension.bind ?? {},
    onReset: event => { resetConversation(event) },
  })
  /**
   * The backend reset the conversation in place (Claude `conversation_reset`:
   * a plan-mode exit that clears the context, a fresh-session flow). The
   * rows, subagent and job rosters, usage, cost and title all belonged to
   * the discarded conversation, so they go as on a session switch and a
   * notice row says why. Queued inputs stay (the backend still runs them).
   * Unlike the TUI's own view-only `/clear`, this follows a reset the
   * backend made.
   */
  const resetConversation = (event: { readonly trigger: string }): void => {
    state.rows.length = 0
    markChannelReadDirty(state.rows)
    rowIds.value = 0
    feed.resetProjection()
    extension.dropRows?.()
    if (activityOwned()) activity.reset()
    // The discarded conversation's trajectory goes with its rows: the fold
    // restarts empty and the report goes back to 'empty'.
    if (trajectoryOwned()) agentTrajectory.reset()
    state.todos = []
    state.sessionTitle = ''
    state.tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, peak: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, idle: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }
    state.mainCost = {}
    state.subagentCost = []
    state.costReport = undefined
    state.lastUsage = undefined
    state.turnUsage = undefined
    state.turnOutcome = undefined
    state.contextSegments = { system: 0, prompt: 0, assistant: 0, thinking: 0, tools: 0 }
    state.activeToolCount = 0
    state.responseChars = 0
    state.compaction = undefined
    resetContextWarning()
    // The history before the reset is another conversation's: "load
    // earlier" never brings it back above this view.
    clearedGeneration = state.agentBindingGeneration
    const key = event.trigger === 'clear' ? 'conversation-reset-clear'
      : event.trigger === 'plan_mode_exit' ? 'conversation-reset-plan'
        : event.trigger === 'fresh_session' ? 'conversation-reset-fresh'
          : 'conversation-reset'
    state.rows.push({ id: rowIds.value++, kind: 'notice', text: t(key) })
    state.emit()
  }

  /** `!!` commands on their way to the session (`/new` waits them out). */
  const shellInputs = { started: 0, inFlight: 0 }
  const sessionSwitch = createSessionSwitch(ctx, {
    owner,
    binding,
    state: () => state,
    notify,
    withDecisionPending,
    conversationKey: session => extension.conversationKey?.(session) ?? session,
    describeWorkspace: cwd => host.workspaceService.describe(cwd),
    resetIdeSelection,
    clearStagedImages,
    opener: () => extension.newSession ?? defaultOpeners?.create,
    resumeOpener: () => extension.resumeSession ?? defaultOpeners?.resume,
    activity: () => {
      const fifo = inputDelivery.activity()
      return {
        inputs: fifo.dispatched + shellInputs.started,
        unsettled: fifo.unsettled || shellInputs.inFlight > 0,
        turnStarts: feed.router.turnStarts(),
        ...(fifo.parked !== undefined ? { parked: fifo.parked } : shellInputs.inFlight > 0 ? { parked: '!!' } : {}),
      }
    },
    unavailable,
  })
  /** `/new` and `/resume` on a session no extension claims: the backend's
   *  own `open`. */
  const defaultOpeners = options.openSession === undefined ? undefined : createBackendOpener({
    open: options.openSession,
    state,
    rowIds,
    resetProjection: feed.resetProjection,
    resetActivity: candidate => {
      activity.reset()
      if (activityOwned()) state.subagentControl = subagentControlFor(candidate)
    },
    snapshotOf,
    resetControls: controls.reset,
    bind: seed => feed.bind(seed),
    attach: candidate => { attachOnAdopt(candidate) },
    bound: () => binding.session,
    mounts: SESSION_MOUNT_LEDGER,
    ...(options.sessionPrefs === undefined ? {} : { touch: (sessionId: string) => options.sessionPrefs?.touch(sessionId) }),
    notify,
  })
  /** The browser's catalog, `/resume`, `/fork` and the rewind (core). */
  const sessionActions = createCoreSessionActions({
    owner,
    session: () => binding.session,
    state: () => state,
    notify,
    unavailable,
    catalog: options.sessionCatalog,
    prefs: options.sessionPrefs,
    resumeCommand: options.resumeCommand,
    resume: (sessionId, kind) => sessionSwitch.resumeSession(sessionId, kind),
    // `/resume` (the browser's open) also needs the catalog, the same rule
    // as the capability snapshot; a rewind adopts its fork by `open` alone.
    canOpen: options.openSession !== undefined && options.sessionCatalog !== undefined,
  })

  const local = createCoreLocalActions(ctx, {
    owner,
    binding,
    state,
    rowIds,
    get workspace() { return host.workspaceService },
    resetProjection: feed.resetProjection,
    notify,
    unavailable,
    dropRows: () => {
      extension.dropRows?.()
      if (activityOwned()) activity.dropRows()
    },
    loadOlder: () => extension.loadOlder ?? (binding.session.capabilities.transcript === undefined ? undefined : transcriptLoadOlder),
    beginInput: () => {
      shellInputs.started += 1
      shellInputs.inFlight += 1
      let ended = false
      return () => {
        if (ended) return
        ended = true
        shellInputs.inFlight -= 1
      }
    },
  })
  const reports = createCoreReports({ owner, binding, state: () => state })
  /**
   * Adopt the startup session once its open settles (`options.startup`). No
   * switch: no veto, no switched notice, and the rows stay. A failed open
   * leaves the placeholder bound and `ready` false, with a notice row
   * pointing at `/new` (or a `StartupOpenError`'s own hint).
   */
  const adoptStartup = (startup: NonNullable<ChannelLaunchOptions['startup']>): void => {
    const adoption = binding.capture()
    let history: readonly AgentEvent[] = []
    let route: ChannelStartup['route']
    let agentPreset: string | undefined
    const backend = state.backendCapabilities.backendLabel
    // The shared open-failure funnel: also the tail segment's, so a throw
    // after a successful open can never escape as an unhandled rejection.
    const onOpenFailed = (error: unknown): void => {
      // Released, or a `/new` / `/resume` replaced the placeholder first.
      // A tail throw released the channel (binding.adopt's rollback), so it
      // takes this same early exit.
      if (!owner.current() || binding.session !== adoption.session) return
      logForDebugging(`channel: startup session failed to open (${error instanceof Error ? error.message : String(error)})`)
      // A notice is one line: the reason's first line, and the way out on a
      // row of its own so a long reason cannot crowd it out.
      const reason = (error instanceof Error ? error.message : String(error)).split('\n')[0]
      state.startupFailure = reason
      state.rows.push({ id: rowIds.value++, kind: 'notice', text: t('startup-open-failed', { backend, err: reason }) })
      state.rows.push({ id: rowIds.value++, kind: 'notice', text: error instanceof StartupOpenError ? error.hint : t('startup-open-failed-hint') })
      state.emit()
    }
    void binding.prepare(adoption, async () => {
      const opened = await startup
      history = opened.history
      route = opened.route
      agentPreset = opened.agentPreset
      return opened.session
    }).then(async candidate => {
      try {
        if (adoptPrepareHook !== undefined) {
          const prepare = adoptPrepareHook
          adoptPrepareHook = undefined
          await prepare(candidate)
        }
        binding.adopt(candidate, adoption, (_previous, disposePrevious) => {
          feed.resetProjection()
          if (activityOwned()) {
            activity.reset()
            state.subagentControl = subagentControlFor(candidate)
          }
          state.agentId = candidate.ref.sessionId
          state.sessionId = candidate.ref.sessionId
          // A resumed session runs where it was recorded, known only now.
          state.cwd = candidate.cwd
          state.displayCwd = host.workspaceService.describe(candidate.cwd).description ?? candidate.cwd
          state.backendCapabilities = snapshotOf(candidate)
          // Route and preset the opener resolved only now; written before the
          // extensions attach, so theirs win.
          if (route !== undefined) {
            state.provider = route.provider
            state.model = route.model
          }
          if (agentPreset !== undefined) state.agentPreset = agentPreset
          controls.reset()
          attachOnAdopt(candidate)
          state.ready = true
          state.startupFailure = undefined
          feed.bind(history)
          disposePrevious('dispose')
          state.emit()
        })
        // The placeholder's cwd is provisional, even when it happens to match.
        resetIdeSelection()
        // Deferred startup runs `refreshGitBranch()` right after adoption; probing
      // the placeholder session before the real host shell mounts only wastes I/O.
      if (options.startup === undefined) refreshGitBranch()
        scheduleSessionPreload()
        markBoot('startup-adopted')
      } catch (error) {
        // The tail segment runs after the open succeeded; its throws take
        // the open-failure funnel below instead of an unhandled rejection.
        // binding.adopt() already revoked a failed transaction (the candidate
        // is closed, the channel released); a throw from before that point
        // still owns a prepared candidate, so hand it back for closing.
        logForDebugging(`channel: startup adoption tail failed (${error instanceof Error ? error.message : String(error)})`)
        try { await binding.abandon(candidate) } catch { /* a failed close must not mask the setup error */ }
        throw error
      }
    }).catch(onOpenFailed)
  }
  /** A fresh session in another directory (the session browser's new-session
   *  card, `/workspace`'s handoff): the core `/new` with a target. */
  const workspaces = createWorkspaceActions(state, {
    owner,
    get service() { return host.workspaceService },
    newSession: target => sessionSwitch.newSession(target),
    refreshGitBranch: () => refreshGitBranch(),
    notify,
  })
  /** The actions the core serves itself (read at install time: the
   *  completion catalog is the extension's). */
  const coreDelegates = (): Partial<ChannelActionDelegates> => ({
    // The host binds these once, while the placeholder still has no roster.
    bindApprovalStore: store => { if (adoptHook !== undefined) adoptHook.approvalStore = store },
    bindQuestionStore: store => { if (adoptHook !== undefined) adoptHook.questionStore = store },
    commandCompletions: files.commandCompletions(extension.completions ?? NO_COMPLETION_CATALOG),
    runLocalCommand: local.runLocalCommand,
    loadOlder: local.loadOlder,
    clear: () => {
      local.clear()
      clearedGeneration = state.agentBindingGeneration
    },
    setActivityFrames: local.setActivityFrames,
    pushLocal: local.pushLocal,
    listFileCandidates: files.listFileCandidates,
    listFiles: files.listFiles,
    doctorInfo: reports.doctorInfo,
    exportSession: reports.exportSession,
    newSession: () => sessionSwitch.newSession(),
    // `/agents` from the event-driven roster (the DSH extension serves its own).
    mcpStatus: () => {
      if (binding.session.capabilities.mcp === undefined) return unavailableLines('mcp')
      const fence = mcpFence()
      return controls.mcpReport(fence.session, fence.current) ?? [t('backend-mcp-loading')]
    },
    listSubagents: () => Promise.resolve(binding.session.capabilities.subagents === undefined ? unavailableLines('agents') : activity.listLines()),
    resolveWorkspace: workspaces.resolveWorkspace,
    switchWorkspace: workspaces.switchWorkspace,
    ...sessionActions.delegates,
  })
  let listedFrom: ChannelActionDelegates['listSessions'] | undefined
  let listedCwd: string | undefined
  const installActions = (replace: boolean): void => {
    const listSessions = extension.delegates?.listSessions ?? sessionActions.delegates.listSessions!
    installChannelActions(actionReadiness, {
      unavailable,
      unavailableLines,
      capability: createCapabilityDelegates({
        owner,
        session: () => binding.session,
        state: () => state,
        notify,
        unavailable,
        unavailableLines,
        guarded,
      }),
      core: coreDelegates(),
      extension: {
        ...extension.delegates,
        listSessions: (onEnriched, onPartial) => {
          listedFrom = listSessions
          listedCwd = state.cwd
          return listSessions(onEnriched, onPartial)
        },
      },
    }, replace)
  }
  /** The first adoption can install DSH listing actions or change cwd. */
  const scheduleSessionPreload = (): void => {
    if (options.sessionCatalog === undefined && extension.delegates?.listSessions === undefined) return
    const preload = setImmediate(() => {
      releasePreload()
      const listSessions = extension.delegates?.listSessions ?? sessionActions.delegates.listSessions!
      if (!owner.current() || (listedFrom === listSessions && listedCwd === state.cwd)) return
      void state.listSessions().catch(error => {
        logForDebugging(`session list preload failed: ${error instanceof Error ? error.message : String(error)}`)
      })
    })
    const releasePreload = owner.own(() => clearImmediate(preload))
  }
  /** Runs `adoptHook` after the core wrote the session's state, before the
   *  bind; a throw fails the adoption transaction. */
  const attachOnAdopt = (candidate: AgentSession): void => {
    const hook = adoptHook
    if (hook === undefined) return
    adoptHook = undefined
    const before = extension
    adoptWindow = true
    try {
      hook.attach(candidate)
    } finally {
      adoptWindow = false
    }
    if (extension === before) return
    installActions(true)
    if (hook.approvalStore !== undefined) state.bindApprovalStore(hook.approvalStore)
    if (hook.questionStore !== undefined) state.bindQuestionStore(hook.questionStore)
    if (extension.start !== before.start) {
      extension.start?.before?.()
      extension.start?.after?.()
    }
  }
  const refreshGitBranch = createGitBranchRefresher(ctx, {
    owner,
    state,
    noteBranch: branch => { extension.noteBranch?.(branch) },
  })

  return {
    state,
    owner,
    binding,
    rowIds,
    host,
    notify,
    unavailable,
    bookkeeping,
    composer,
    input: inputDelivery,
    inputConvergence,
    feed,
    sessionSwitch,
    local,
    files,
    reports,
    resetIdeSelection,
    refreshGitBranch,
    /** Merge an extension's contributions (before `start`, or in the adoption window). */
    extend(next: ChannelExtension): void {
      if (started && !adoptWindow) throw new Error('dsh-tui: Channel extensions must attach before the channel starts')
      extension = {
        ...extension,
        ...next,
        delegates: { ...extension.delegates, ...next.delegates },
      }
    },
    /** Register (before `start`) the adoption-window hook (see `adoptHook`). */
    extendOnAdopt(
      hook: (session: AgentSession) => void,
      prepare?: (session: AgentSession) => Promise<void>,
    ): void {
      if (started) throw new Error('dsh-tui: Channel adoption extensions must register before the channel starts')
      if (adoptHook !== undefined) throw new Error('dsh-tui: Channel adoption extension already registered')
      adoptHook = { attach: hook }
      owner.own(() => { adoptHook = undefined })
      adoptPrepareHook = prepare
    },
    /** Install the actions, start the runtime, bind the session. */
    start(): ChannelState {
      if (started) throw new Error('dsh-tui: Channel already started')
      started = true
      installActions(false)
      // Everything below can synchronously invoke external callbacks. It runs
      // only after the owner is registered and the complete delegate surface
      // is installed; the outer construction transaction rolls every step back.
      extension.start?.before?.()
      startHostSubscriptions(host, owner, state, ctx)
      extension.start?.after?.()
      // The startup session's history, read ahead of construction, paints
      // before any live event (an extension owning the facts replays its own).
      feed.bind(extension.bind?.ownsSessionFacts === true ? undefined : options.initialHistory)
      scheduleSessionPreload()
      // The host owns the Channel lifetime. Rebinding handles the common case;
      // this effect closes the final timer and releases the DecisionEvents
      // dispatch-topology marker when the host unloads the Channel.
      ctx.effect?.(() => () => {
        // The context owns the complete Channel lifetime. Keep emitter and
        // IDE-link teardown in the same finally funnel.
        state.releaseContributions()
      }, 'dsh-tui channel lifecycle')
      // Deferred startup runs `refreshGitBranch()` right after adoption; probing
      // the placeholder session before the real host shell mounts only wastes I/O.
      if (options.startup === undefined) refreshGitBranch()
      if (extension.bind?.ownsSessionFacts !== true) state.emit()
      if (options.startup !== undefined) adoptStartup(options.startup)
      else void ideChannel.start(process.env, ideLockDir(), state.cwd).catch(() => {})
      return state
    },
  }
}
