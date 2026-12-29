/**
 * The DSH extensions of the channel core: everything only a DSH session can
 * serve, attached when the bound session carries `native.dsh`. The
 * specialists live in their own modules; this file only wires them up.
 *
 * - transcript: the synchronous seed replay of the DSH log (subagent catalog
 *   included), `/trace`, "load earlier" restored from the log, the DeepSeek
 *   rate window for usage pricing, the job registry feed;
 * - subagents and background jobs: projections, child listeners, controls;
 * - sessions: `/resume`, `/home` and the agent view (MRU, background
 *   sessions, `/bg`), rewind, the session tree, fork, the DSH `/new` create
 *   path (preset, route, mount reservation, workspace ownership);
 * - session metadata: recap and auto-recap on open, `/btw`, `/rename`,
 *   `/color`, loaded context, skills, plugin (registry) commands;
 * - controls: permission modes and presets, model / preset / effort, manual
 *   compaction, the model-selection waterfalls and the child-route fill;
 * - reports: `/doctor`, `/export` (from the log), `/mcp`, `/init`, `/balance`,
 *   `/plugin`, `/login` credential descriptions.
 *
 * Construction order matters where it is observable: the job feed and
 * pricing are installed before the seed replay, the replay runs before the
 * model / mode actions read the replayed state, the child-route
 * `agent/request` listener registers before the first bind's own, and the
 * runtime starts keep their order around the core's host subscriptions.
 */
import type { Context } from '@deepseek-ai/cordis'
import { getLang, t } from '../../i18n.js'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import type { CommandRuntime } from '@deepseek-ai/dsh-commands'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { DshNative } from '../../agent/capabilities.js'
import type { AgentSession } from '../../agent/session.js'
import { channelCapabilities } from '../../channel/capabilities.js'
import { isCommandCompletionToken, LOCAL_COMMANDS, type LocalCommand } from '../../commands.js'
import { touchSession } from '../../sessionHistory.js'
import { snapshotLiveSessionEvents } from '../compat/liveSession.js'
import { DEFAULT_SESSION_MODES, resolveSessionModes } from '../../sessionModes.js'
import { installedMeetsVersion } from '../contract.js'
import { createDshSession } from '../backend/session.js'
import { createDshTranslator, dshPricingWindow } from '../backend/translate.js'
import { concreteService } from '../host-access.js'
import { teamServiceActive, withTeamCommandVisibility } from '../team-mode.js'
import { getHostMessageObserver, type TuiMessageObserverRuntime } from '../message-observer.js'
import { createPluginCompletionCatalog } from '../plugin-completions.js'
import type { JobsRuntime } from '../jobs.js'
import { awaitBundledPresetsReady } from '../bundled-presets.js'
import { noteBranch } from '../sessions/index.js'
import type { ChannelActionDelegates } from './action-readiness.js'
import { createAgentViewProjection } from './agent-view-projection.js'
import { createAuxiliaryModels, mergeSettingsSections } from './auxiliary-models.js'
import { createBackgroundCurrentAction } from './background-action.js'
import { dshChannelBinding } from './binding.js'
import { createBindingEvents } from './binding-events.js'
import { agentCapabilityEvidence, annotateCommandCapabilities, resolveAgentCapabilities } from './capabilities.js'
import { channelCommands } from './commands.js'
import { createManualCompaction } from './compaction.js'
import type { CoreChannel } from './core/compose.js'
import { createExternalCommandInvoker } from './external-commands.js'
import { createJobProjection } from './job-projection.js'
import { createDetachedHandleFactory } from './lifetime-resources.js'
import { createLocalActions } from './local-actions.js'
import { mentionAttachments } from './mentions.js'
import { createModelSelection } from './model-selection.js'
import { createToolScope } from '../tool-scope.js'
import { createModelActions } from './model-actions.js'
import { createModelSwitchAction } from './model-switch.js'
import { autoPresetConfirmed, createPermissionModeActions } from './mode-permission-actions.js'
import { createPermissionModeRoster } from './mode-roster.js'
import { legacyPermissionPresetSnapshot, permissionPresetSnapshotFromService, unavailablePermissionPresetSnapshot } from './permissions.js'
import type { PermissionPresetSnapshot } from './types.js'
import { createReportActions } from './reports.js'
import { pluginManagerOf } from '../plugin-manager.js'
import { createRewindPromptAction } from './session-actions.js'
import { createSessionAdoption } from './session-adoption.js'
import { createForkSessionAction } from './session-fork.js'
import { createLiveAgentAdoption } from './session-live-adoption.js'
import { createSessionMetadataActions } from './session-metadata.js'
import { createSessionResumeActions } from './session-resume.js'
import { createRewindToAction } from './session-rewind.js'
import { createSessionContentSearch } from './session-search.js'
import { registerWorkspaceSessionStop } from './session-stop.js'
import { createSessionTreeReader } from './session-tree.js'
import { webSettingsSections } from './settings-host.js'
import { createTreeRewindAction } from './session-tree-actions.js'
import { createSkillCatalog } from './skill-catalog.js'
import { readProjections, type ProjectionRegistryLike } from '../activity-store.js'
import type { SubagentTokenTotals } from '../../adapter/ports/channel-view.js'
import { createSubagentProjection, subagentTokenTotalsOf, TOKEN_USAGE_PROJECTION_KEY, type SubagentsServiceView } from './subagent-projection.js'
import { readChildLastUsage, readChildTokenTotals, readChildTranscriptPage, type ChildPersistenceSource, type ChildProjectionCacheSource, type ChildProjectionRegistrySource, type ChildTranscriptCapture } from './subagent-transcript.js'
import { DSH_BACKEND_LABEL, type ChannelLaunchOptions } from './state.js'
import { sessionWorkingDirectory } from '../../channel/working-directory.js'
import { ensureUpstreamRetry } from './upstream-retry.js'
import { foldBack } from './transcript.js'
import type { BackgroundResult, ResumeResult } from './types.js'
import { createWorkspaceActions } from './workspace-actions.js'

/** Actions the core serves for a DSH session too (with the hooks below). */
type CoreServedAction =
  | 'commandCompletions' | 'runLocalCommand' | 'loadOlder' | 'newSession' | 'clear'
  | 'setActivityFrames' | 'pushLocal' | 'listFileCandidates' | 'listFiles'

/**
 * Attach the DSH specialists to a core whose bound session is a DSH session.
 * Called inside `createChannel`'s construction transaction, or inside the
 * adoption that binds a placeholder's DSH session (`core.extendOnAdopt`); a
 * throw fails either. The binding already holds the DSH session.
 */
