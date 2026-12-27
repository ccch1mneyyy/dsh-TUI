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
 * - `auxiliary` uses the shared fixed route, or probes the ordered candidates
 *   for `automatic` and falls back to the primary route when none is available;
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

const AUXILIARY_NS = 'auxiliary-model'
const STANDARD_EFFORT_LADDER = ['low', 'medium', 'high', 'xhigh', 'max'] as const

type Route = { readonly provider: string; readonly model: string }
type Effort = { readonly id: string; readonly name: string }

/** Structural slice of `ctx.settings` used by recap resolution. */
export interface RecapSettingsLike {
  describe?(options?: { redactSecrets?: boolean }): readonly { readonly ns: string; readonly value?: unknown }[]
  get?(ns: string): unknown
}

interface LlmRecapLike {
  stream?(options: object): AsyncIterable<StreamChunk>
  listModels?(provider: string): Promise<readonly { id?: unknown }[]>
  isModelInCatalog?(provider: string, model: string): Promise<boolean>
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
    const resolved = await resolveAuxiliaryRoute(llm, byNs.get(AUXILIARY_NS)?.value, primaryRoute, signal)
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
  const rawCandidates = getPath(auxiliaryValue, ['candidates'])
  const candidates = Array.isArray(rawCandidates)
    ? rawCandidates.map(candidate => routeOf(candidate)).filter((candidate): candidate is Route => candidate !== undefined)
    : []
  for (const candidate of candidates) {
    signal?.throwIfAborted()
    if (await candidateAvailable(llm, candidate, signal)) return { route: candidate, source: 'auxiliary' }
  }
  logForDebugging(`recap-model: no automatic candidate is available; falling back to the primary model`)
  return { route: primary, source: 'primary' }
}

async function candidateAvailable(llm: LlmRecapLike | undefined, route: Route, signal?: AbortSignal): Promise<boolean> {
  if (llm === undefined) return false
  if (typeof llm.isModelInCatalog === 'function') {
    try {
      const available = await llm.isModelInCatalog(route.provider, route.model)
      signal?.throwIfAborted()
      return available === true
    } catch (error) {
      if (signal?.aborted) throw error
      logForDebugging(`recap-model: isModelInCatalog(${route.provider}/${route.model}) failed; probing listModels instead (${errorMessage(error)})`)
    }
  }
  if (typeof llm.listModels === 'function') {
    try {
      const models = await llm.listModels(route.provider)
      signal?.throwIfAborted()
      return Array.isArray(models) && models.some(model => model?.id === route.model)
    } catch (error) {
      if (signal?.aborted) throw error
      logForDebugging(`recap-model: listModels(${route.provider}) failed (${errorMessage(error)})`)
    }
  }
  return false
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

function normalizeReasoning(raw: unknown): readonly Effort[] | undefined {
  if (raw === true) return STANDARD_EFFORT_LADDER.map(id => ({ id, name: id }))
  if (typeof raw !== 'object' || raw === null) return undefined
  const record = raw as Record<string, unknown>
  if (!Array.isArray(record.efforts)) return STANDARD_EFFORT_LADDER.map(id => ({ id, name: id }))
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

function lookup<T>(ctx: Context, name: string): T | undefined {
  try {
    return (ctx as { get(key: string): unknown }).get(name) as T | undefined
  } catch {
    return undefined
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
