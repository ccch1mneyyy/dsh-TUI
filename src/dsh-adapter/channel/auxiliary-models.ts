/**
 * `/settings` "Auxiliary models" page: the host's shared auxiliary model and
 * declared task slots (`ctx.auxiliaryModel`, DSH 0.4+) plus the TUI's own
 * session-recap model preference (`dsh-tui.recap.*`, DSH 0.4+ and ≤0.3.0).
 *
 * `state.settingsSections()` is synchronous while the host model directory is
 * asynchronous, so this module owns an owner-scoped catalog cache: the first
 * section read starts `listProviders()`/`listModels()` and resolves only the
 * effective routes' metadata; model/adapters/slot changes invalidate and
 * notify `subscribeSettingsSections` readers. Sections are generated per read
 * so slot registration changes and settings writes are reflected immediately.
 *
 * The automatic preview and recap resolution share the same provider/model
 * catalog and `resolveAutomaticTarget()` helper, so the page preview and the
 * actual recap route cannot drift apart. Catalog and route-metadata failures
 * stay retryable (the next read/event tries again) and surface a localized
 * status instead of silently leaving empty options.
 *
 * Shape detection follows the host: both `ctx.auxiliaryModel` and the
 * `auxiliary-model` namespace must exist to mount the shared card and task
 * slots. A DSH host with `ctx.llm` but neither (≤0.3.0) still gets the recap
 * card with `auxiliary` hidden. Non-DSH backends never attach these sections.
 */
import type { Context } from '@deepseek-ai/cordis'
import { getLang, i18nDict, type I18nKey, type I18nParams, type I18nText } from '../../i18n.js'
import type {
  SettingsNamespaceView,
  TuiSettingsField,
  TuiSettingsFieldOption,
  TuiSettingsFieldWrite,
  TuiSettingsPage,
  TuiSettingsSection,
} from '../../adapter/ports/channel-settings.js'
import { RECAP_MODEL_FIELD_META } from '../../settings/definitions.js'
import { getPath } from '../settingsEditor.js'
import { logForDebugging } from '../../utils/debug.js'
import { cleanRenderText, cleanScalarText } from '../../channel/sanitize.js'
import {
  DISPLAY_TEXT_CELLS,
  STANDARD_EFFORT_IDS,
  errorMessage,
  isRoute,
  loadAutomaticCatalog,
  normalizeReasoning,
  parseRouteText,
  readAutomaticPreview,
  resolveAutomaticTarget,
  routeKey,
  routeOf,
  type AutomaticServiceLike,
  type CatalogSnapshot,
  type CatalogSource,
  type Effort,
  type Route,
} from './auxiliary-route.js'

/** The `/settings` tab shared by the host auxiliary cards and the recap card. */
export const AUXILIARY_MODELS_PAGE: TuiSettingsPage = Object.freeze({
  id: 'auxiliary-models',
  title: 'Auxiliary models',
  descriptions: Object.freeze({ zh: '辅助模型' }),
})

/**
 * Merge section lists in priority order, keeping the first card for each
 * `id ?? ns` key. This is host-internal assembly: it lets a host-generated card
 * (e.g. `dsh-tui:recap`) coexist with the single registered section that owns
 * the same namespace, while a registered/plugin section still wins any key
 * clash. The public `tuiSettingsSections` registry keeps one section per
 * namespace.
 */
export function mergeSettingsSections(...groups: readonly (readonly TuiSettingsSection[])[]): TuiSettingsSection[] {
  const seen = new Set<string>()
  const merged: TuiSettingsSection[] = []
  for (const group of groups) {
    for (const section of group) {
      const key = section.id ?? section.ns
      if (seen.has(key)) continue
      seen.add(key)
      merged.push(section)
    }
  }
  return merged
}

const AUXILIARY_NS = 'auxiliary-model'
const RECAP_SECTION_ID = 'dsh-tui:recap'

interface LlmDirectoryLike extends CatalogSource {
  resolveModelInfo?(provider: string, model: string, signal?: AbortSignal): Promise<{ reasoning?: unknown }>
}

interface AuxiliaryModelServiceLike extends AutomaticServiceLike {
  list?(): readonly unknown[]
}

