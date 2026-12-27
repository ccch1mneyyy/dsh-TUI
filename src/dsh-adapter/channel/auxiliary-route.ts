/**
 * Shared pure helpers for auxiliary model routes, reasoning efforts and the
 * automatic-selection catalog. Both the `/settings → Auxiliary models` page
 * and independent recap resolution feed the same provider/model catalog into
 * `ctx.auxiliaryModel.previewAutomatic()` and interpret its answer here.
 */
import { addAbortListener } from 'node:events'
import { cleanScalarText } from '../../channel/sanitize.js'

/** Display-cell budget for plugin/host-supplied labels and names. */
export const DISPLAY_TEXT_CELLS = 80

export interface Route {
  readonly provider: string
  readonly model: string
}

export interface Effort {
  readonly id: string
  readonly name: string
}

export interface ProviderListing {
  readonly id: string
  readonly name?: string
}

export interface ModelListing {
  readonly id: string
}

/** Provider directory as `previewAutomatic` consumes it. `null` means lookup failure. */
export interface CatalogSnapshot {
  readonly providers: readonly ProviderListing[]
  readonly byProvider: ReadonlyMap<string, readonly ModelListing[] | null>
  /** Providers whose model listing failed, in provider order. */
  readonly failures: readonly string[]
}

/** Structural slice of `ctx.llm` needed to build the automatic catalog. */
export interface CatalogSource {
  listProviders?(): readonly { readonly id?: unknown; readonly name?: unknown }[] | Promise<readonly { readonly id?: unknown; readonly name?: unknown }[]>
  listModels?(provider: string): Promise<readonly { readonly id?: unknown }[]>
}

export type AutomaticPreview = { readonly provider: string; readonly model: string } | 'primary' | null

/** Structural slice of `ctx.auxiliaryModel` used for automatic selection. */
export interface AutomaticServiceLike {
  previewAutomatic?(catalog: ReadonlyMap<string, readonly ModelListing[] | null>): AutomaticPreview
}

/** First listed candidate, primary fallback, or blocked lookup fallback. */
export interface AutomaticTarget {
  readonly route: Route | undefined
  readonly kind: 'candidate' | 'primary' | 'unavailable'
}

export const STANDARD_EFFORT_IDS = ['low', 'medium', 'high', 'xhigh', 'max'] as const

/** Fallback names for adapters that report reasoning support without tiers. */
export const STANDARD_EFFORTS: readonly Effort[] = Object.freeze(
  STANDARD_EFFORT_IDS.map(id => Object.freeze({ id, name: id })),
)

/**
 * Wait for `work`, but stop waiting as soon as `signal` aborts. The abandoned
 * promise keeps a no-op rejection handler so late failures (e.g. a provider
 * listing that rejects after cancellation) never surface as unhandled.
 * @param work - operation to race against cancellation.
 * @param signal - optional cancellation signal; already-aborted signals reject immediately.
 * @returns `work`'s value, or rejects with the abort reason when cancelled.
 */
export function raceWithAbort<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return work
  if (signal.aborted) {
    void work.catch(() => undefined)
    return Promise.reject(signal.reason ?? new Error('aborted'))
  }
  let dispose: (() => void) | undefined
  const aborted = new Promise<never>((_resolve, reject) => {
    const listener = addAbortListener(signal, () => {
      void work.catch(() => undefined)
      reject(signal.reason ?? new Error('aborted'))
    })
    dispose = () => { listener[Symbol.dispose]() }
  })
  return Promise.race([work, aborted]).finally(() => { dispose?.() })
}

/**
 * Fetch the provider/model directory that `previewAutomatic` reads. Provider
 * listing failures become `null` entries (matching upstream's blocked-lookup
 * marker) and are reported through `onProviderFailure` and `failures`.
 * @param source - live `ctx.llm` directory slice.
 * @param options - cancellation and per-provider failure callback.
 * @returns providers, model ids by provider, and failed provider ids in order.
 */
