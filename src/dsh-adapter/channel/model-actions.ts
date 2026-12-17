import type { Context } from '@deepseek-ai/cordis'
import { ReasoningEffortId, type LlmModelInfo } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { WORKING_GATE_NOTICES, type CommandCompletionNode } from '../../commands.js'
import type { ModelSelectionRef } from './model-selection.js'
import { nearestLowerEffort, readEffortPref, resolveEffortDefault, writeEffortPref, STANDARD_EFFORT_LADDER } from '../../effortPrefs.js'
import { snapshotLiveSessionEvents } from '../compat/liveSession.js'
import { getLang, t, tOr, type I18nKey, type Lang } from '../../i18n.js'
import { migratePresetPref, writePresetPref } from '../../presetPrefs.js'
import { noticePresetDeprecationNow, presetDeprecation, presetDeprecationMessage } from '../../preset-deprecation.js'
import { presetDisplayId, resolveCompatiblePreset, rosterOf, type AgentPresetInfo } from '../preset-resolution.js'
import type { DshChannelBinding } from './binding.js'
import type { ChannelOwner } from './owner.js'
import type { ChannelState, EffortOption, PresetOption } from './types.js'

type Binding = DshChannelBinding

/**
 * Route metadata, effort preference and preset/model catalog actions.
 * This owns the async catalog caches and their generation fences; callers only
 * compose its surface into ChannelState after the state has been constructed.
 */