interface NormalizedSlot {
  readonly id: string
  readonly settingsNs: string
  readonly title: string
  readonly descriptions: { readonly en?: string; readonly zh?: string }
  readonly defaultModel: 'primary' | 'auxiliary'
  readonly defaultEffort: 'lowest' | 'inherit'
  readonly notice?: 'history' | 'fullAccess' | 'sessionLog'
}

/** Host dependencies for one channel-owned auxiliary settings controller. */
export interface AuxiliaryModelsDeps {
  readonly ctx: Context
  /** `dsh-tui` namespace carrying `recap.*`. */
  readonly settingsNamespace: string
  /** Current namespaces the settings screen reads (fresh per call). */
  readonly namespaces: () => readonly SettingsNamespaceView[]
  /** Foreground session route used for `primary` previews and fallbacks. */
  readonly primaryRoute: () => { readonly provider: string; readonly model: string }
  /** Notify settings readers after an asynchronous catalog refresh lands. */
  readonly onChange: () => void
}

/** Owner-scoped controller behind one DSH channel's settings sections. */
export interface AuxiliaryModelsController {
  /** Current auxiliary sections; never throws and starts lazy catalog reads. */
  sections(): readonly TuiSettingsSection[]
  /** Drop cached metadata and reload; used by event subscriptions. */
  refresh(): void
  /** Release listeners and abort in-flight metadata lookups. */
  dispose(): void
}