export async function loadAutomaticCatalog(
  source: CatalogSource,
  options: { readonly signal?: AbortSignal; readonly onProviderFailure?: (provider: string, error: unknown) => void } = {},
): Promise<CatalogSnapshot> {
  const { signal, onProviderFailure } = options
  signal?.throwIfAborted()
  const listProviders = source.listProviders
  const rawProviders = listProviders === undefined
    ? []
    : await raceWithAbort(Promise.resolve().then(() => {
      signal?.throwIfAborted()
      return listProviders.call(source)
    }), signal)
  signal?.throwIfAborted()
  const providers: ProviderListing[] = []
  for (const entry of rawProviders ?? []) {
    const id = typeof entry?.id === 'string' ? entry.id : undefined
    if (id === undefined || id === '') continue
    const name = typeof entry.name === 'string' ? cleanScalarText(entry.name, DISPLAY_TEXT_CELLS) : ''
    providers.push({
      id,
      ...(name === '' ? {} : { name }),
    })
  }
  const byProvider = new Map<string, readonly ModelListing[] | null>()
  const failed = new Set<string>()
  const listModels = source.listModels
  await Promise.all(providers.map(async (provider) => {
    if (typeof listModels !== 'function') {
      byProvider.set(provider.id, null)
      failed.add(provider.id)
      onProviderFailure?.(provider.id, new Error('listModels is unavailable'))
      return
    }
    try {
      const listed = await raceWithAbort(Promise.resolve().then(() => {
        signal?.throwIfAborted()
        return listModels.call(source, provider.id)
      }), signal)
      signal?.throwIfAborted()
      const models: ModelListing[] = []
      for (const model of listed ?? []) {
        if (typeof model?.id === 'string' && model.id !== '') models.push({ id: model.id })
      }
      byProvider.set(provider.id, models)
    } catch (error) {
      if (signal?.aborted) throw error
      byProvider.set(provider.id, null)
      failed.add(provider.id)
      onProviderFailure?.(provider.id, error)
    }
  }))
  return {
    providers,
    byProvider,
    failures: providers.filter(provider => failed.has(provider.id)).map(provider => provider.id),
  }
}

/** Map a cached snapshot into the shape `previewAutomatic` expects. */
export function automaticCatalogMap(
  snapshot: CatalogSnapshot | undefined,
): ReadonlyMap<string, readonly ModelListing[] | null> | undefined {
  return snapshot === undefined
    ? undefined
    : new Map(snapshot.providers.map(provider => [provider.id, snapshot.byProvider.get(provider.id) ?? null] as const))
}

/**
 * Ask the host service for the automatic preview against a loaded snapshot.
 * Returns `undefined` while the directory or service is unavailable, `null`
 * for a blocked lookup, otherwise the service's preview.
 */
export function readAutomaticPreview(
  service: AutomaticServiceLike | undefined,
  snapshot: CatalogSnapshot | undefined,
  onError?: (error: unknown) => void,
): AutomaticPreview | undefined {
  if (service === undefined || typeof service.previewAutomatic !== 'function') return undefined
  const catalog = automaticCatalogMap(snapshot)
  if (catalog === undefined) return undefined
  try {
    const preview = service.previewAutomatic(catalog)
    if (preview === 'primary' || preview === null) return preview
    return isRoute(preview) ? { provider: preview.provider, model: preview.model } : null
  } catch (error) {
    onError?.(error)
    return null
  }
}

/**
 * Turn a preview into the route both the settings preview and recap resolution
 * use. A blocked lookup (`null`) and `'primary'` both fall back to the primary
 * route; `kind` keeps the visible distinction for the settings label.
 */
export function resolveAutomaticTarget(preview: AutomaticPreview, primary: Route | undefined): AutomaticTarget {
  if (preview === 'primary') return { route: primary, kind: 'primary' }
  if (preview === null) return { route: primary, kind: 'unavailable' }
  return { route: { provider: preview.provider, model: preview.model }, kind: 'candidate' }
}

/**
 * Normalize adapter reasoning metadata. A boolean `true` or an object without
 * an `efforts` list uses the caller-provided standard ladder (the UI passes
 * localized names); an explicit array (including empty) is kept as declared.
 */
export function normalizeReasoning(raw: unknown, standard: readonly Effort[] = STANDARD_EFFORTS): readonly Effort[] | undefined {
  if (raw === true) return standard
  if (typeof raw !== 'object' || raw === null) return undefined
  const record = raw as Record<string, unknown>
  if (!Array.isArray(record.efforts)) return standard
  const efforts: Effort[] = []
  for (const entry of record.efforts) {
    if (typeof entry !== 'object' || entry === null) continue
    const candidate = entry as Record<string, unknown>
    if (typeof candidate.id !== 'string' || candidate.id === '') continue
    const rawName = typeof candidate.name === 'string' && candidate.name !== '' ? candidate.name : candidate.id
    const name = cleanScalarText(rawName, DISPLAY_TEXT_CELLS) || cleanScalarText(candidate.id, DISPLAY_TEXT_CELLS) || '…'
    // Keep the protocol id byte-for-byte; only the rendered name is sanitized.
    efforts.push({ id: candidate.id, name })
  }
  return efforts
}

export function routeOf(value: unknown): Route | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  if (typeof record.provider !== 'string' || record.provider.trim() === '') return undefined
  if (typeof record.model !== 'string' || record.model.trim() === '') return undefined
  return { provider: record.provider.trim(), model: record.model.trim() }
}

export function isRoute(value: unknown): value is Route {
  return routeOf(value) !== undefined
}

export function parseRouteText(text: string): Route | undefined {
  const slash = text.indexOf('/')
  if (slash <= 0 || slash === text.length - 1) return undefined
  const provider = text.slice(0, slash).trim()
  const model = text.slice(slash + 1).trim()
  return provider === '' || model === '' ? undefined : { provider, model }
}

export function routeKey(route: Route): string {
  return JSON.stringify([route.provider, route.model])
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