export function attachDshExtensions(
  core: CoreChannel,
  ctx: Context,
  initialNative: DshNative,
  options: ChannelLaunchOptions,
): void {
  const { state, owner, rowIds, host, notify } = core
  const { workspaceService, commandTrees } = host
  const adapterRuntime = host.adapterRuntime
  const registeredSettingsSections = state.settingsSections
  const auxiliaryModels = createAuxiliaryModels({
    ctx,
    settingsNamespace: state.settingsNamespace,
    namespaces: () => state.settingsHost()?.listNamespaces() ?? [],
    primaryRoute: () => ({ provider: state.provider, model: state.model }),
    onChange: () => { if (owner.current()) state.emit() },
  })
  owner.own(() => auxiliaryModels.dispose())
  state.settingsSections = () => {
    const registered = registeredSettingsSections()
    const namespaces = state.settingsHost()?.listNamespaces() ?? []
    return mergeSettingsSections(registered, webSettingsSections(ctx, namespaces), auxiliaryModels.sections())
  }
  const pluginBundleListeners = new Set<() => void>()
  owner.own(() => { pluginBundleListeners.clear() })
  // The DSH specialists read the binding through its DSH view (the bound
  // session is a DSH session for this whole composition).
  const binding = dshChannelBinding(core.binding)
  // Set once the lazy loaded-context module is ready; `reset` invalidates any
  // in-flight snapshot on `/clear` / conversation reset.
  let resetLoadedContext: (() => void) | undefined
  let loadedContextResetPending = false
  let loadedContextPromise: Promise<{ refresh(): Promise<void>; reset(): void }> | undefined
  // Assigned once `refreshLoadedContext` is built below; reset hooks can run
  // earlier during construction, where there is no refresher to schedule yet.
  let refreshLoadedContextReady: (() => Promise<void>) | undefined
  const invalidateLoadedContext = (): void => {
    if (resetLoadedContext === undefined) {
      loadedContextResetPending = true
      // The lazy load in flight consumes the pending reset and runs its own
      // refresh after module creation; scheduling another would duplicate it.
      if (loadedContextPromise !== undefined) return
    } else {
      resetLoadedContext()
    }
    if (!owner.current()) return
    void refreshLoadedContextReady?.()
  }
  /** The bound session's DSH escape hatch. */
  const dshNative = (): DshNative => {
    const native = binding.session.capabilities.native.dsh
    if (native === undefined) throw new Error('dsh-tui: the bound session is not a DSH session')
    return native
  }
  // Upstream auto-retry seeding (upstream-retry.ts), scoped to the route
  // the bound session actually uses: the binding feed calls this on every
  // bind (boot, resume) and /model calls it for the route it selects. The config gate defaults on,
  // observational (shadow) compositions never write settings, and the
  // fire-and-forget promise never blocks a bind.
  const upstreamRetryAttempted = new Set<string>()
  const seedUpstreamRetry = (provider: string | undefined): void => {
    if (options.upstreamRetry === false) return
    if (adapterRuntime.mode === 'passive-shadow' || adapterRuntime.mode === 'replay-shadow') return
    if (provider === undefined || provider === '' || upstreamRetryAttempted.has(provider)) return
    upstreamRetryAttempted.add(provider)
    void ensureUpstreamRetry(ctx, notify, [provider])
  }

  // Detached work (/fork and agent-view dispatch) is owned until a caller
  // explicitly transfers the temporary handle to its destination ledger.
  const createDetachedHandle = createDetachedHandleFactory(owner)

  // Detached handles are a stable ledger shared with adoption actions. The
  // agent-view factory itself starts only after the full state surface exists.
  const backgroundHandles = new Map<string, AgentHandle>()
  // Host workspace lifecycle stops (archive with stopActivity / permanent
  // deletion) wait for held live Sessions to release their write handles;
  // cancel and close only this process's exact targets, within the registry's
  // release timeout. Both `{ sessionIds }` (0.4.0+) and `{ sessionId }` work.
  owner.own(registerWorkspaceSessionStop(ctx, {
    foreground: () => ({
      sessionId: String(binding.agent.session.id),
      agentId: String(binding.agent.id),
      agent: binding.agent,
      handle: binding.handle,
    }),
    backgroundHandles,
    agentOf: sessionId => {
      const roster = ctx.get('agents') as { get?(id: string): Agent | undefined } | undefined
      return roster?.get?.(sessionId)
    },
    warn: message => (ctx as { logger?: { warn?: (message: string) => void } }).logger?.warn?.(message),
  }))
  let backgroundCurrentAction!: () => Promise<BackgroundResult>
  let agentView!: ReturnType<typeof createAgentViewProjection>

  // The DSH child transcript source (docs/dsh-child-transcript.md). Built
  // only when the host composition serves session persistence at attach;
  // without it there is no history method, so the shared transcript tab
  // never renders for this session. Every dependency is re-resolved per
  // call; the reader fences on the binding capture and closes its handle.
  const lookupChild = (id: string): { status?: string; session?: unknown; options?: { provider?: string; model?: string } } | undefined => {
    const agents = ctx.get('agents') as { get(id: string): { status?: string; session?: unknown; options?: { provider?: string; model?: string } } | undefined } | undefined
    return agents?.get(id)
  }
  /** The binding capture/fence shared by every child read (transcript and
   *  token history), so a swapped binding invalidates all of them alike. */
  const captureChildBinding = (): ChildTranscriptCapture | undefined => {
    const captured = binding.capture()
    return { sessionId: String(captured.agent.session.id), generation: captured.generation, session: captured.session }
  }
  const childBindingCurrent = (capture: ChildTranscriptCapture): boolean =>
    binding.isCurrent({ session: capture.session as never, agent: binding.agent, generation: capture.generation })
  /** Optional host services, re-resolved per call: they mount by other plugins. */
  const serviceOf = (name: string): unknown => (ctx as { get(name: string): unknown }).get(name)
  const childTranscript = ctx.get('sessionPersistence') === undefined ? undefined : readChildTranscriptPage.bind(null, {
    capture: captureChildBinding,
    isCurrent: childBindingCurrent,
    subagents: () => serviceOf('subagents') as SubagentsServiceView | undefined,
    persistence: () => serviceOf('sessionPersistence') as ChildPersistenceSource | undefined,
    sessionsStore: () => serviceOf('sessions') as import('./subagent-transcript.js').ChildSessionsStore | undefined,
    lookupChild,
    // A fresh translator per call, like backend/session.ts's `history()`,
    // so the live translator's frame fence and open-call ledger stay
    // untouched. The presenter scope is the parent agent: the child's own
    // Agent cannot be loaded without resuming it, and a wrong-scope
    // presenter only degrades a card to plain text.
    createTranslator: () => createDshTranslator({
      tools: () => ctx.get('tools') as import('./types.js').ToolsRegistryLike | undefined,
      scope: () => binding.agent,
      attachments: () => ctx.get('attachments'),
    }),
    ownerSignal: owner.signal,
  })
  // Token readings come from the host meter's `tokenUsage` projection: the
  // live value from its change feed (plus a bind/start snapshot), history from
  // the persisted projection cache and the child log's bounded tail. All four
  // paths are optional services: without them the surfaces show `—`.
  /** The host `tokenUsage` whole value for one live child Session: the
   *  bind/start baseline the change feed cannot replay. */
  const tokenTotalsOf = (session: unknown): SubagentTokenTotals | undefined => {
    const registry = serviceOf('sessionProjections') as ProjectionRegistryLike | undefined
    if (registry === undefined) return undefined
    try {
      return subagentTokenTotalsOf(readProjections(registry, session, [TOKEN_USAGE_PROJECTION_KEY])[TOKEN_USAGE_PROJECTION_KEY])
    } catch { return undefined }
  }
  /** The after-drive change feed for the same unit, mapped to display totals.
   *  The registry is host-wide; the projection routes each delivery to the
   *  reducer that owns the named child session, so nothing leaks across. */
  const watchTokenUsage = (listener: (session: unknown, totals: SubagentTokenTotals) => void): (() => void) => {
    const offs = new Set<() => void>()
    const onChange = (session: { readonly id: unknown }, key: string, value: unknown): void => {
      if (key !== TOKEN_USAGE_PROJECTION_KEY) return
      const totals = subagentTokenTotalsOf(value)
      if (totals !== undefined) listener(session, totals)
    }
    const attach = (registry: ProjectionRegistryLike | undefined): void => {
      if (registry === undefined) return
      try { offs.add(registry.onChanged(onChange)) } catch { /* optional service */ }
    }
    attach(serviceOf('sessionProjections') as ProjectionRegistryLike | undefined)
    // A stand-in context with no injection seam keeps the feed absent
    // instead of failing the whole assembly.
    if (offs.size === 0 && typeof (ctx as { inject?: unknown }).inject === 'function') {
      // The meter unit mounts by another plugin: subscribe through the
      // injected fiber so a late registry is picked up and a re-provide
      // cannot stack listeners.
      ctx.inject(['sessionProjections'] as never, ((projectionCtx: Context) => {
        // A channel swap disposes this owner first; a late injection must not
        // re-attach a feed into the projection that teardown already retired.
        if (!owner.current()) return
        const registry = (projectionCtx as unknown as { sessionProjections?: ProjectionRegistryLike }).sessionProjections
        if (registry === undefined) return
        let off: (() => void) | undefined
        try { off = registry.onChanged(onChange) } catch { return }
        const release = off
        offs.add(release)
        projectionCtx.effect(() => () => { offs.delete(release); release() }, 'dsh-tui subagent token feed')
      }) as never)
    }
    return () => {
      for (const off of [...offs]) off()
      offs.clear()
    }
  }
  const childTokenHistory = {
    capture: captureChildBinding,
    isCurrent: childBindingCurrent,
    subagents: () => serviceOf('subagents') as SubagentsServiceView | undefined,
    persistence: () => serviceOf('sessionPersistence') as ChildPersistenceSource | undefined,
    projectionRegistry: () => serviceOf('sessionProjections') as ChildProjectionRegistrySource | undefined,
    projectionCache: () => serviceOf('sessionProjectionCache') as ChildProjectionCacheSource | undefined,
    sessionsStore: () => serviceOf('sessions') as import('./subagent-transcript.js').ChildSessionsStore | undefined,
    lookupChild,
    ownerSignal: owner.signal,
  }

  // Subagent projection owns the child store, transcript row identity and
  // stream batching. Transport subscriptions below only route scoped events.
  const subagentProjection = createSubagentProjection(() => state, {
    rowIds,
    agent: () => binding.agent,
    // The continuation service is an optional host plugin: the projection's
    // message capability (direct prompt, catalog roster) exists only when the
    // service and its methods do.
    subagents: () => serviceOf('subagents') as SubagentsServiceView | undefined,
    ownerSignal: owner.signal,
    lookupChild,
    ...(childTranscript === undefined ? {} : { readChildTranscript: childTranscript }),
    tokenTotals: tokenTotalsOf,
    watchTokenUsage,
    historicalTotals: agentId => readChildTokenTotals(childTokenHistory, agentId),
    historicalLast: agentId => readChildLastUsage(childTokenHistory, agentId),
  })
  owner.own(() => subagentProjection.dispose())
  // Job projection owns registry callbacks and transcript rows. The optional
  // service attachment has no authority after its injected lifetime ends.
  const jobProjection = createJobProjection(() => state, {
    owner, notify: (...args) => notify(...args), rowIds, agent: () => binding.agent, steer: text => channelCommands(state).steer(text),
    history: () => dshNative().rawHistory(),
  })

  // The DSH slash-command registry (optional service): /plan, /goal and
  // friends register here; the TUI merges their descriptors into the slash
  // menu and dispatches through `execute`.
  const commandService: CommandRuntime | undefined = ctx.get('commands')
  // messages.observe broker (optional service, C-042): absent the plugin-host
  // row, publish is a no-op (soft degradation, #183).
  const messageObserver = getHostMessageObserver(
    ctx.get('tuiMessageObserver') as TuiMessageObserverRuntime | undefined,
  )
  // Shift+Tab session-mode cycle: cordis.yml `modes` wins; absent/empty/
  // atom-less → the built-in default/plan/full cycle (sessionModes.ts).
  // Configured entries may additionally pin a durable `permission` preset
  // identity (permission + plan allowed; permission + sandbox/approval is
  // contradictory and dropped with a warning).
  const { modes: resolvedConfiguredSessionModes, dropped: droppedModeIds } = resolveSessionModes(options.modes)
  const filteredConfiguredSessionModes = resolvedConfiguredSessionModes
    .filter(spec => spec.permission === undefined || isCommandCompletionToken(spec.permission))
  const configuredSessionModes = filteredConfiguredSessionModes.length > 0
    ? filteredConfiguredSessionModes
    : DEFAULT_SESSION_MODES
  if (droppedModeIds.length > 0) {
    ctx.logger.warn(
      `dsh-tui: session modes ${droppedModeIds.map(id => `"${id}"`).join(', ')} declare no plan/sandbox/approval/permission atom; dropped from the Shift+Tab cycle`,
    )
  }
  // Runtime permission roster: third-party presets enter the Shift+Tab cycle
  // after the configured/default modes, rebuilt from the live service snapshot.
  const permissionRoster = createPermissionModeRoster(ctx, {
    configuredModes: configuredSessionModes,
    agent: () => binding.agent,
    warn: message => ctx.logger.warn(message),
  })
  const sessionModes = permissionRoster.modes

  // ── the DSH session's view of the common state ─────────────────────────
  const initialSession: AgentSession = binding.session
  state.agentId = binding.agent.id
  state.sessionId = binding.agent.session.id
  state.mode = sessionModes[0]!
  // A DSH session supports everything the TUI offers.
  state.backendCapabilities = channelCapabilities({
    backendId: initialSession.ref.backendId,
    backendLabel: options.backendLabel ?? DSH_BACKEND_LABEL,
    capabilities: initialSession.capabilities,
    dsh: true,
  })
  // Capability facts for the bound agent (channel/capabilities.ts). Reads are
  // service lookups, so both consumers may call it freely: the public
  // `capabilities()` accessor and the command-list annotation below.
  const capabilitiesOf = () => resolveAgentCapabilities(agentCapabilityEvidence(ctx, binding.agent))
  // `/team` is gated on its service, not on a backend capability: Help and `/`
  // completion read `commandList`, so this is the one catalog that can hide it
  // while `agentTeams` is absent. Keep the unfiltered list so a later service
  // mount restores the row without waiting for a skill-catalog refresh. On a
  // selection host (0.2.2-rc.2+) `dsh-base` mounts the service unconditionally,
  // so the row is always there — it carries the `/team on|off` switch.
  let commandBase: readonly LocalCommand[] = LOCAL_COMMANDS
  const publishCommandList = (commands: readonly LocalCommand[], emit = true): void => {
    state.commandList = annotateCommandCapabilities(
      withTeamCommandVisibility(commands, teamServiceActive(ctx)),
      capabilitiesOf(),
    )
    if (emit) state.emit()
  }
  // Annotated from the start: Help and `/` completion read `commandList`
  // before the first skill-catalog refresh publishes a new one, and a command
  // whose capability is missing must never look usable in that window.
  publishCommandList(LOCAL_COMMANDS, false)
  // The team service appears and disappears with its bundle on a bundle host
  // (HMR, a CLI or Web write); a selection host mounts it with `dsh-base` for
  // the whole process. Follow the same `internal/service` signal the team
  // store reads, so the command catalog and the Help/`/` popup follow it.
  owner.own(ctx.on('internal/service' as never, ((name: unknown) => {
    if (name === 'agentTeams') publishCommandList(commandBase)
  }) as never))
  Object.defineProperty(state, 'autoRecapOnOpen', {
    configurable: true,
    enumerable: true,
    get(): boolean {
      const settings = (options.settingsService ?? ctx.get('settings')) as
        | { describe(options?: { redactSecrets?: boolean }): readonly { ns: string; value: unknown }[] }
        | undefined
      if (settings === undefined) return false
      const ns = settings.describe({ redactSecrets: true }).find(entry => entry.ns === state.settingsNamespace)
      return (ns?.value as Record<string, unknown> | undefined)?.recapOnOpen !== false
    },
  })
  state.subagentControl = subagentProjection.control
  state.jobControl = jobProjection.control
  /**
   * The `tui/rewind-prompt` decision event (pi's `session_before_fork`):
   * fired when the rewind picker confirms a message, before any fork work.
   * The first answering plugin may cancel the rewind or offer extra modes
   * rendered in the confirm pane.
   */
  state.promptRewind = createRewindPromptAction(ctx, {
    agent: () => binding.agent,
    state: () => state,
    withDecisionPending: core.input.withDecisionPending,
    notify,
  })
  state.buildSessionTree = createSessionTreeReader(ctx, binding, () => state.cwd, (...args) => notify(...args), owner)
  // Workspace-scoped session content search is a 0.4.0+ optional host service:
  // mount the capability only when `ctx.get('sessionSearch')` reports an
  // enabled provider; legacy hosts and non-DSH backends keep it undefined and
  // the session manager stays on its local metadata filter.
  const sessionContentSearch = createSessionContentSearch(ctx, owner)
  if (sessionContentSearch.available) {
    state.sessionContentSearchAvailable = true
    state.searchSessions = (query, onBatch, signal) => sessionContentSearch.search(query, onBatch, signal)
  }
  // The runtime snapshot is re-read on every Chat render while /permission is
  // open, so it is memoized: the registry roster moves only with a catalog or
  // command change (revision below), the current identity only with the log
  // (the event snapshot and its length — a log without per-append snapshots
  // hands back one mutable array), the localized names with the UI
  // language, and either swap of service or session.
  let permissionCatalogRevision = 0
  let permissionSnapshotCache: {
    service: unknown
    events: readonly SessionEvent[]
    eventCount: number
    revision: number
    lang: string
    snapshot: PermissionPresetSnapshot
  } | undefined
  state.permissionPresets = () => {
    let service: unknown
    try {
      service = ctx.get('permissionPresets')
    } catch {
      return unavailablePermissionPresetSnapshot()
    }
    if (service === undefined) return legacyPermissionPresetSnapshot(state.mode.sandbox)
    // `ctx.get` hands out a fresh traceable proxy on every call; comparing it
    // directly would make this cache miss forever. The concrete service
    // instance behind the proxy is stable across reads and changes only when
    // the host re-provides the service.
    const serviceKey = service !== null && (typeof service === 'object' || typeof service === 'function')
      ? concreteService(service as object)
      : service
    const session = binding.agent.session
    const events = snapshotLiveSessionEvents(session)
    const lang = getLang()
    const cached = permissionSnapshotCache
    if (
      cached?.service === serviceKey && cached.events === events && cached.eventCount === events.length
      && cached.revision === permissionCatalogRevision && cached.lang === lang
    ) {
      return cached.snapshot
    }
    const read = permissionPresetSnapshotFromService(service, session)
    const snapshot = read.availability === 'runtime' && autoPresetConfirmed(events)
      ? Object.freeze({ ...read, autoConfirmed: true })
      : read
    permissionSnapshotCache = { service: serviceKey, events, eventCount: events.length, revision: permissionCatalogRevision, lang, snapshot }
    return snapshot
  }
  // Immutable per-append snapshot (dsh-session caches the frozen array);
  // reads follow session swaps (/resume /rewind /new) automatically.
  state.traceEvents = () => dshNative().rawHistory()
  // Trajectory availability for DSH: the raw log is always mounted, so the
  // report is 'empty' until the session logs its first event and
  // 'supported' after. Read per call over the same cached snapshot, so it
  // follows session swaps and appends with no extra bookkeeping.
  state.trajectorySource = () => (dshNative().rawHistory().length === 0 ? 'empty' : 'supported')
  // The source label names what feeds the trajectory: the raw DSH session
  // log, not the AgentEvent fold the core would otherwise mount.
  state.trajectoryBackendLabel = () => t('trajectory-backend-dsh')

  // The DSH log restores folded rows; the projector prices by the DeepSeek
  // rate window and feeds the job registry. Installed before the seed replay.
  const dshLocal = createLocalActions({
    ctx,
    owner,
    binding,
    state,
    // Fold restore re-derives views with the bound session's presenters.
    presenters: {
      call: (name, rawArgs) => dshNative().presentCallView(name, rawArgs),
      result: (name, rawArgs, data) => dshNative().presentResultView(name, rawArgs, data),
    },
    foldBack,
  })
  core.extend({
    // Stale detection follows the agent: session wrappers are recreated per
    // adoption, and switching A to B and back to A is the same conversation.
    conversationKey: session => session.capabilities.native.dsh?.agent ?? session,
    flushDeferred: () => subagentProjection.flush(),
    loadOlder: dshLocal.loadOlder,
    // Subagents and jobs come from the DSH host services (projections above).
    ownsActivity: true,
    // The DSH raw history is the trajectory source (state.traceEvents /
    // trajectorySource are replaced above); the core's AgentEvent fold
    // would only duplicate it.
    ownsTrajectory: true,
    // The DSH workspace may be remote: no local-disk stand-in for `fs`.
    localFs: false,
    dropRows: () => {
      subagentProjection.dropRows()
      jobProjection.dropRows()
      invalidateLoadedContext()
    },
    touchSession: sessionId => { touchSession(sessionId) },
    // A session log records no branch; note it so the browser can show it.
    noteBranch: branch => { noteBranch(binding.agent.session.id, branch) },
    // `ChannelUi.capabilities()`: the agent's composition facts.
    agentCapabilities: capabilitiesOf,
  })
  core.feed.configureProjection({ jobs: jobProjection.store, pricingWindow: dshPricingWindow })
  const resetProjection = core.feed.resetProjection
  const projector = core.feed.projector

  const modelSelection = createModelSelection(ctx, { owner, agent: () => binding.agent })
  const { selection } = modelSelection
  // Registry command policy and rc.8 image encoding are an owner-scoped module.
  const externalCommands = createExternalCommandInvoker(ctx, {
    commandService,
    runtime: adapterRuntime,
    agent: () => binding.agent,
    capture: () => binding.capture(),
    bindingCurrent: capture => binding.isCurrent(capture as ReturnType<typeof binding.capture>),
    allows: (subject, permission, scope) => host.currentGrantStore().allows(subject, permission, scope),
    composer: core.composer,
    attachments: () => mentionAttachments(ctx),
    notify: (...args) => notify(...args),
  })
  const executeRegistryCommand = externalCommands.invokeText

  // Session actions close over these inert placeholders; they are installed
  // below, before the channel starts.
  let settleManualCompaction!: () => Promise<void>
  let resumeInto!: (sessionId: string, kind: 'resume' | 'agent-view', keepCurrent: boolean) => Promise<ResumeResult>
  let adoptLiveAgent!: (target: Agent) => Promise<ResumeResult>
  let rewindToNodeAction!: (sessionId: string, seq: number, mode?: 'rewind' | 'fork') => Promise<string | null>

  // Agent-view is activated after the complete state/action surface exists:
  // no roster callback or persistence continuation can observe an unbound UI.
  // Share `state.listSessions` (single-flight `createSessionListing`) so startup
  // does not run a second full `listSummaries()` scan beside session preload.
  agentView = createAgentViewProjection(ctx, {
    owner, binding, cwd: () => state.cwd,
    configuredPreset: options.configuredPreset,
    configuredProvider: options.configuredProvider,
    configuredModel: options.configuredModel,
    provider: options.provider, model: options.model,
    notify,
    listPersisted: () => state.listSessions(),
    deferInitialPersisted: true,
    createDetached: createDetachedHandle,
    sessionSwitchVetoed: (kind, sessionId) => core.sessionSwitch.sessionSwitchVetoed(kind, sessionId),
    adoptLive: target => adoptLiveAgent(target),
    resumeInto: (sessionId, kind, keepCurrent) => resumeInto(sessionId, kind, keepCurrent),
    backgroundCurrent: () => backgroundCurrentAction(),
    backgroundHandles,
  })

  // The injection callback may synchronously publish its initial list, so it
  // is installed only after the full action surface is ready (start).
  const startJobs = (): void => {
    if (typeof (ctx as { inject?: unknown }).inject === 'function') {
      ctx.inject(['jobs'], jobsCtx => {
        jobProjection.attach((jobsCtx as { jobs?: JobsRuntime }).jobs, dispose => jobsCtx.effect(() => dispose))
      })
    } else {
      jobProjection.attach((ctx as { get?: (name: string) => unknown }).get?.('jobs') as JobsRuntime | undefined)
    }
  }

  // Catalog/context services own their caches, registrations and async origin fences.
  const skillCatalog = createSkillCatalog(ctx, {
    owner,
    commandService,
    agent: () => binding.agent,
    cwd: () => sessionWorkingDirectory(state),
    setCommands(commands) {
      // Annotate before publishing: Help and `/` completion both read
      // `commandList`, so a command whose capability is missing says so
      // instead of looking usable and failing on use.
      commandBase = commands
      publishCommandList(commands)
    },
    commandDescriptions: name => commandTrees?.descriptions(name),
    // A skill gesture typed mid-turn stays immediate (steer at the next step
    // boundary) instead of degrading into a turn-end followup (issue #1072).
    working: () => state.working,
    // Attached-context pass-through: the skill catalog never loses the
    // FIFO/decision fence. The handler binds admitted blocks to the tokens
    // this invocation submitted; the channel just carries those capabilities.
    deliverUserText: (text, placement, attach, images) => {
      core.input.deliverUserText(text, placement, images ?? [], attach)
    },
    bindAdmittedImages: (text, attachments) => core.composer.bindAdmittedImages(text, attachments),
  })
  const { viewOptions: skillViewOptions, registryFor: skillRegistryFor, sharedRegistryFor: sharedSkillRegistryFor, refreshCommands: refreshCommandList, refreshSkillCommands } = skillCatalog
  // Each helper captures binding/cwd at invocation, rather than receiving a
  // root-state bag. Its late completions are rejected by owner + binding.
  const reportActions = createReportActions(ctx, {
    owner,
    capture: () => binding.capture(),
    current: capture => binding.isCurrent(capture as ReturnType<typeof binding.capture>),
    cwd: () => state.cwd,
    model: () => state.model,
    provider: () => options.provider,
    contextWindow: () => state.contextWindow,
    sessionTitle: () => state.sessionTitle,
    runtime: adapterRuntime,
    grantStore: host.currentGrantStore,
  })
  // Lazy-load the 23 migration modules only when the user actually browses
  // foreign agent sessions (`/resume` tabs / `/migrate`).
  let foreignBrowserPromise: Promise<ReturnType<typeof import('../migrate/browse.js').createForeignBrowser>> | undefined
  const loadForeignBrowser = () => (foreignBrowserPromise ??= import('../migrate/browse.js')
    .then(({ createForeignBrowser }) => createForeignBrowser(() => ctx.get('sessionPersistence'), owner.signal))
    .catch(error => {
      foreignBrowserPromise = undefined
      throw error
    }))
  const foreignBrowser = {
    listSources: () => loadForeignBrowser().then(browser => browser.listSources()),
    listSessions: (agentId: string) => loadForeignBrowser().then(browser => browser.listSessions(agentId)),
    importSession: (agentId: string, key: string) => loadForeignBrowser().then(browser => browser.importSession(agentId, key)),
  }
  // `/plugin info <name>` reads the same host service the report does (an
  // absent service answers an empty popup, never a throw).
  const pluginCompletions = createPluginCompletionCatalog(ctx, { owner, emit: () => state.emit() })
  const sessionMetadataActions = createSessionMetadataActions(ctx, {
    owner,
    binding,
    cwd: () => state.cwd,
    provider: () => state.provider,
    model: () => state.model,
    settingsNamespace: state.settingsNamespace,
    settingsService: options.settingsService ?? ctx.get('settings'),
    notify,
    emit: () => state.emit(),
    sessionTitle: () => state.sessionTitle,
    setSessionTitle: title => { state.sessionTitle = title },
    setSessionColor: color => { state.sessionColor = color },
    forgetAgentView: sessionId => agentView.forget(sessionId),
    setPersistedSessions: rows => agentView.setPersisted(rows),
    skillRegistryFor,
    skillViewOptions,
  })
  // Lazy-load `loaded-context.ts` (pulls dsh-agent-instructions & dsh-system-prompt)
  // and reuse skillCatalog's shared snapshot so startup never runs a 3rd scan.
  const refreshLoadedContext = (): Promise<void> => {
    if (!owner.current()) return Promise.resolve()
    return (loadedContextPromise ??= import('./loaded-context.js')
      .then(({ createLoadedContextRefresher }) => createLoadedContextRefresher(ctx, {
        owner,
        agent: () => binding.agent,
        bindingGeneration: () => binding.generation,
        cwd: () => sessionWorkingDirectory(state),
        skillRegistryFor: sharedSkillRegistryFor,
        skillViewOptions,
        publish(context) { state.loadedContext = context; state.emit() },
      }))
      .then(refresher => {
        resetLoadedContext = refresher.reset
        if (loadedContextResetPending) {
          loadedContextResetPending = false
          refresher.reset()
        }
        return refresher
      })
      .catch(error => {
        loadedContextPromise = undefined
        resetLoadedContext = undefined
        loadedContextResetPending = false
        throw error
      }))
      .then(refresher => refresher.refresh())
  }
  refreshLoadedContextReady = refreshLoadedContext
  // The session-environment plugin registers a session's other folders during
  // the first pre-step of a turn; refresh the /context snapshot after that
  // transform so `session-environment:other-directories` appears once the
  // host has applied it (the step's own assembly was resolved before it).
  owner.own(ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (payload.step === 1 && payload.agent === binding.agent && owner.current()) void refreshLoadedContext()
    return decision
  }))

  // Replay the durable transcript first, then follow live events. The same
  // seed re-populates the subagent dashboard's durable discovery facts
  // (`subagent/catalog`, workflow member edges) so a resumed session keeps
  // its dispatched-children history (issue #966). The seed is translated
  // synchronously by the bound session (adoption tails replay inside a
  // synchronous binding transaction, which the async `history()` cannot
  // serve); callers have already bound the session the seed belongs to.
  const replaySessionSeed = (events: readonly SessionEvent[]): void => {
    projector.apply(dshNative().translateReplay(events), { replay: true })
    subagentProjection.bootstrapFromLog(events)
  }
  const initialHistory = initialNative.rawHistory()
  replaySessionSeed(initialHistory)
  projector.settleStreaming()
  state.status = binding.agent.status
  // A returning profile row may borrow a live agent mid-turn. Keep the
  // replayed turn boundary while its driver is running.
  if (state.status !== 'running') state.working = false
  else if (state.working) {
    const start = initialHistory.findLast(event => event.type === 'turn/start')
    if (start !== undefined) state.turnStart = start.time
  }
  state.cancelPending = false
  state.emit()

  // Track all existing and newly published agent scopes, not only the screen's
  // binding: background dispatch and subagents may run without being attached.
  // Older hosts retain the final-assembly filters in the plugin instead.
  // Created after the agent view so construction rollback still owns its listeners.
  const toolScope = createToolScope(ctx, dispose => owner.own(dispose), () => binding.agent)

  const modelActions = createModelActions(ctx, state, {
    owner,
    binding,
    selection,
    initialEffort: options.effort,
    agent: () => binding.agent,
    notify,
    checkContextWarning: core.bookkeeping.checkContextWarning,
    onPresetChanged: agent => toolScope.apply(agent),
  })

  // The first bind (start) and every adoption tail bind through the core
  // feed, which runs the DSH binding-events hooks below.
  const bindAgent = (): void => { core.feed.bind() }
  const clearStagedImages = core.input.clearStagedImages

  const switchModelAction = createModelSwitchAction(ctx, state, {
    owner,
    binding,
    selection,
    supportsRouteSwitch: installedMeetsVersion('@deepseek-ai/dsh-agent', '0.1.2-alpha.3'),
    applyPreferredEffort: () => modelActions.applyPreferredEffort(),
    dropModelCompletion: () => modelActions.dropModelNodeCache(),
    seedUpstreamRetry,
    notify,
  })

  const workspaceActions = createWorkspaceActions(state, {
    owner,
    service: workspaceService,
    // The guarded workspace handoff: the core's `/new` over this session's
    // DSH create path, with the target cwd.
    newSession: target => core.sessionSwitch.newSession(target),
    refreshGitBranch: () => core.refreshGitBranch(),
    notify,
  })
  // Multi-folder workspace controls exist only where the host registry exposes
  // writable 0.4.0+ environments; legacy hosts and non-DSH backends never
  // install the optional ChannelUi method.
  if (typeof workspaceService.setWorkspaceDirectories === 'function') {
    state.setWorkspaceDirectories = workspaceActions.setWorkspaceDirectories
  }

  // This is the one necessary cyclic seam: mode actions need the completed
  // state, while the state exposes their command surface. It is assigned
  // before the channel starts binding/session observation.
  const modeActions = createPermissionModeActions(ctx, state, {
    owner,
    runtime: adapterRuntime,
    binding,
    sessionModes,
    roster: permissionRoster,
    commandService,
    executeRegistryCommand,
    notify,
  })
  // A `/permission` the user ran is a TUI-driven switch: the preference may
  // learn it even when it leaves `auto` (see trackUserPermissionSwitch).
  const trackPermissionCommand = <T>(name: string, rawInput: string, run: () => Promise<T>): Promise<T> =>
    name === 'permission' ? modeActions.trackUserPermissionSwitch(rawInput, run) : run()

  // Event subscription routing is a distinct binding owner. Its hooks run in
  // every core bind: owner-level child listeners once, then the activity seed,
  // activation of that agent's model selection, and foreground raw subscribers.
  const bindingEvents = createBindingEvents(ctx, {
    owner,
    binding,
    state,
    seedActivity: options.seedActivity,
    seedContextOccupancy: options.seedContextOccupancy,
    seedTeam: options.seedTeam,
    seedProjections: session => {
      options.timeline?.seed(session)
      options.executionHost?.seed(session)
    },
    onBind: agent => toolScope.apply(agent),
    inputConvergence: core.inputConvergence,
    modelSelection,
    modelActions,
    modeActions,
    projector,
    subagents: subagentProjection,
    jobs: jobProjection,
    agentView,
    messageObserver,
    seedUpstreamRetry,
    retireAttachment: core.input.retireAttachment,
    onWorkingDirectoryChange: () => {
      // The 1s poll also re-probes the new directory; starting it here drops
      // the stale-branch window on a move.
      core.refreshGitBranch()
      void refreshLoadedContext()
      void refreshSkillCommands()
    },
  })

  const sessionAdoption = createSessionAdoption(state, {
    binding,
    rowIds,
    resetProjector: resetProjection,
    resetSubagents: subagentProjection.reset,
    resetJobs: jobProjection.reset,
    replay: replaySessionSeed,
    settleReplay: projector.settleStreaming,
    bindAgent,
    refreshCommands: refreshCommandList,
    refreshLoadedContext,
    refreshSkillCommands,
    clearStagedImages,
    touchSession,
  })
  const adoptForkedAgent = sessionAdoption.adoptForkedAgent

  adoptLiveAgent = createLiveAgentAdoption(state, {
    binding,
    openSession: (agent, handle) => createDshSession(ctx, { agent, handle }),
    backgroundHandles,
    rowIds,
    resetProjector: resetProjection,
    resetSubagents: subagentProjection.reset,
    restoreSubagents: subagentProjection.restore,
    parkSubagents: subagentProjection.park,
    resetJobs: jobProjection.reset,
    replay: replaySessionSeed,
    settleReplay: projector.settleStreaming,
    describeWorkspace: cwd => workspaceService.describe(cwd),
    refreshGitBranch: () => core.refreshGitBranch(),
    bindAgent,
    refreshCommands: refreshCommandList,
    refreshLoadedContext,
    refreshSkillCommands,
    clearStagedImages,
    resetIdeSelection: core.resetIdeSelection,
    notifySessionSwitched: core.sessionSwitch.notifySessionSwitched,
    notifyAgentView: agentView.notify,
  })

  const resumeActions = createSessionResumeActions(ctx, state, {
    configuredPreset: options.configuredPreset,
    configuredProvider: options.configuredProvider,
    configuredModel: options.configuredModel,
    provider: options.provider,
    model: options.model,
  }, {
    owner,
    binding,
    // `/resume` shares the live-adoption path with the session supervisor, so
    // a target already running in this process is re-attached rather than
    // resumed twice from its log (which would mount one log in two places).
    adoptLive: target => adoptLiveAgent(target),
    parkSubagents: subagentProjection.park,
    backgroundHandles,
    rowIds,
    resetProjector: resetProjection,
    resetSubagents: subagentProjection.reset,
    resetJobs: jobProjection.reset,
    replay: replaySessionSeed,
    settleReplay: projector.settleStreaming,
    describeWorkspace: cwd => workspaceService.describe(cwd),
    refreshGitBranch: () => core.refreshGitBranch(),
    bindAgent,
    refreshCommands: refreshCommandList,
    refreshLoadedContext,
    refreshSkillCommands,
    clearStagedImages,
    resetIdeSelection: core.resetIdeSelection,
    settleCompaction: () => settleManualCompaction(),
    sessionSwitchVetoed: core.sessionSwitch.sessionSwitchVetoed,
    notify,
    notifySessionSwitched: core.sessionSwitch.notifySessionSwitched,
    runtime: adapterRuntime,
  })
  resumeInto = resumeActions.resumeInto

  rewindToNodeAction = createTreeRewindAction(ctx, state, {
    owner,
    binding,
    settleCompaction: () => settleManualCompaction(),
    notify,
    adoptForkedAgent,
    notifySessionSwitched: core.sessionSwitch.notifySessionSwitched,
  })

  const rewindToAction = createRewindToAction(ctx, state, {
    owner,
    binding,
    settleCompaction: () => settleManualCompaction(),
    notify,
    adoptForkedAgent,
    notifySessionSwitched: core.sessionSwitch.notifySessionSwitched,
  })

  const forkSessionAction = createForkSessionAction(ctx, state, {
    owner,
    settleCompaction: () => settleManualCompaction(),
    notify,
    source: () => binding.agent.session,
    createDetachedHandle,
  })

  const manualCompaction = createManualCompaction(ctx, state, {
    owner,
    agent: () => binding.agent,
    withDecisionPending: core.input.withDecisionPending,
    notify,
  })
  settleManualCompaction = manualCompaction.settle
  backgroundCurrentAction = createBackgroundCurrentAction(ctx, state, {
    configuredPreset: options.configuredPreset,
    configuredProvider: options.configuredProvider,
    configuredModel: options.configuredModel,
    provider: options.provider,
    model: options.model,
  }, {
    owner,
    binding,
    backgroundHandles,
    rowIds,
    resetProjector: resetProjection,
    resetSubagents: subagentProjection.reset,
    parkSubagents: subagentProjection.park,
    resetJobs: jobProjection.reset,
    refreshEffortLevels: () => modelActions.refreshEffortLevels(),
    bindAgent,
    refreshCommands: refreshCommandList,
    refreshLoadedContext,
    refreshSkillCommands,
    clearStagedImages,
    notifySessionSwitched: core.sessionSwitch.notifySessionSwitched,
    notify: (...args) => notify(...args),
    notifyAgentView: agentView.notify,
  })

  // Every action a DSH session serves beyond the core's (the type keeps this
  // table complete: a new public action must be placed on one side).
  const delegates = {
    runPermissionPreset: modeActions.runPermissionPreset,
    rewindTo: rewindToAction,
    rewindToNode: rewindToNodeAction,
    forkSession: forkSessionAction,
    resumeTo: resumeActions.resumeTo,
    listWorkspaces: workspaceActions.listWorkspaces,
    listWorkspaceRegistry: workspaceActions.listWorkspaceRegistry,
    removeWorkspace: workspaceActions.removeWorkspace,
    renameWorkspaceAt: workspaceActions.renameWorkspaceAt,
    resolveWorkspace: workspaceActions.resolveWorkspace,
    switchWorkspace: workspaceActions.switchWorkspace,
    renameWorkspace: workspaceActions.renameWorkspace,
    workspaceCommands: workspaceActions.workspaceCommands,
    runWorkspaceCommand: workspaceActions.runWorkspaceCommand,
    switchModel: switchModelAction,
    listEfforts: modelActions.listEfforts,
    setEffort: modelActions.setEffort,
    setDefaultEffort: modelActions.setDefaultEffort,
    cycleMode: modeActions.cycleMode,
    listPresets: async () => {
      await awaitBundledPresetsReady(ctx)
      return await modelActions.listPresets()
    },
    switchPreset: modelActions.switchPreset,
    listModels: modelActions.listModels,
    listProviders: modelActions.listProviders,
    invalidateModelCompletion: modelActions.dropModelNodeCache,
    listSkills: sessionMetadataActions.listSkills,
    describeCredential: sessionMetadataActions.describeCredential,
    balanceInfo: reportActions.balanceInfo,
    sideQuestion: sessionMetadataActions.sideQuestion,
    cachedSessions: sessionMetadataActions.cachedSessions,
    listSessions: sessionMetadataActions.listSessions,
    previewSession: sessionMetadataActions.previewSession,
    listForeignSources: foreignBrowser.listSources,
    listForeignSessions: foreignBrowser.listSessions,
    importForeignSession: foreignBrowser.importSession,
    bindApprovalStore: agentView.bindApprovalStore,
    bindQuestionStore: agentView.bindQuestionStore,
    agentViewRows: agentView.rows,
    subscribeAgentView: agentView.subscribe,
    dispatchBackgroundAgent: agentView.dispatch,
    stopBackgroundAgent: agentView.stop,
    attachToAgent: agentView.attach,
    peekAgentSession: agentView.peek,
    replyToAgent: agentView.reply,
    backgroundCurrent: agentView.backgroundCurrent,
    setResumeTarget: sessionMetadataActions.setResumeTarget,
    renameSession: sessionMetadataActions.renameSession,
    setSessionColor: sessionMetadataActions.setSessionColor,
    recapRecent: sessionMetadataActions.recapRecent,
    deleteSession: sessionMetadataActions.deleteSession,
    renameSessionTo: sessionMetadataActions.renameSessionTo,
    compact: manualCompaction.compact,
    cancelCompact: manualCompaction.cancel,
    runExternalCommand: (name, rawInput, images) => trackPermissionCommand(name, rawInput,
      () => externalCommands.invokeText(name, rawInput, images)),
    runExternalCommandOutcome: (name, rawInput, images) => trackPermissionCommand(name, rawInput,
      () => externalCommands.invoke(name, rawInput, images)),
    mcpStatus: reportActions.mcpStatus,
    exportSession: reportActions.exportSession,
    initWorkspace: reportActions.initWorkspace,
    doctorInfo: reportActions.doctorInfo,
    pluginsInfo: reportActions.pluginsInfo,
    pluginPanelAvailable: () => pluginManagerOf(ctx) !== undefined,
    pluginPanelBundles: reportActions.pluginPanelBundles,
    subscribePluginBundles: (listener) => {
      pluginBundleListeners.add(listener)
      return () => { pluginBundleListeners.delete(listener) }
    },
    listSubagents: dshLocal.listSubagents,
  } satisfies Omit<ChannelActionDelegates, CoreServedAction>

  let initialPersistedStarted = false

  core.extend({
    completions: { workspaceCommands: () => workspaceService.commands(), model: modelActions, plugin: pluginCompletions },
    bind: {
      ...bindingEvents.hooks,
      // Re-anchor the job projection after every bind: its event
      // subscription is deliberately owner-agnostic, so this is what makes
      // the /jobs roster follow a session switch immediately.
      afterBind: () => {
        jobProjection.reanchor()
        manualCompaction.restore()
        // Trigger the single shared persisted-session scan right after the
        // first bind (so `generation` is already settled and `listedFrom` is
        // recorded before `scheduleSessionPreload()` runs, keeping 2 -> 1
        // startup dedup while preserving synchronous initiation during
        // `createChannel()` for callers like `buildSessionTree()`).
        if (!initialPersistedStarted) {
          initialPersistedStarted = true
          agentView.refreshPersisted()
        }
      },
      ownsCompactionProgress: manualCompaction.ownsProgress,
      resetTranslation: () => { binding.session.capabilities.native.dsh?.resetTranslation() },
    },
    newSession: resumeActions.newSessionOpener,
    delegates,
    start: {
      before() {
        agentView.start()
        owner.own(ctx.on('plugin-manager/changed', () => {
          for (const listener of [...pluginBundleListeners]) listener()
        }))
        owner.own(ctx.on('commands/change', () => {
          permissionCatalogRevision++
          if (owner.current()) modeActions.refreshMode()
        }))
        // Payload-free registry invalidation (e.g. the experimental `auto`
        // preset registering or leaving). Not in this package's declared
        // event map, hence the casts. The roster may change membership
        // without moving the mode index, so always re-render.
        owner.own(ctx.on('permission-presets/catalog-changed' as never, (() => {
          permissionCatalogRevision++
          if (!owner.current()) return
          modeActions.refreshMode()
          state.emit()
        }) as never))
      },
      after() {
        startJobs()
        skillCatalog.start()
        // Keep `loaded-context.ts` off the immediate adoption burst on interactive
        // startup while still populating the `/context` + Ctrl+P snapshot quickly.
        if (options.startup !== undefined) {
          const timer = setTimeout(() => {
            if (owner.current()) void refreshLoadedContext()
          }, 350)
          timer.unref?.()
          owner.own(() => clearTimeout(timer))
        } else {
          void refreshLoadedContext()
        }
      },
    },
  })

  // Subagents inherit provider/model from AgentOptions, but resumed TUI
  // agents can legitimately carry their route only in persisted request
  // headers. Their child scopes do not share this channel's per-agent
  // ModelSelectionRef, so fill an otherwise incomplete first request from
  // the active route. Keep complete child-specific routes authoritative.
  // Registered before the first bind's own `agent/request` listener.
  const disposeInheritedChildRoute = ctx.on('agent/request', async (_payload, next) => {
    // This listener intentionally serves child scopes, not the bound agent's
    // selection pipeline. Capture the foreground route before awaiting so an
    // old child waterfall cannot borrow a later binding's model (A→B→A safe).
    const capture = binding.capture()
    const provider = state.provider
    const model = state.model
    const resolved = await next()
    if (!owner.current() || !binding.isCurrent(capture)) return resolved
    if (
      typeof resolved.provider === 'string' && resolved.provider.length > 0 &&
      typeof resolved.model === 'string' && resolved.model.length > 0
    ) {
      return resolved
    }
    return { ...resolved, provider, model }
  })
  owner.own(disposeInheritedChildRoute)
}