/** Build the per-channel controller that merges auxiliary cards into `/settings`. */
export function createAuxiliaryModels(deps: AuxiliaryModelsDeps): AuxiliaryModelsController {
  const { ctx, settingsNamespace, namespaces, primaryRoute, onChange } = deps
  const lifetime = new AbortController()
  let disposed = false
  let fetchSeq = 0
  let dirty = true
  let inFlight: Promise<void> | undefined
  let catalog: CatalogSnapshot | undefined
  let catalogFailed = false
  let catalogFailureNotified = false
  let partialFailureNotified = false
  // Successful metadata is cached; failures are not cached so a later read
  // retries, while `routeFailures` keeps the degraded status visible meanwhile.
  const routeInfo = new Map<string, readonly Effort[]>()
  const routePending = new Set<string>()
  const routeFailures = new Set<string>()
  const routeFailureNotified = new Set<string>()
  const eventDisposers: Array<() => void> = []

  const lookup = <T>(name: string): T | undefined => {
    try {
      return (ctx as { get(key: string): unknown }).get(name) as T | undefined
    } catch {
      return undefined
    }
  }
  const notify = (): void => { if (!disposed) onChange() }

  const subscribe = (event: string, handler: () => void): void => {
    const on = (ctx as { on?: (event: string, handler: () => void) => unknown }).on
    if (typeof on !== 'function') return
    try {
      const disposer = on.call(ctx, event, handler)
      if (typeof disposer === 'function') eventDisposers.push(disposer as () => void)
    } catch (error) {
      logForDebugging(`auxiliary-models: subscribe ${event} failed (${errorMessage(error)})`)
    }
  }

  const ensureCatalog = (): void => {
    if (disposed || !dirty || inFlight !== undefined) return
    const runtime = lookup<LlmDirectoryLike>('llm')
    if (runtime === undefined) return
    dirty = false
    const token = ++fetchSeq
    inFlight = (async () => {
      try {
        const next = await loadAutomaticCatalog(runtime, {
          signal: lifetime.signal,
          onProviderFailure: (provider, error) => {
            logForDebugging(`auxiliary-models: listModels(${provider}) failed (${errorMessage(error)})`)
          },
        })
        if (disposed || token !== fetchSeq) return
        catalog = next
        catalogFailed = false
        if (next.failures.length > 0) {
          // Keep the successful part of the snapshot for display, but stay
          // dirty so a later read/event (or the one bounded notification
          // retry) can recover the failed provider listings.
          inFlight = undefined
          dirty = true
          catalogFailureNotified = false
          if (!partialFailureNotified) {
            partialFailureNotified = true
            notify()
          }
        } else {
          catalogFailureNotified = false
          partialFailureNotified = false
          notify()
        }
      } catch (error) {
        if (disposed || token !== fetchSeq) return
        // Keep the previous snapshot (stale-while-revalidate) but make the
        // failure visible and retryable: clearing the in-flight slot before
        // notify lets the one-time failure notification trigger a single
        // retry without looping when the directory stays down.
        inFlight = undefined
        dirty = true
        catalogFailed = true
        partialFailureNotified = false
        logForDebugging(`auxiliary-models: model directory load failed (${errorMessage(error)})`)
        if (!catalogFailureNotified) {
          catalogFailureNotified = true
          notify()
        }
      } finally {
        if (token === fetchSeq) inFlight = undefined
      }
    })()
  }

  const invalidate = (reason: string): void => {
    if (disposed) return
    fetchSeq += 1
    dirty = true
    inFlight = undefined
    catalogFailureNotified = false
    partialFailureNotified = false
    routeInfo.clear()
    routePending.clear()
    routeFailures.clear()
    routeFailureNotified.clear()
    logForDebugging(`auxiliary-models: reloading model directory (${reason})`)
    ensureCatalog()
  }

  const standardEfforts = (): readonly Effort[] =>
    STANDARD_EFFORT_IDS.map(id => ({ id, name: i18nPair(`effort-tier-${id}` as I18nKey)[getLang()] }))

  /** Return cached efforts and lazily resolve one effective route's metadata. */
  const effortsFor = (route: Route | undefined): readonly Effort[] => {
    if (route === undefined) return []
    const key = routeKey(route)
    if (routeInfo.has(key)) return routeInfo.get(key) ?? []
    if (routePending.has(key)) return []
    const runtime = lookup<LlmDirectoryLike>('llm')
    if (runtime === undefined || typeof runtime.resolveModelInfo !== 'function') {
      routeFailures.add(key)
      return []
    }
    routePending.add(key)
    const token = fetchSeq
    void Promise.resolve()
      .then(() => runtime.resolveModelInfo!(route.provider, route.model, lifetime.signal))
      .then((info) => {
        if (disposed || token !== fetchSeq) return
        routePending.delete(key)
        routeFailures.delete(key)
        routeFailureNotified.delete(key)
        routeInfo.set(key, normalizeReasoning(info?.reasoning, standardEfforts()) ?? [])
        notify()
      }, (error: unknown) => {
        if (disposed || token !== fetchSeq) return
        routePending.delete(key)
        // Do not cache the failure: the next section read retries it.
        routeFailures.add(key)
        logForDebugging(`auxiliary-models: resolveModelInfo(${route.provider}/${route.model}) failed (${errorMessage(error)})`)
        // Notify once per route/generation so the settings screen re-reads
        // this failed state (showing the degraded hint and starting one
        // retry); a permanently failing route stays silent after that.
        if (!routeFailureNotified.has(key)) {
          routeFailureNotified.add(key)
          notify()
        }
      })
    return []
  }

  const sections = (): readonly TuiSettingsSection[] => {
    ensureCatalog()
    const runtime = lookup<LlmDirectoryLike>('llm')
    if (runtime === undefined) return []
    const snapshot = catalog
    const currentNamespaces = namespaces()
    const byNs = new Map(currentNamespaces.map(view => [view.ns, view] as const))
    const namespaceNames = new Set(byNs.keys())
    const auxiliaryService = lookup<AuxiliaryModelServiceLike>('auxiliaryModel')
    const supportsAuxiliary = auxiliaryService !== undefined && namespaceNames.has(AUXILIARY_NS)
    const primary = (): Route | undefined => {
      const route = primaryRoute()
      return isRoute(route) ? { provider: route.provider, model: route.model } : undefined
    }
    const previewError = (error: unknown): void => {
      logForDebugging(`auxiliary-models: previewAutomatic failed (${errorMessage(error)})`)
    }
    const automaticPreview = () => snapshot === undefined || catalogFailed
      ? undefined
      : readAutomaticPreview(auxiliaryService, snapshot, previewError)
    const sharedValue = byNs.get(AUXILIARY_NS)?.value
    const sharedModel = getPath(sharedValue, ['model'])
    const sharedEffort = getPath(sharedValue, ['reasoningEffort'])
    const sharedRoute = (): Route | undefined => {
      if (isRoute(sharedModel)) return sharedModel
      if (catalogFailed) return primary()
      if (snapshot === undefined) return undefined
      const preview = automaticPreview()
      if (preview === undefined) return undefined
      return resolveAutomaticTarget(preview, primary()).route
    }
    const sharedPreviewText = (): string | undefined => {
      const route = sharedRoute()
      return route === undefined ? undefined : `${route.provider}/${route.model}`
    }
    const autoLabel = (value: string): TuiSettingsFieldOption => {
      if (catalogFailed) return optionText('auxiliary-option-automatic-unavailable', value)
      if (snapshot === undefined) {
        return optionText('auxiliary-option-automatic', value)
      }
      const preview = automaticPreview()
      if (preview === undefined) return optionText('auxiliary-option-automatic', value)
      const target = resolveAutomaticTarget(preview, primary())
      if (target.kind === 'candidate' && target.route !== undefined) {
        return optionText('auxiliary-option-automatic-route', value, { route: `${target.route.provider}/${target.route.model}` })
      }
      if (target.kind === 'primary') return optionText('auxiliary-option-automatic-primary', value)
      return optionText('auxiliary-option-automatic-unavailable', value)
    }
    const routeOptions = (): TuiSettingsFieldOption[] => {
      if (snapshot === undefined || catalogFailed) return []
      const options: TuiSettingsFieldOption[] = []
      const seen = new Set<string>()
      for (const provider of snapshot.providers) {
        for (const model of snapshot.byProvider.get(provider.id) ?? []) {
          const value = `${provider.id}/${model.id}`
          if (seen.has(value)) continue
          seen.add(value)
          // Keep the protocol write-back id raw; only the displayed label is
          // sanitized against untrusted provider/model text.
          options.push({ value, label: cleanRenderText(value, DISPLAY_TEXT_CELLS) || '…' })
        }
      }
      return options
    }
    const catalogHint = (): Pick<TuiSettingsField, 'hint' | 'hintDescriptions'> | undefined => {
      if (catalogFailed) return hintText('auxiliary-catalog-failed')
      if (snapshot !== undefined && snapshot.failures.length > 0) {
        const providers = snapshot.failures
          .map(id => snapshot.providers.find(provider => provider.id === id)?.name ?? cleanScalarText(id, DISPLAY_TEXT_CELLS))
          .filter(name => name !== '')
          .join(', ')
        return hintText('auxiliary-catalog-partial', { providers })
      }
      return undefined
    }
    const routeFailureHint = (route: Route | undefined): Pick<TuiSettingsField, 'hint' | 'hintDescriptions'> | undefined => {
      if (route === undefined || !routeFailures.has(routeKey(route)) || routeInfo.has(routeKey(route))) return undefined
      return hintText('auxiliary-effort-metadata-failed')
    }
    const currentSlots = (): readonly NormalizedSlot[] => {
      if (!supportsAuxiliary || auxiliaryService === undefined || typeof auxiliaryService.list !== 'function') return []
      try {
        const raw = auxiliaryService.list()
        const slots: NormalizedSlot[] = []
        for (const entry of raw) {
          const slot = normalizeSlot(entry, namespaceNames)
          if (slot !== undefined) slots.push(slot)
        }
        return slots
      } catch (error) {
        logForDebugging(`auxiliary-models: auxiliaryModel.list() failed (${errorMessage(error)})`)
        return []
      }
    }

    const catalogDegraded = catalogHint()
    const sectionsOut: TuiSettingsSection[] = []
    if (supportsAuxiliary) {
      const sharedEfforts = effortsFor(sharedRoute())
      sectionsOut.push({
        ns: AUXILIARY_NS,
        ...titleText('auxiliary-shared-title'),
        page: AUXILIARY_MODELS_PAGE,
        fields: [
          {
            path: ['model'],
            ...labelText('auxiliary-field-model'),
            ...mergeHints(catalogDegraded, hintText('auxiliary-shared-model-hint')),
            kind: 'text',
            options: [autoLabel('automatic'), ...routeOptions()],
            format: formatSharedModel,
            parse: parseSharedModel,
          },
          effortField({
            path: ['reasoningEffort'],
            efforts: sharedEfforts,
            defaultOption: optionText('auxiliary-effort-default-unset', ''),
            hint: mergeHints(routeFailureHint(sharedRoute()), hintText('auxiliary-shared-effort-hint')),
          }),
        ],
      })

      for (const slot of currentSlots()) {
        const slotValue = byNs.get(slot.settingsNs)?.value
        const override = getPath(slotValue, ['model'])
        const effectiveSource = slotSource(slot, override)
        const targetRoute = effectiveSource === 'fixed'
          ? routeOf(override)
          : effectiveSource === 'primary'
            ? primary()
            : sharedRoute()
        const slotEfforts = effortsFor(targetRoute)
        const defaultOption = slotDefaultEffortOption(slot, effectiveSource, slotEfforts, sharedEffort)
        const notice = slot.notice === undefined ? undefined : i18nPair(NOTICE_KEYS[slot.notice])
        const noticeHint = notice === undefined
          ? undefined
          : {
              hint: notice.en,
              hintDescriptions: { en: notice.en, zh: notice.zh },
            }
        const defaultLabel = slot.defaultModel === 'primary'
          ? optionText('auxiliary-option-default-primary', '')
          : optionText('auxiliary-option-default-auxiliary', '')
        sectionsOut.push({
          ns: slot.settingsNs,
          title: slot.title,
          ...(Object.keys(slot.descriptions).length === 0 ? {} : { descriptions: slot.descriptions }),
          page: AUXILIARY_MODELS_PAGE,
          fields: [
            {
              path: ['model'],
              ...labelText('auxiliary-field-model'),
              ...mergeHints(catalogDegraded, hintText('auxiliary-slot-model-hint'), noticeHint),
              kind: 'text',
              options: [
                defaultLabel,
                optionText('auxiliary-option-auxiliary', 'auxiliary'),
                optionText('auxiliary-option-primary', 'primary'),
                ...routeOptions(),
              ],
              format: formatSlotModel,
              parse: parseSlotModel,
            },
            effortField({
              path: ['reasoningEffort'],
              efforts: slotEfforts,
              defaultOption,
              hint: mergeHints(routeFailureHint(targetRoute), hintText('auxiliary-slot-effort-hint')),
            }),
          ],
        })
      }
    }

    const recapValue = getPath(byNs.get(settingsNamespace)?.value, ['recap'])
    const recapModel = getPath(recapValue, ['model'])
    const recapSource = recapEffectiveSource(recapModel, supportsAuxiliary)
    const recapTarget = recapSource === 'fixed'
      ? (typeof recapModel === 'string' ? parseRouteText(recapModel.trim()) : routeOf(recapModel))
      : recapSource === 'primary'
        ? primary()
        : sharedRoute()
    const recapEfforts = effortsFor(recapTarget)
    const recapPreview = supportsAuxiliary ? sharedPreviewText() : undefined
    const recapModelOptions: TuiSettingsFieldOption[] = supportsAuxiliary
      ? [
          recapPreview === undefined
            ? optionText('auxiliary-option-recap-auxiliary-default', 'auxiliary')
            : optionText('auxiliary-option-recap-auxiliary-default-preview', 'auxiliary', { route: recapPreview }),
          optionText('auxiliary-option-recap-primary', 'primary'),
          ...routeOptions(),
        ]
      : [
          optionText('auxiliary-option-recap-primary-default', 'primary'),
          ...routeOptions(),
        ]
    // On ≤0.3.0 the default primary path keeps the main session's effort
    // (legacy request config), so its default label must not promise the
    // target model's lowest tier. Explicit/fixed routes and DSH 0.4+ still
    // prepare independently and default to the lowest supported tier.
    const recapEffortDefault = !supportsAuxiliary && recapSource === 'primary'
      ? optionText('auxiliary-effort-default-main-session', '')
      : recapEfforts[0] === undefined
        ? optionText('auxiliary-effort-default-lowest', '')
        : optionText('auxiliary-effort-default-lowest-named', '', { name: recapEfforts[0].name })
    // The recap card edits `dsh-tui.recap.*`; without the served namespace
    // there is no form to write, and bare channel fixtures without the TUI row
    // should not grow an unavailable card.
    if (namespaceNames.has(settingsNamespace)) {
      sectionsOut.push({
        id: RECAP_SECTION_ID,
        ns: settingsNamespace,
        title: 'Session recap',
        descriptions: { zh: '会话回顾（Recap）' },
        page: AUXILIARY_MODELS_PAGE,
        fields: [
          {
            path: ['recap', 'model'],
            ...mergeHints(
              catalogDegraded,
              {
                hint: RECAP_MODEL_FIELD_META.model.hintEn,
                hintDescriptions: { en: RECAP_MODEL_FIELD_META.model.hintEn, zh: RECAP_MODEL_FIELD_META.model.hintZh },
              },
            ),
            label: RECAP_MODEL_FIELD_META.model.label,
            descriptions: { zh: RECAP_MODEL_FIELD_META.model.zh },
            kind: 'text',
            options: recapModelOptions,
            format: value => formatRecapModel(value, supportsAuxiliary),
            parse: text => parseRecapModel(text, supportsAuxiliary),
          },
          effortField({
            path: ['recap', 'reasoningEffort'],
            efforts: recapEfforts,
            defaultOption: recapEffortDefault,
            label: {
              label: RECAP_MODEL_FIELD_META.reasoningEffort.label,
              descriptions: { zh: RECAP_MODEL_FIELD_META.reasoningEffort.zh },
            },
            hint: mergeHints(
              routeFailureHint(recapTarget),
              {
                hint: RECAP_MODEL_FIELD_META.reasoningEffort.hintEn,
                hintDescriptions: {
                  en: RECAP_MODEL_FIELD_META.reasoningEffort.hintEn,
                  zh: RECAP_MODEL_FIELD_META.reasoningEffort.hintZh,
                },
              },
            ),
          }),
        ],
      })
    }
    return sectionsOut
  }

  subscribe('llm/models-updated', () => invalidate('llm/models-updated'))
  subscribe('llm/adapters-updated', () => invalidate('llm/adapters-updated'))
  subscribe('auxiliary-model/changed', () => {
    invalidate('auxiliary-model/changed')
    // Slot membership is read synchronously from list(); repaint even while
    // the catalog refresh is still in flight.
    notify()
  })

  return {
    sections,
    refresh: () => invalidate('manual refresh'),
    dispose: () => {
      if (disposed) return
      disposed = true
      lifetime.abort()
      for (const dispose of eventDisposers.splice(0)) {
        try { dispose() } catch { /* listener teardown is best-effort */ }
      }
      eventDisposers.length = 0
    },
  }
}

