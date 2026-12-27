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
 * Shape detection follows the host: both `ctx.auxiliaryModel` and the
 * `auxiliary-model` namespace must exist to mount the shared card and task
 * slots. A DSH host with `ctx.llm` but neither (≤0.3.0) still gets the recap
 * card with `auxiliary` hidden. Non-DSH backends never attach these sections.
 */
import type { Context } from '@deepseek-ai/cordis'
import { i18nDict, type I18nKey, type I18nParams, type I18nText } from '../../i18n.js'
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

/** The `/settings` tab shared by the host auxiliary cards and the recap card. */
export const AUXILIARY_MODELS_PAGE: TuiSettingsPage = Object.freeze({
  id: 'auxiliary-models',
  title: 'Auxiliary models',
  descriptions: Object.freeze({ zh: '辅助模型' }),
})

/**
 * Merge section lists in priority order, keeping the first card for each
 * `id ?? ns` key. A plugin/host section therefore wins over a generated
 * auxiliary card with the same key, while two cards may share one namespace
 * through distinct ids.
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
const STANDARD_EFFORT_LADDER = ['low', 'medium', 'high', 'xhigh', 'max'] as const

type Route = { readonly provider: string; readonly model: string }
type Effort = { readonly id: string; readonly name: string }
type ModelListing = { readonly id: string }
type ProviderListing = { readonly id: string; readonly name?: string }

interface CatalogSnapshot {
  readonly providers: readonly ProviderListing[]
  /** `null` marks a provider whose model listing failed; `previewAutomatic` treats it as blocked. */
  readonly byProvider: ReadonlyMap<string, readonly ModelListing[] | null>
}

interface LlmDirectoryLike {
  listProviders?(): readonly { id?: unknown; name?: unknown }[] | Promise<readonly { id?: unknown; name?: unknown }[]>
  listModels?(provider: string): Promise<readonly { id?: unknown }[]>
  resolveModelInfo?(provider: string, model: string, signal?: AbortSignal): Promise<{ reasoning?: unknown }>
}

