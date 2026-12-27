/**
 * Independent session-recap model resolution.
 *
 * Recap is a TUI-owned auxiliary call (`/recap` and `recapOnOpen`), not a host
 * slot, so its route lives in `dsh-tui.recap.*`. This module resolves that
 * preference at the start of every recap call (hot reload) against the live
 * settings namespaces and `ctx.llm` directory:
 *
 * - unset `recap.model` follows the shared auxiliary model on DSH 0.4+ (when
 *   the `auxiliary-model` namespace is present) and the primary model on older
 *   hosts;
 * - `auxiliary` uses the shared fixed route, or asks the public
 *   `ctx.auxiliaryModel.previewAutomatic(catalog)` for `automatic` against the
 *   same provider/model catalog the settings page uses, falling back to the
 *   primary route when no candidate is available or the preview is blocked;
 * - explicit `provider/model` is split at the first `/`;
 * - unset `recap.reasoningEffort` uses the target's lowest supported tier and
 *   never inherits the shared auxiliary effort.
 *
 * Whenever recap leaves the ≤0.3.0 default-primary path it prepares its own
 * call: main-session reasoning effort, temperature, maxTokens and stop are
 * never copied. `prepareCall` is preferred; older hosts without it construct
 * the minimal request fields.
 */
import type { Context } from '@deepseek-ai/cordis'
import { LlmError, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { t } from '../../i18n.js'
import { getPath } from '../settingsEditor.js'
import { logForDebugging } from '../../utils/debug.js'
import {
  errorMessage,
  loadAutomaticCatalog,
  normalizeReasoning,
  parseRouteText,
  readAutomaticPreview,
  resolveAutomaticTarget,
  routeOf,
  type AutomaticServiceLike,
  type CatalogSnapshot,
  type CatalogSource,
  type Effort,
  type Route,
} from './auxiliary-route.js'

const AUXILIARY_NS = 'auxiliary-model'

/** Structural slice of `ctx.settings` used by recap resolution. */
export interface RecapSettingsLike {
  describe?(options?: { redactSecrets?: boolean }): readonly { readonly ns: string; readonly value?: unknown }[]
  get?(ns: string): unknown
}

interface LlmRecapLike extends CatalogSource {
  stream?(options: object): AsyncIterable<StreamChunk>
  resolveModelInfo?(provider: string, model: string, signal?: AbortSignal): Promise<{ reasoning?: unknown }>
  prepareCall?(
    config: { provider: string; model: string },
    signal?: AbortSignal,
    configure?: (controls: Record<string, unknown>, info: { reasoning?: unknown }) => Record<string, unknown>,
  ): Promise<{ config?: unknown; stream?(options: object): AsyncIterable<StreamChunk> }>
}

interface PreparedCall {
  readonly config: Readonly<Record<string, unknown>> & { readonly provider: string; readonly model: string }
  stream(options: object): AsyncIterable<StreamChunk>
}

/** One resolved recap call target and its request-preparation strategy. */
export interface ResolvedRecapModel {
  readonly route: Route
  /** Where the effective route came from. */
  readonly source: 'primary' | 'auxiliary' | 'fixed'
  /** True for the ≤0.3.0 default-primary path, which keeps the legacy request config. */
  readonly legacy: boolean
  /** Present whenever `legacy` is false: the independent prepared call. */
  readonly call?: PreparedCall
  /** Explicit or lowest selected reasoning effort, when known. */
  readonly reasoningEffort?: string
}

/**
 * Resolve the recap route and prepare its call for one operation.
 * @param ctx - DSH context exposing optional `settings` / `llm` services.
 * @param settingsService - active settings service (TUI file-backed composite in production).
 * @param settingsNs - `dsh-tui` namespace holding `recap.*`.
 * @param primaryRoute - current conversation route, used for `primary` and fallbacks.
 * @param signal - cancels catalog probes and model preparation.
 * @returns the effective route and either the legacy path or a prepared call.
 * @throws when model preparation fails or an explicit effort is unsupported.
 */
export async function resolveRecapModel(
  ctx: Context,
  settingsService: RecapSettingsLike | undefined,
  settingsNs: string,
  primaryRoute: Route,
  signal?: AbortSignal,
): Promise<ResolvedRecapModel> {
  signal?.throwIfAborted()
  const settings = settingsService ?? lookup<RecapSettingsLike>(ctx, 'settings')
  const namespaces = readNamespaces(settings)
  const byNs = new Map(namespaces.map(entry => [entry.ns, entry] as const))
  const hasAuxiliaryNamespace = byNs.has(AUXILIARY_NS)
  const tuiValue = byNs.get(settingsNs)?.value
  const recap = getPath(tuiValue, ['recap'])
  const recapModelValue = getPath(recap, ['model'])
  const recapEffortValue = getPath(recap, ['reasoningEffort'])
  const requestedModel = typeof recapModelValue === 'string' ? recapModelValue.trim() : ''
  const requestedEffort = typeof recapEffortValue === 'string' ? recapEffortValue.trim() || undefined : undefined

  let fixedRoute: Route | undefined
  let effectiveSource: 'primary' | 'auxiliary' | 'fixed'
  if (requestedModel === '') {
    effectiveSource = hasAuxiliaryNamespace ? 'auxiliary' : 'primary'
  } else if (requestedModel === 'primary') {
    effectiveSource = 'primary'
  } else if (requestedModel === 'auxiliary') {
    if (hasAuxiliaryNamespace) {
      effectiveSource = 'auxiliary'
    } else {
      logForDebugging('recap-model: "auxiliary" is unavailable on this host; falling back to the primary model')
      effectiveSource = 'primary'
    }
  } else {
    const parsed = parseRouteText(requestedModel)
    if (parsed === undefined) {
      logForDebugging(`recap-model: ignoring malformed recap.model "${requestedModel}"; falling back to the effective default`)
      effectiveSource = hasAuxiliaryNamespace ? 'auxiliary' : 'primary'
    } else {
      fixedRoute = parsed
      effectiveSource = 'fixed'
    }
  }

  let route: Route
  let source: 'primary' | 'auxiliary' | 'fixed'
  if (effectiveSource === 'fixed') {
    route = fixedRoute!
    source = 'fixed'
  } else if (effectiveSource === 'primary') {
    route = { provider: primaryRoute.provider, model: primaryRoute.model }
    source = 'primary'
  } else {
    const llm = lookup<LlmRecapLike>(ctx, 'llm')
    const resolved = await resolveAuxiliaryRoute(ctx, llm, byNs.get(AUXILIARY_NS)?.value, primaryRoute, signal)
    route = resolved.route
    source = resolved.source
  }

  // Only the ≤0.3.0 default-primary path keeps the original request config
  // verbatim; 0.4.0+ and explicit recap effort both prepare an isolated call.
  if (source === 'primary' && !hasAuxiliaryNamespace && requestedEffort === undefined) {
    return { route, source, legacy: true }
  }

  const llm = lookup<LlmRecapLike>(ctx, 'llm')
  const { call, reasoningEffort } = await prepareIndependentCall(llm, route, requestedEffort, signal)
  return {
    route,
    source,
    legacy: false,
    call,
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  }
}

async function resolveAuxiliaryRoute(
  ctx: Context,
  llm: LlmRecapLike | undefined,
  auxiliaryValue: unknown,
  primaryRoute: Route,
  signal?: AbortSignal,
): Promise<{ readonly route: Route; readonly source: 'primary' | 'auxiliary' }> {
  const primary = { provider: primaryRoute.provider, model: primaryRoute.model }
  const model = getPath(auxiliaryValue, ['model'])
  const fixed = routeOf(model)
  if (fixed !== undefined) return { route: fixed, source: 'auxiliary' }
  if (model !== undefined && model !== null && model !== 'automatic') {
    logForDebugging(`recap-model: auxiliary-model.model is not a route or "automatic"; falling back to the primary model`)
    return { route: primary, source: 'primary' }
  }
  // `candidates` is not volatile in AuxiliaryModel.Config, so real
  // SettingsForms.describe() never projects it. Resolve through the public
  // service against the live catalog instead of reading settings internals.
  const service = lookup<AutomaticServiceLike>(ctx, 'auxiliaryModel')
  if (service === undefined || typeof service.previewAutomatic !== 'function') {
    logForDebugging('recap-model: auxiliaryModel.previewAutomatic is unavailable; falling back to the primary model')
    return { route: primary, source: 'primary' }
  }
  let snapshot: CatalogSnapshot | undefined
  if (llm !== undefined) {
    try {
      snapshot = await loadAutomaticCatalog(llm, {
        signal,
        onProviderFailure: (provider, error) => {
          logForDebugging(`recap-model: listModels(${provider}) failed (${errorMessage(error)})`)
        },
      })
    } catch (error) {
      if (signal?.aborted) throw error
      logForDebugging(`recap-model: automatic catalog load failed (${errorMessage(error)}); falling back to the primary model`)
    }
  }
  if (snapshot === undefined) {
    logForDebugging('recap-model: automatic catalog is unavailable; falling back to the primary model')
    return { route: primary, source: 'primary' }
  }
  const preview = readAutomaticPreview(service, snapshot, (error) => {
    logForDebugging(`recap-model: previewAutomatic failed (${errorMessage(error)})`)
  })
  if (preview === undefined) {
    logForDebugging('recap-model: automatic preview is unavailable; falling back to the primary model')
    return { route: primary, source: 'primary' }
  }
  const target = resolveAutomaticTarget(preview, primary)
  if (target.kind === 'candidate' && target.route !== undefined) {
    return { route: target.route, source: 'auxiliary' }
  }
  logForDebugging(`recap-model: automatic preview settled on ${target.kind}; using the primary model`)
  return { route: target.route ?? primary, source: 'primary' }
}

async function prepareIndependentCall(
  llm: LlmRecapLike | undefined,
  route: Route,
  explicitEffort: string | undefined,
  signal?: AbortSignal,
): Promise<{ readonly call: PreparedCall; readonly reasoningEffort?: string }> {
  if (llm === undefined) throw new Error(t('recap-llm-unavailable'))
  if (typeof llm.prepareCall === 'function') {
    const prepared = await llm.prepareCall(
      { provider: route.provider, model: route.model },
      signal,
      (controls, info) => {
        const effort = selectEffort(info?.reasoning, explicitEffort, route)
        return effort === undefined ? controls : { ...controls, reasoningEffort: effort }
      },
    )
    signal?.throwIfAborted()
    const config = asPreparedConfig(prepared?.config, route)
    if (typeof prepared?.stream !== 'function') {
      throw new Error(`recap-model: ${route.provider}/${route.model} prepareCall returned no stream`)
    }
    const stream = prepared.stream.bind(prepared)
    return {
      call: { config, stream: options => stream(options) },
      ...(typeof config.reasoningEffort === 'string' ? { reasoningEffort: config.reasoningEffort } : {}),
    }
  }

  // Old hosts without prepareCall: resolve what we can and construct the
  // minimal independent request config. No main-session sampling controls.
  let efforts: readonly Effort[] | undefined
  let metadataUnavailable = false
  if (typeof llm.resolveModelInfo === 'function') {
    try {
      const info = await llm.resolveModelInfo(route.provider, route.model, signal)
      signal?.throwIfAborted()
      efforts = normalizeReasoning(info?.reasoning)
    } catch (error) {
      if (signal?.aborted) throw error
      metadataUnavailable = true
      logForDebugging(`recap-model: resolveModelInfo(${route.provider}/${route.model}) failed (${errorMessage(error)})`)
    }
  } else {
    metadataUnavailable = true
  }
  let effort: string | undefined
  if (explicitEffort !== undefined) {
    if (efforts !== undefined) {
      if (!efforts.some(candidate => candidate.id === explicitEffort)) {
        throw unsupportedEffort(route, explicitEffort)
      }
      effort = explicitEffort
    } else if (!metadataUnavailable) {
      // The model declares no reasoning levels at all.
      throw unsupportedEffort(route, explicitEffort)
    } else {
      // No capability introspection on this host: pass the explicit value
      // through for the adapter to validate.
      effort = explicitEffort
    }
  } else {
    effort = efforts?.[0]?.id
  }
  if (typeof llm.stream !== 'function') throw new Error(t('recap-llm-unavailable'))
  const stream = llm.stream.bind(llm)
  const config = {
    provider: route.provider,
    model: route.model,
    ...(effort === undefined ? {} : { reasoningEffort: effort }),
  }
  return {
    call: { config, stream: options => stream(options) },
    ...(effort === undefined ? {} : { reasoningEffort: effort }),
  }
}

function selectEffort(reasoning: unknown, explicitEffort: string | undefined, route: Route): string | undefined {
  const efforts = normalizeReasoning(reasoning)
  if (explicitEffort !== undefined) {
    if (efforts === undefined || !efforts.some(effort => effort.id === explicitEffort)) {
      throw unsupportedEffort(route, explicitEffort)
    }
    return explicitEffort
  }
  return efforts?.[0]?.id
}

function unsupportedEffort(route: Route, effort: string): LlmError {
  return new LlmError(
    t('recap-model-effort-unsupported', { route: `${route.provider}/${route.model}`, effort }),
    'UNSUPPORTED_REASONING_EFFORT',
  )
}

function asPreparedConfig(
  raw: unknown,
  route: Route,
): Readonly<Record<string, unknown>> & { readonly provider: string; readonly model: string } {
  if (typeof raw !== 'object' || raw === null) {
    throw new Error(`recap-model: ${route.provider}/${route.model} prepareCall returned no config`)
  }
  const record = raw as Record<string, unknown>
  const provider = typeof record.provider === 'string' && record.provider !== '' ? record.provider : route.provider
  const model = typeof record.model === 'string' && record.model !== '' ? record.model : route.model
  return { ...record, provider, model }
}

function readNamespaces(settings: RecapSettingsLike | undefined): readonly { readonly ns: string; readonly value?: unknown }[] {
  if (settings === undefined) return []
  try {
    const rows = settings.describe?.({ redactSecrets: true })
    if (Array.isArray(rows)) return rows
  } catch {
    // Older settings services may not accept redactSecrets; retry plain below.
  }
  try {
    const rows = settings.describe?.()
    return Array.isArray(rows) ? rows : []
  } catch {
    return []
  }
}

function lookup<T>(ctx: Context, name: string): T | undefined {
  try {
    return (ctx as { get(key: string): unknown }).get(name) as T | undefined
  } catch {
    return undefined
  }
}