const NOTICE_KEYS: Record<'history' | 'fullAccess' | 'sessionLog', I18nKey> = {
  history: 'auxiliary-notice-history',
  fullAccess: 'auxiliary-notice-fullAccess',
  sessionLog: 'auxiliary-notice-sessionLog',
}

function effortField(args: {
  readonly path: readonly string[]
  readonly efforts: readonly Effort[]
  readonly defaultOption: TuiSettingsFieldOption
  readonly hint: Pick<TuiSettingsField, 'hint' | 'hintDescriptions'>
  readonly label?: Pick<TuiSettingsField, 'label' | 'descriptions'>
}): TuiSettingsField {
  const ids = new Set(args.efforts.map(effort => effort.id))
  return {
    path: args.path,
    ...(args.label ?? labelText('auxiliary-field-effort')),
    ...args.hint,
    kind: 'select',
    options: [args.defaultOption, ...args.efforts.map(effort => ({ value: effort.id, label: effort.name }))],
    format: value => typeof value === 'string' ? cleanScalarText(value, DISPLAY_TEXT_CELLS) : '',
    parse: (text) => {
      const draft = text.trim()
      if (draft === '') return { kind: 'clear' }
      return ids.has(draft) ? { kind: 'set', value: draft } : undefined
    },
  }
}