interface AuxiliaryModelServiceLike {
  list?(): readonly unknown[]
  previewAutomatic?(
    catalog: ReadonlyMap<string, readonly { id: string }[] | null>,
  ): { provider: string; model: string } | 'primary' | null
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
  let generation = 0
  let dirty = true
  let inFlight: Promise<void> | undefined
  let catalog: CatalogSnapshot | undefined
  const routeInfo = new Map<string, readonly Effort[] | null>()
  const routePending = new Set<string>()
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
    const token = generation
    inFlight = (async () => {
      try {
        const next = await fetchCatalog(runtime)
        if (disposed || token !== generation) return
        catalog = next
        notify()
      } catch (error) {
        if (token !== generation) return
        logForDebugging(`auxiliary-models: model directory load failed (${errorMessage(error)})`)
      } finally {
        if (token === generation) {
          inFlight = undefined
          if (dirty && !disposed) ensureCatalog()
        }
      }
    })()
  }

  const invalidate = (reason: string): void => {
    if (disposed) return
    generation += 1
    dirty = true
    inFlight = undefined
    routeInfo.clear()
    routePending.clear()
    logForDebugging(`auxiliary-models: reloading model directory (${reason})`)
    ensureCatalog()
  }

  /** Return cached efforts and lazily resolve one effective route's metadata. */
  const effortsFor = (route: Route | undefined): readonly Effort[] => {
    if (route === undefined) return []
    const key = routeKey(route)
    if (routeInfo.has(key)) return routeInfo.get(key) ?? []
    if (routePending.has(key)) return []
    const runtime = lookup<LlmDirectoryLike>('llm')
    if (runtime === undefined || typeof runtime.resolveModelInfo !== 'function') {
      routeInfo.set(key, null)
      return []
    }
    routePending.add(key)
    const token = generation
    void Promise.resolve()
      .then(() => runtime.resolveModelInfo!(route.provider, route.model, lifetime.signal))
      .then((info) => {
        if (disposed || token !== generation) return
        routeInfo.set(key, normalizeReasoning(info?.reasoning) ?? null)
        routePending.delete(key)
        notify()
      }, (error: unknown) => {
        if (disposed || token !== generation) return
        routeInfo.set(key, null)
        routePending.delete(key)
        logForDebugging(`auxiliary-models: resolveModelInfo(${route.provider}/${route.model}) failed (${errorMessage(error)})`)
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
    const catalogMap = (): ReadonlyMap<string, readonly ModelListing[] | null> | undefined =>
      snapshot === undefined
        ? undefined
        : new Map(snapshot.providers.map(provider => [provider.id, snapshot.byProvider.get(provider.id) ?? null] as const))
    const automaticPreview = (): { provider: string; model: string } | 'primary' | null | undefined => {
      if (auxiliaryService === undefined || typeof auxiliaryService.previewAutomatic !== 'function') return undefined
      const map = catalogMap()
      if (map === undefined) return undefined
      try {
        return auxiliaryService.previewAutomatic(map)
      } catch (error) {
        logForDebugging(`auxiliary-models: previewAutomatic failed (${errorMessage(error)})`)
        return null
      }
    }
    const sharedValue = byNs.get(AUXILIARY_NS)?.value
    const sharedModel = getPath(sharedValue, ['model'])
    const sharedEffort = getPath(sharedValue, ['reasoningEffort'])
    const sharedRoute = (): Route | undefined => {
      if (isRoute(sharedModel)) return sharedModel
      const preview = automaticPreview()
      if (preview === 'primary') return primary()
      if (isRoute(preview)) return { provider: preview.provider, model: preview.model }
      return undefined
    }
    const sharedPreviewText = (): string | undefined => {
      const route = sharedRoute()
      return route === undefined ? undefined : `${route.provider}/${route.model}`
    }
    const autoLabel = (value: string): TuiSettingsFieldOption => {
      if (snapshot === undefined) return optionText('auxiliary-option-automatic', value)
      const preview = automaticPreview()
      if (preview === null) return optionText('auxiliary-option-automatic-unavailable', value)
      if (preview === 'primary') return optionText('auxiliary-option-automatic-primary', value)
      if (isRoute(preview)) return optionText('auxiliary-option-automatic-route', value, { route: `${preview.provider}/${preview.model}` })
      return optionText('auxiliary-option-automatic', value)
    }
    const routeOptions = (): TuiSettingsFieldOption[] => {
      if (snapshot === undefined) return []
      const options: TuiSettingsFieldOption[] = []
      const seen = new Set<string>()
      for (const provider of snapshot.providers) {
        for (const model of snapshot.byProvider.get(provider.id) ?? []) {
          const value = `${provider.id}/${model.id}`
          if (seen.has(value)) continue
          seen.add(value)
          options.push({ value, label: value })
        }
      }
      return options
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
            ...hintText('auxiliary-shared-model-hint'),
            kind: 'text',
            options: [autoLabel('automatic'), ...routeOptions()],
            format: formatSharedModel,
            parse: parseSharedModel,
          },
          effortField({
            path: ['reasoningEffort'],
            efforts: sharedEfforts,
            defaultOption: optionText('auxiliary-effort-default-unset', ''),
            hint: hintText('auxiliary-shared-effort-hint'),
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
        const baseHint = i18nPair('auxiliary-slot-model-hint')
        const modelHint = notice === undefined
          ? {
              hint: baseHint.en,
              hintDescriptions: { en: baseHint.en, zh: baseHint.zh },
            }
          : {
              hint: `${baseHint.en} ${notice.en}`,
              hintDescriptions: { en: `${baseHint.en} ${notice.en}`, zh: `${baseHint.zh} ${notice.zh}` },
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
              ...modelHint,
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
              hint: hintText('auxiliary-slot-effort-hint'),
            }),
          ],
        })
      }
    }

    const recapValue = getPath(byNs.get(settingsNamespace)?.value, ['recap'])
    const recapModel = getPath(recapValue, ['model'])
    const recapEffort = getPath(recapValue, ['reasoningEffort'])
    const recapSource = recapEffectiveSource(recapModel, supportsAuxiliary)
    const recapTarget = recapSource === 'fixed'
      ? routeOf(recapModel)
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
    const lowestOption = recapEfforts[0] === undefined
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
            label: RECAP_MODEL_FIELD_META.model.label,
            descriptions: { zh: RECAP_MODEL_FIELD_META.model.zh },
            hint: RECAP_MODEL_FIELD_META.model.hintEn,
            hintDescriptions: { zh: RECAP_MODEL_FIELD_META.model.hintZh },
            kind: 'text',
            options: recapModelOptions,
            format: value => formatRecapModel(value, supportsAuxiliary),
            parse: text => parseRecapModel(text, supportsAuxiliary),
          },
          effortField({
            path: ['recap', 'reasoningEffort'],
            efforts: recapEfforts,
            defaultOption: lowestOption,
            label: {
              label: RECAP_MODEL_FIELD_META.reasoningEffort.label,
              descriptions: { zh: RECAP_MODEL_FIELD_META.reasoningEffort.zh },
            },
            hint: {
              hint: RECAP_MODEL_FIELD_META.reasoningEffort.hintEn,
              hintDescriptions: { zh: RECAP_MODEL_FIELD_META.reasoningEffort.hintZh },
            },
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

async function fetchCatalog(runtime: LlmDirectoryLike): Promise<CatalogSnapshot> {
  const rawProviders = runtime.listProviders === undefined ? [] : await runtime.listProviders()
  const providers: ProviderListing[] = []
  for (const entry of rawProviders) {
    const id = typeof entry?.id === 'string' ? entry.id : undefined
    if (id === undefined || id === '') continue
    providers.push({
      id,
      ...(typeof entry.name === 'string' && entry.name !== '' ? { name: entry.name } : {}),
    })
  }
  const byProvider = new Map<string, readonly ModelListing[] | null>()
  await Promise.all(providers.map(async (provider) => {
    if (typeof runtime.listModels !== 'function') {
      byProvider.set(provider.id, null)
      return
    }
    try {
      const listed = await runtime.listModels(provider.id)
      const models: ModelListing[] = []
      for (const model of listed) {
        if (typeof model?.id === 'string' && model.id !== '') models.push({ id: model.id })
      }
      byProvider.set(provider.id, models)
    } catch (error) {
      byProvider.set(provider.id, null)
      logForDebugging(`auxiliary-models: listModels(${provider.id}) failed (${errorMessage(error)})`)
    }
  }))
  return { providers, byProvider }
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
    format: value => typeof value === 'string' ? value : '',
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
  let title = id
  const descriptions: { en?: string; zh?: string } = {}
  if (typeof label === 'string' && label.trim() !== '') {
    title = label.trim()
    descriptions.en = title
  } else if (typeof label === 'object' && label !== null) {
    const localized = label as Record<string, unknown>
    if (typeof localized.en === 'string' && localized.en.trim() !== '') {
      descriptions.en = localized.en.trim()
      title = descriptions.en
    }
    if (typeof localized.zh === 'string' && localized.zh.trim() !== '') descriptions.zh = localized.zh.trim()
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

function normalizeReasoning(raw: unknown): readonly Effort[] | undefined {
  if (raw === true) return standardEfforts()
  if (typeof raw !== 'object' || raw === null) return undefined
  const record = raw as Record<string, unknown>
  if (!Array.isArray(record.efforts)) return standardEfforts()
  const efforts: Effort[] = []
  for (const entry of record.efforts) {
    if (typeof entry !== 'object' || entry === null) continue
    const candidate = entry as Record<string, unknown>
    if (typeof candidate.id !== 'string' || candidate.id === '') continue
    const name = typeof candidate.name === 'string' && candidate.name !== '' ? candidate.name : candidate.id
    efforts.push({ id: candidate.id, name })
  }
  return efforts
}

function standardEfforts(): readonly Effort[] {
  return STANDARD_EFFORT_LADDER.map(id => {
    const key = `effort-tier-${id}` as I18nKey
    return { id, name: i18nPair(key).en }
  })
}

function isRoute(value: unknown): value is Route {
  return routeOf(value) !== undefined
}

function routeOf(value: unknown): Route | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  if (typeof record.provider !== 'string' || record.provider.trim() === '') return undefined
  if (typeof record.model !== 'string' || record.model.trim() === '') return undefined
  return { provider: record.provider.trim(), model: record.model.trim() }
}

function parseRouteText(text: string): Route | undefined {
  const slash = text.indexOf('/')
  if (slash <= 0 || slash === text.length - 1) return undefined
  const provider = text.slice(0, slash).trim()
  const model = text.slice(slash + 1).trim()
  return provider === '' || model === '' ? undefined : { provider, model }
}

function formatSharedModel(value: unknown): string {
  if (value === undefined || value === null || value === 'automatic') return 'automatic'
  if (typeof value === 'string') return value
  const route = routeOf(value)
  return route === undefined ? 'automatic' : `${route.provider}/${route.model}`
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
  if (typeof value === 'string') return value
  const route = routeOf(value)
  return route === undefined ? '' : `${route.provider}/${route.model}`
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
  if (typeof value === 'string' && value.trim() !== '') return value.trim()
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

function routeKey(route: Route): string {
  return JSON.stringify([route.provider, route.model])
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function i18nPair(key: I18nKey, params: I18nParams = {}): { en: string; zh: string } {
  const entry = i18nDict[key] as { readonly zh?: I18nText; readonly en?: I18nText } | undefined
  const render = (text: I18nText | undefined): string => {
    const template = typeof text === 'string' ? text : text?.one ?? ''
    return template.replace(/\{\{(\w+)\}\}/g, (match, name: string) => name in params ? String(params[name]) : match)
  }
  return { en: render(entry?.en), zh: render(entry?.zh) }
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