export function createModelActions(
  ctx: Context,
  state: Pick<ChannelState, 'provider' | 'model' | 'reasoningEffort' | 'effortLevels' | 'agentPreset' | 'working' | 'contextWindow' | 'emit'>,
  deps: {
    owner: Pick<ChannelOwner, 'current'>
    binding: Pick<Binding, 'capture' | 'isCurrent'>
    selection: ModelSelectionRef
    initialEffort?: string
    agent(): Agent
    notify: ChannelState['notify']
    /** Re-check the context-low warning after a refreshed route metadata
     * answer carries a newer contextWindow than the session started with. */
    checkContextWarning(): void
    /** Re-apply the preset's tool carve-out after an in-place recomposition. */
    onPresetChanged?(agent: Agent): void
  },
) {
  const { owner, selection, notify } = deps
  const llmRuntime = ctx.get('llm') as
    | {
      // `reasoning` on the wire is `true` for rows that declare support
      // without a tier list (pi-ai zai glm-5.3*); the object form may omit
      // `efforts`. See tiersOf for how each shape resolves.
      resolveModelInfo(provider: string, model: string): Promise<{ context?: { contextWindow: number }; reasoning?: boolean | { efforts?: ReadonlyArray<{ id: string; name: string; description?: string }>; defaultEffort?: string } }>
      listProviders(): readonly { id: string; name: string }[]
      listModels(provider: string): Promise<readonly LlmModelInfo[]>
    }
    | undefined
  let preferredEffort: string | undefined = readEffortPref() ?? deps.initialEffort
  // Last fallback notice shown for a (preferred → applied) pair: bind fires on
  // every session switch, so an unchanged downgrade must not re-toast.
  let lastEffortFallbackNotice: { preferred: string; applied: string | undefined } | undefined
  // State construction cannot call this factory yet; seed the visible value
  // before the root starts binding or exposes the completed ChannelState.
  state.reasoningEffort = preferredEffort
  let effortLevelsGeneration = 0
  let effortOperation = 0
  let presetOperation = 0
  const effortWarm = { tried: false }
  const modelNodeCache = { nodes: undefined as readonly CommandCompletionNode[] | undefined, load: undefined as Promise<void> | undefined, generation: 0, lang: undefined as Lang | undefined }
  const presetOptionCache = { lang: undefined as Lang | undefined, list: undefined as readonly PresetOption[] | undefined, load: undefined as Promise<void> | undefined }

  type EffortResult = { efforts: ReadonlyArray<{ id: string; name: string; description?: string }>; defaultEffort: string | undefined }
  type EffortRouteCapture = { readonly binding: ReturnType<Binding['capture']>; readonly provider: string; readonly model: string; readonly operation: number }
  type EffortCapture = EffortRouteCapture & { readonly selected: ModelSelectionRef['current'] }
  // Metadata-only refreshes also run during adoption, before selection binds.
  const captureRoute = (): EffortRouteCapture => ({
    binding: deps.binding.capture(), provider: state.provider, model: state.model, operation: ++effortOperation,
  })
  const captureEffort = (): EffortCapture => ({ ...captureRoute(), selected: selection.current })
  const effortRouteCurrent = (capture: EffortRouteCapture): boolean =>
    owner.current() && deps.binding.isCurrent(capture.binding) && capture.binding.session?.status !== 'disposed' &&
    state.provider === capture.provider && state.model === capture.model && effortOperation === capture.operation
  const effortCurrent = (capture: EffortCapture): boolean => {
    if (!effortRouteCurrent(capture)) return false
    const selected = selection.current
    return selected?.provider === capture.selected?.provider && selected?.model === capture.selected?.model &&
      selected?.reasoningEffort === capture.selected?.reasoningEffort
  }
  /** Route-level metadata shared by every resolveModelInfo consumer. The
   * context window follows the route, not the binding: a resume rebuilds
   * the binding (effortCurrent goes false) while the capacity answer for
   * the same provider/model is still the live truth, so this runs before
   * any effort freshness gate. Lifetime is the one fence it keeps: the
   * answer crosses an await, so a Channel released while the lookup was in
   * flight must neither write into its dead state nor re-arm the
   * context-low warning through checkContextWarning. */
  const applyRouteMetadata = (capture: EffortRouteCapture, info: { context?: { contextWindow: number } }): void => {
    if (!owner.current()) return
    if (state.provider === capture.provider && state.model === capture.model && info.context !== undefined) {
      state.contextWindow = info.context.contextWindow
      deps.checkContextWarning()
    }
  }
  /** Localized label of a standard ladder tier. The five names are the
   *  host's own vocabulary (`effort-tier-*`): they label a *route* that
   *  declares reasoning support without a tier list, whichever backend serves
   *  it. A backend that shows its own ladder carries its own copy (B-3). */
  const STANDARD_EFFORT_LABEL_KEYS: Record<string, I18nKey> = {
    low: 'effort-tier-low',
    medium: 'effort-tier-medium',
    high: 'effort-tier-high',
    xhigh: 'effort-tier-xhigh',
    max: 'effort-tier-max',
  }
  const standardEffortLabel = (id: string): string => {
    const key = STANDARD_EFFORT_LABEL_KEYS[id]
    return key === undefined ? id : tOr(key, id)
  }
  /** The standard ladder as picker options, resolved per call so a language
   * switch relabels tiers with no cache to invalidate. */
  const standardEffortOptions = (): Array<{ id: string; name: string }> =>
    STANDARD_EFFORT_LADDER.map(id => ({ id, name: standardEffortLabel(id) }))
  /** Effort tiers for one route-metadata answer. A row that declares
   * reasoning support without a tier list (`reasoning: true`, or an object
   * whose `efforts` is absent, as pi-ai zai rows for glm-5.3* do) gets the
   * standard ladder: the kernel accepts the standard ids and validates at
   * set time, and offering nothing would hide tiers the route does run.
   * An explicit `efforts: []` means the route supports none and is kept
   * as is, like any declared list; `reasoning` absent/false offers nothing. */
  const tiersOf = (reasoning: boolean | { efforts?: ReadonlyArray<{ id: string; name: string; description?: string }>; defaultEffort?: string } | undefined): ReadonlyArray<{ id: string; name: string; description?: string }> => {
    if (reasoning === true) return standardEffortOptions()
    if (reasoning === undefined || reasoning === false) return []
    if (reasoning.efforts !== undefined) return reasoning.efforts
    return standardEffortOptions()
  }
  const resolveEfforts = async (capture: EffortCapture): Promise<EffortResult | 'unavailable' | 'error' | 'stale'> => {
    if (llmRuntime === undefined || typeof llmRuntime.resolveModelInfo !== 'function') return 'unavailable'
    try {
      const info = await llmRuntime.resolveModelInfo(capture.provider, capture.model)
      applyRouteMetadata(capture, info)
      if (!effortRouteCurrent(capture)) return 'stale'
      const efforts = tiersOf(info.reasoning)
      state.effortLevels = efforts.map(level => level.id)
      // An effort-only external choice invalidates a pin commit, not this
      // route's still-valid tier metadata (including the initial bind read).
      if (!effortCurrent(capture)) { state.emit(); return 'stale' }
      return { efforts, defaultEffort: typeof info.reasoning === 'object' && info.reasoning !== null ? info.reasoning.defaultEffort : undefined }
    } catch (error) {
      if (!effortCurrent(capture)) return 'stale'
      notify(t('effort-read-failed', { error: error instanceof Error ? error.message : String(error) }), { color: 'error', timeoutMs: 8000 })
      return 'error'
    }
  }
  const applyPreferredEffort = async (preserveSessionEffort = false): Promise<void> => {
    if (llmRuntime === undefined || typeof llmRuntime.resolveModelInfo !== 'function') return
    const capture = captureEffort()
    const resolved = await resolveEfforts(capture)
    if (resolved === 'unavailable' || resolved === 'error' || resolved === 'stale' || !effortCurrent(capture)) return
    // Passive bind only refreshes metadata for a session-owned selection.
    // Explicit settings/model/effort actions retain the original default path.
    if (preserveSessionEffort) {
      state.emit()
      return
    }
    // This same binding-time lookup is the route's initial tier refresh even
    // without a stored preference. Do not make a separate competing refresh
    // operation that could invalidate the selected preference completion.
    if (preferredEffort === undefined) return
    const available = resolved.efforts.map(effort => effort.id)
    // Exact hit applies silently; a miss falls back to the nearest LOWER tier
    // the route offers (never up), and both miss paths notify exactly once
    // per (preferred → applied) pair — bind fires on every session switch,
    // so an unchanged downgrade must not re-toast.
    const applied = nearestLowerEffort(preferredEffort, available)
    if (applied === undefined) {
      if (lastEffortFallbackNotice?.preferred !== preferredEffort || lastEffortFallbackNotice.applied !== undefined) {
        lastEffortFallbackNotice = { preferred: preferredEffort, applied: undefined }
        notify(t('effort-preference-unsupported', { preferred: preferredEffort }), { color: 'warning' })
      }
      // Nothing is pinned, so the ROUTE's model default is what actually ships
      // and the readout (status line, /effort status) must say so. Every switch
      // tail clears it before this runs (session-resume.ts / model-switch.ts /
      // session-live-adoption.ts / background-action.ts), but a resumed log's
      // replayed `request/header` can leave an older tier behind — neither blank
      // nor "last route's tier" is the truth. Only the readout moves: pinning
      // the default into selection.current would put a tier the user never chose
      // onto the wire, which is exactly what "never up" forbids.
      const shipped = resolved.defaultEffort
      if (state.reasoningEffort !== shipped) {
        state.reasoningEffort = shipped
        state.emit()
      }
      // Existing agents retain their pin across reattachment, and /settings
      // reaches this path without a bind. Remove an unsupported old effort
      // while keeping the selected route; otherwise the wire would retain the
      // old tier while the readout announces the model default. The ref is not
      // UI state; the readout above already emits when it moves.
      if (selection.current?.reasoningEffort !== undefined) {
        selection.current = { provider: capture.provider, model: capture.model }
      }
      return
    }
    // Dedupe gates ONLY the toast: a new Agent has a fresh selection, so the
    // preference must apply even when the previous Agent used the same tier.
    const fresh = lastEffortFallbackNotice?.preferred !== preferredEffort || lastEffortFallbackNotice.applied !== applied
    if (applied !== preferredEffort && fresh) {
      lastEffortFallbackNotice = { preferred: preferredEffort, applied }
      notify(t('effort-preference-downgraded', { preferred: preferredEffort, applied }), { color: 'warning' })
    }
    if (applied === preferredEffort) lastEffortFallbackNotice = undefined
    state.reasoningEffort = applied
    selection.current = { provider: capture.provider, model: capture.model, reasoningEffort: ReasoningEffortId(applied) }
    state.emit()
  }
  const refreshEffortLevels = (): void => {
    if (llmRuntime === undefined || typeof llmRuntime.resolveModelInfo !== 'function') return
    const capture = captureRoute()
    const generation = ++effortLevelsGeneration
    void llmRuntime.resolveModelInfo(capture.provider, capture.model).then(info => {
      if (generation !== effortLevelsGeneration) return
      applyRouteMetadata(capture, info)
      if (!effortRouteCurrent(capture)) return
      state.effortLevels = tiersOf(info.reasoning).map(level => level.id)
      state.emit()
    }).catch(() => undefined)
  }
  const applyEffort = (effort: { id: string; name: string }, capture: EffortCapture): boolean => {
    if (!effortCurrent(capture)) return false
    const selected = { provider: capture.provider, model: capture.model, reasoningEffort: ReasoningEffortId(effort.id) }
    selection.current = selected
    preferredEffort = effort.id
    state.reasoningEffort = effort.id
    writeEffortPref(effort.id)
    notify(t('effort-switched', { name: effort.name }))
    state.emit()
    return effortCurrent({ ...capture, selected })
  }
  const listEfforts = async (route?: { provider: string; model: string }): Promise<{ efforts: readonly EffortOption[]; defaultEffort: string | undefined; levelsFallback?: true }> => {
    if (route !== undefined) {
      const binding = deps.binding.capture()
      if (llmRuntime === undefined || typeof llmRuntime.resolveModelInfo !== 'function') return { efforts: [], defaultEffort: undefined }
      // Preview is independent of the live effort operation: browsing the
      // picker must neither invalidate a pending preference nor publish the
      // candidate's context window/tiers into the current session.
      const info = await llmRuntime.resolveModelInfo(route.provider, route.model)
      if (!owner.current() || !deps.binding.isCurrent(binding)) return { efforts: [], defaultEffort: undefined }
      return {
        efforts: tiersOf(info.reasoning),
        defaultEffort: typeof info.reasoning === 'object' && info.reasoning !== null ? info.reasoning.defaultEffort : undefined,
        ...(info.reasoning === true || (typeof info.reasoning === 'object' && info.reasoning !== null && info.reasoning.efforts === undefined)
          ? { levelsFallback: true as const } : {}),
      }
    }
    const capture = captureEffort()
    const resolved = await resolveEfforts(capture)
    if (resolved === 'stale') return { efforts: [], defaultEffort: undefined }
    if (resolved === 'unavailable') { notify(t('effort-unavailable'), { color: 'error' }); return { efforts: [], defaultEffort: undefined } }
    if (resolved === 'error') return { efforts: [], defaultEffort: undefined }
    if (!effortCurrent(capture)) return { efforts: [], defaultEffort: undefined }
    if (resolved.efforts.length === 0) notify(t('effort-no-levels-dsh'), { color: 'warning' })
    else if (resolved.efforts.length === 1) notify(t('effort-single-tier', { name: resolved.efforts[0]!.name }), { color: 'warning' })
    return resolved
  }
  const setEffort = async (id: string): Promise<boolean> => {
    const capture = captureEffort()
    const resolved = await resolveEfforts(capture)
    if (resolved === 'stale') return false
    if (resolved === 'unavailable') { notify(t('effort-unavailable'), { color: 'error' }); return false }
    if (resolved === 'error') return false
    if (!effortCurrent(capture)) return false
    if (resolved.efforts.length === 0) { notify(t('effort-no-levels-dsh'), { color: 'warning' }); return false }
    const found = resolved.efforts.find(effort => effort.id === id)
    if (found === undefined) { notify(t('effort-invalid', { id, ids: resolved.efforts.map(effort => effort.id).join(', ') }), { color: 'warning' }); return false }
    return applyEffort(found, capture)
  }
  /**
   * Re-seat the future-sessions default reasoning effort. `id` is the settings
   * user layer (an explicit value there outranks the persisted `/effort`
   * choice); an absent level re-derives the boot chain (the persisted
   * `/effort` choice → the cordis.yml `effort` deployment default). Also
   * re-pins the live agent when its route offers the level, so the change
   * lands on the next request. No-op when unchanged.
   */
  const setDefaultEffort = (id: string | undefined): void => {
    const resolved = resolveEffortDefault(id, deps.initialEffort, readEffortPref())
    if (resolved === preferredEffort) return
    preferredEffort = resolved
    void applyPreferredEffort()
  }
  const warmEffortLevels = (): void => {
    if (state.effortLevels !== undefined || effortWarm.tried) return
    effortWarm.tried = true
    const capture = captureEffort()
    void resolveEfforts(capture).then(result => {
      if (result !== 'unavailable' && result !== 'error' && result !== 'stale' && effortCurrent(capture)) {
        effortWarm.tried = false
        state.emit()
      } else if (effortOperation === capture.operation) {
        // A stale route/binding has its own next bind warm; a transient
        // unavailable/error may be retried on a later explicit completion.
        effortWarm.tried = false
      }
    }).catch(() => undefined)
  }
  /** Display text of a host model badge, localized for the active UI language
   * (English fallback). Read structurally: older validated host lines have no
   * `badge` field on LlmModelInfo; absent or malformed text adds no suffix. */
  const modelBadgeText = (model: LlmModelInfo): string | undefined => {
    const raw = (model as LlmModelInfo & { badge?: { text?: unknown } }).badge?.text
    let selected: unknown
    if (typeof raw === 'string') selected = raw
    else if (raw !== null && typeof raw === 'object') {
      const translations = raw as Record<string, unknown>
      const localized = translations[getLang()]
      selected = typeof localized === 'string' ? localized : translations.en
    }
    if (typeof selected !== 'string') return undefined
    const text = selected.trim()
    return text === '' ? undefined : text
  }
  const listModels = (): Promise<readonly LlmModelInfo[]> => {
    if (llmRuntime === undefined) return Promise.resolve([])
    return Promise.all(llmRuntime.listProviders().map(provider => llmRuntime.listModels(provider.id).catch(() => []))).then(lists => lists.flat().map(model => {
      // Host badges are display-only; keep route IDs and the shared catalog intact.
      const badge = modelBadgeText(model)
      return badge === undefined ? model : { ...model, name: `${model.name} ${badge}` }
    }))
  }
  const listProviders = () => Promise.resolve(llmRuntime === undefined ? [] : llmRuntime.listProviders().map(info => ({ ...info })))
  const dropModelNodeCache = (): void => {
    modelNodeCache.generation += 1
    modelNodeCache.nodes = undefined
    modelNodeCache.load = undefined
    modelNodeCache.lang = undefined
  }
  const warmModelNodes = (): void => {
    const lang = getLang()
    if (modelNodeCache.lang !== undefined && modelNodeCache.lang !== lang) dropModelNodeCache()
    if (modelNodeCache.load !== undefined) return
    modelNodeCache.lang = lang
    const generation = modelNodeCache.generation
    modelNodeCache.load = listModels().then(list => {
      if (!owner.current() || generation !== modelNodeCache.generation) return
      if (modelNodeCache.lang !== getLang()) { dropModelNodeCache(); return }
      modelNodeCache.nodes = list.map(model => ({ name: `${model.provider}/${model.id}`, description: model.name, ...(state.provider === model.provider && state.model === model.id ? { tag: 'current' } : {}) }))
      state.emit()
    }).catch(() => {
      if (!owner.current() || generation !== modelNodeCache.generation) return
      if (modelNodeCache.lang !== getLang()) { dropModelNodeCache(); return }
      modelNodeCache.nodes = []
    })
  }
  const warmPresetOptions = (): void => {
    const lang = getLang()
    if (presetOptionCache.lang !== undefined && presetOptionCache.lang !== lang) { presetOptionCache.list = undefined; presetOptionCache.load = undefined }
    if (presetOptionCache.load !== undefined) return
    presetOptionCache.lang = lang
    presetOptionCache.load = listPresets().then(list => { presetOptionCache.list = list; state.emit() }).catch(() => { presetOptionCache.list = [] })
  }
  const listPresets = async (): Promise<readonly PresetOption[]> => {
    const presets = rosterOf(ctx)
    if (presets === undefined) return []
    const localized = getLang() === 'en'
    try {
      return (await presets.list()).map(preset => {
        // The deprecation prefix leads the description: CommandSuggestions
        // truncates from the tail, so a suffix would vanish in a narrow
        // terminal. Adding it here covers completion and picker alike, in
        // both languages, without touching preset.yml or the managed copy.
        const deprecation = presetDeprecation(preset.id)
        const prefix = deprecation === undefined ? '' : t('preset-deprecated-prefix', { removeIn: deprecation.removeIn })
        const base = preset.description === undefined
          ? undefined
          : localized ? tOr(`preset-desc-${presetDisplayId(preset.id)}`, preset.description) : preset.description
        const description = base === undefined ? undefined : prefix + base
        return {
          id: preset.id,
          ...(preset.name === undefined ? {} : { name: localized ? tOr(`preset-name-${presetDisplayId(preset.id)}`, preset.name) : preset.name }),
          ...(description === undefined ? {} : { description }),
          ...(preset.broken === undefined ? {} : { broken: preset.broken }),
          isDefault: preset.id === presets.defaultId,
        }
      })
    } catch { return [] }
  }
  const switchPreset = async (presetId: string): Promise<boolean> => {
    const presets = rosterOf(ctx)
    if (presets === undefined) { notify(t('preset-unavailable'), { color: 'error' }); return false }
    if (state.working) { notify(t(WORKING_GATE_NOTICES.preset), { color: 'warning' }); return false }
    const capture = deps.binding.capture()
    const targetAgent = deps.agent()
    const targetSession = targetAgent.session
    const operation = ++presetOperation
    const current = (): boolean => owner.current() && deps.binding.isCurrent(capture) && deps.agent() === targetAgent && targetAgent.session === targetSession && operation === presetOperation
    let target: AgentPresetInfo
    try { target = await resolveCompatiblePreset(presets, presetId) } catch (error) { if (current()) notify(t('preset-not-found', { id: presetId, err: error instanceof Error ? error.message : String(error) }), { color: 'error', timeoutMs: 8000 }); return false }
    if (!current()) return false
    if (target.broken !== undefined) { notify(t('preset-load-failed', { id: target.id, broken: target.broken }), { color: 'error', timeoutMs: 8000 }); return false }
    // 0.21 deprecation: an explicit selection (including the locked branch,
    // which only saves the future default) announces the migration once per
    // process. Fold it into the primary toast rather than posting a second
    // notification: the toast UI renders only `notifications.at(-1)`, so a
    // second 10s toast would hide pref-write failures and lock warnings.
    const notifyResult = (
      primary: string,
      options: { color?: 'error' | 'warning' | 'success'; timeoutMs?: number },
      appliedToCurrentRun = true,
    ): void => {
      const hit = noticePresetDeprecationNow(presetId, target.id)
      // On the locked branch only the future default was saved: passing
      // `hit.resolved` when the roster fell back to `standard` would claim
      // "this run fell back to standard" while the live session stays locked.
      const deprecation = presetDeprecationMessage(hit?.id, appliedToCurrentRun ? hit?.resolved : undefined)
      if (deprecation === undefined) {
        notify(primary, options)
        return
      }
      notify(`${primary} · ${deprecation}`, {
        color: options.color === 'error' ? 'error' : 'warning',
        timeoutMs: Math.max(options.timeoutMs ?? 4000, 10000),
      })
    }
    if (target.id === state.agentPreset) {
      if (!migratePresetPref(presetId, target.id)) { notifyResult(t('preset-switched-pref-failed', { id: target.id }), { color: 'warning' }); return true }
      notifyResult(t('preset-already-current', { id: target.id }), { color: 'success' }); return true
    }
    if (snapshotLiveSessionEvents(targetSession).some(event => event.type === 'turn/start')) {
      if (!current()) return false
      if (!writePresetPref(target.id)) { notify(t('preset-pref-write-failed'), { color: 'error' }); return false }
      notifyResult(t('preset-locked-saved-default', { current: state.agentPreset ?? 'host', id: target.id }), { color: 'warning', timeoutMs: 8000 }, false); return true
    }
    let preset: AgentPresetInfo
    try { preset = await presets.recompose(targetAgent.ctx, target.id) } catch (error) { if (current()) notify(t('preset-switch-failed', { err: error instanceof Error ? error.message : String(error) }), { color: 'error', timeoutMs: 8000 }); return false }
    if (!current()) return false
    ;(targetSession as unknown as { append(type: string, data: unknown): void }).append('agent-preset/selected', { agentPreset: preset.id })
    if (!current()) return false
    state.agentPreset = preset.id
    state.emit()
    deps.onPresetChanged?.(targetAgent)
    if (!current()) return false
    if (!writePresetPref(target.id)) { notifyResult(t('preset-switched-pref-failed', { id: target.id }), { color: 'warning' }); return true }
    notifyResult(t('preset-switched-saved', { id: target.id }), { color: 'success' }); return true
  }
  return { selection, applyPreferredEffort, refreshEffortLevels, listEfforts, setEffort, setDefaultEffort, warmEffortLevels, listModels, listProviders, dropModelNodeCache, warmModelNodes, modelNodes: () => modelNodeCache.lang === getLang() ? modelNodeCache.nodes ?? [] : [], warmPresetOptions, presetOptions: () => presetOptionCache.list ?? [], listPresets, switchPreset }
}