function slotSource(slot: NormalizedSlot, override: unknown): 'primary' | 'auxiliary' | 'fixed' {
  if (isRoute(override)) return 'fixed'
  if (override === 'primary') return 'primary'
  if (override === 'auxiliary') return 'auxiliary'
  return slot.defaultModel
}

function slotDefaultEffortOption(
  slot: NormalizedSlot,
  source: 'primary' | 'auxiliary' | 'fixed',
  efforts: readonly Effort[],
  sharedEffort: unknown,
): TuiSettingsFieldOption {
  if (slot.defaultEffort === 'lowest') {
    return efforts[0] === undefined
      ? optionText('auxiliary-effort-default-lowest', '')
      : optionText('auxiliary-effort-default-lowest-named', '', { name: efforts[0].name })
  }
  if (source !== 'auxiliary') return optionText('auxiliary-effort-default-model', '')
  if (typeof sharedEffort !== 'string' || sharedEffort.trim() === '') return optionText('auxiliary-effort-default-inherit', '')
  const effort = sharedEffort.trim()
  const name = efforts.find(candidate => candidate.id === effort)?.name ?? effort
  return optionText('auxiliary-effort-default-inherit-named', '', { effort: name })
}

function normalizeSlot(raw: unknown, namespaceNames: ReadonlySet<string>): NormalizedSlot | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const record = raw as Record<string, unknown>
  const id = record.id
  const settingsNs = record.settingsNs
  if (typeof id !== 'string' || id === '' || typeof settingsNs !== 'string' || !namespaceNames.has(settingsNs)) return undefined
  if (record.defaultModel !== 'primary' && record.defaultModel !== 'auxiliary') return undefined
  if (record.defaultEffort !== 'lowest' && record.defaultEffort !== 'inherit') return undefined
  const notice = record.notice === 'history' || record.notice === 'fullAccess' || record.notice === 'sessionLog'
    ? record.notice
    : undefined
  const label = record.label
  let title = cleanScalarText(id, DISPLAY_TEXT_CELLS) || '…'
  const descriptions: { en?: string; zh?: string } = {}
  if (typeof label === 'string') {
    const cleaned = cleanScalarText(label, DISPLAY_TEXT_CELLS)
    if (cleaned !== '') {
      title = cleaned
      descriptions.en = cleaned
    }
  } else if (typeof label === 'object' && label !== null) {
    const localized = label as Record<string, unknown>
    const en = typeof localized.en === 'string' ? cleanScalarText(localized.en, DISPLAY_TEXT_CELLS) : ''
    if (en !== '') {
      descriptions.en = en
      title = descriptions.en
    }
    const zh = typeof localized.zh === 'string' ? cleanScalarText(localized.zh, DISPLAY_TEXT_CELLS) : ''
    if (zh !== '') descriptions.zh = zh
    if (title === id && descriptions.zh !== undefined) title = descriptions.zh
  }
  return {
    id,
    settingsNs,
    title,
    descriptions,
    defaultModel: record.defaultModel,
    defaultEffort: record.defaultEffort,
    ...(notice === undefined ? {} : { notice }),
  }
}

function formatSharedModel(value: unknown): string {
  if (value === undefined || value === null || value === 'automatic') return 'automatic'
  if (typeof value === 'string') return cleanScalarText(value, DISPLAY_TEXT_CELLS) || 'automatic'
  const route = routeOf(value)
  return route === undefined ? 'automatic' : cleanScalarText(`${route.provider}/${route.model}`, DISPLAY_TEXT_CELLS) || 'automatic'
}

function parseSharedModel(text: string): TuiSettingsFieldWrite | undefined {
  const draft = text.trim()
  if (draft === '') return undefined
  const extraOps = [{ op: 'unset' as const, path: ['reasoningEffort'] }]
  if (draft.toLowerCase() === 'automatic') return { kind: 'set', value: 'automatic', extraOps }
  const route = parseRouteText(draft)
  return route === undefined ? undefined : { kind: 'set', value: route, extraOps }
}

function formatSlotModel(value: unknown): string {
  if (typeof value === 'string') return cleanScalarText(value, DISPLAY_TEXT_CELLS)
  const route = routeOf(value)
  return route === undefined ? '' : cleanScalarText(`${route.provider}/${route.model}`, DISPLAY_TEXT_CELLS)
}

function parseSlotModel(text: string): TuiSettingsFieldWrite | undefined {
  const draft = text.trim()
  const extraOps = [{ op: 'unset' as const, path: ['reasoningEffort'] }]
  if (draft === '') return { kind: 'clear', extraOps }
  if (draft === 'auxiliary' || draft === 'primary') return { kind: 'set', value: draft, extraOps }
  const route = parseRouteText(draft)
  return route === undefined ? undefined : { kind: 'set', value: route, extraOps }
}

function recapEffectiveSource(value: unknown, supportsAuxiliary: boolean): 'primary' | 'auxiliary' | 'fixed' {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (raw === 'primary') return 'primary'
  if (raw === 'auxiliary') return supportsAuxiliary ? 'auxiliary' : 'primary'
  if (raw !== '' && parseRouteText(raw) !== undefined) return 'fixed'
  return supportsAuxiliary ? 'auxiliary' : 'primary'
}

function formatRecapModel(value: unknown, supportsAuxiliary: boolean): string {
  if (typeof value === 'string' && value.trim() !== '') {
    const cleaned = cleanScalarText(value, DISPLAY_TEXT_CELLS)
    if (cleaned !== '') return cleaned
  }
  return supportsAuxiliary ? 'auxiliary' : 'primary'
}

function parseRecapModel(text: string, supportsAuxiliary: boolean): TuiSettingsFieldWrite | undefined {
  const draft = text.trim()
  const extraOps = [{ op: 'unset' as const, path: ['recap', 'reasoningEffort'] }]
  if (supportsAuxiliary) {
    if (draft === '' || draft === 'auxiliary') return { kind: 'clear', extraOps }
  } else if (draft === '' || draft === 'primary') {
    return { kind: 'clear', extraOps }
  }
  if (draft === 'primary') return { kind: 'set', value: 'primary', extraOps }
  if (draft === 'auxiliary') return undefined
  const route = parseRouteText(draft)
  return route === undefined ? undefined : { kind: 'set', value: `${route.provider}/${route.model}`, extraOps }
}

function i18nPair(key: I18nKey, params: I18nParams = {}): { en: string; zh: string } {
  const entry = i18nDict[key] as { readonly zh?: I18nText; readonly en?: I18nText } | undefined
  // Interpolated values include host/plugin-controlled routes, provider names
  // and effort names; sanitize them here so every label/hint is render-safe.
  const safeParams: I18nParams = Object.fromEntries(
    Object.entries(params).map(([name, value]) => [name, cleanScalarText(value, DISPLAY_TEXT_CELLS)]),
  )
  const render = (text: I18nText | undefined): string => {
    const template = typeof text === 'string' ? text : text?.one ?? ''
    return template.replace(/\{\{(\w+)\}\}/g, (match, name: string) => name in safeParams ? String(safeParams[name]) : match)
  }
  const pair = { en: render(entry?.en), zh: render(entry?.zh) }
  // Keep the dictionary complete on both sides even if a future key slips.
  return { en: pair.en || key, zh: pair.zh || pair.en || key }
}

function mergeHints(
  ...parts: readonly (Pick<TuiSettingsField, 'hint' | 'hintDescriptions'> | undefined)[]
): Pick<TuiSettingsField, 'hint' | 'hintDescriptions'> {
  const en: string[] = []
  const zh: string[] = []
  for (const part of parts) {
    if (part === undefined) continue
    if (part.hint !== undefined && part.hint !== '') en.push(part.hint)
    const partZh = part.hintDescriptions?.zh
    if (partZh !== undefined && partZh !== '') zh.push(partZh)
  }
  const hint = en.join(' ')
  return { hint, hintDescriptions: { en: hint, zh: zh.join(' ') || hint } }
}

function titleText(key: I18nKey, params?: I18nParams): Pick<TuiSettingsSection, 'title' | 'descriptions'> {
  const { en, zh } = i18nPair(key, params)
  return { title: en, descriptions: { en, zh } }
}

function labelText(key: I18nKey, params?: I18nParams): Pick<TuiSettingsField, 'label' | 'descriptions'> {
  const { en, zh } = i18nPair(key, params)
  return { label: en, descriptions: { en, zh } }
}

function hintText(key: I18nKey, params?: I18nParams): Pick<TuiSettingsField, 'hint' | 'hintDescriptions'> {
  const { en, zh } = i18nPair(key, params)
  return { hint: en, hintDescriptions: { en, zh } }
}

function optionText(key: I18nKey, value: string, params?: I18nParams): TuiSettingsFieldOption {
  const { en, zh } = i18nPair(key, params)
  return { value, label: en, descriptions: { en, zh } }
}
