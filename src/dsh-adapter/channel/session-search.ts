/**
 * DSH `ctx.sessionSearch` bridge for the session manager's workspace search.
 *
 * `@deepseek-ai/dsh-session-search` is an optional 0.4.0+ host service, so it
 * is shape-probed through `ctx.get('sessionSearch')` instead of becoming a
 * package dependency. Every request is workspace-scoped: the scope is always
 * `{ kind: 'workspace', paths }`, and an empty path list returns an empty
 * result instead of letting the provider fall back to its global default.
 * Provider failures become controlled result text rather than uncaught
 * rejections; snippets are sanitized before they leave this boundary. Done
 * frames expose their coverage `progress` state so the UI can retry only while
 * the host reports `indexing`; archived/subagent rows are excluded before
 * ranking where the host contract allows it, so they do not consume the
 * visible result quota.
 */
import type { Context } from '@deepseek-ai/cordis'
import { t } from '../../i18n.js'
import { sanitizeHighlightedSnippet } from '../../channel/sanitize.js'
import type {
  SessionContentField,
  SessionContentHit,
  SessionContentSearchProgress,
  SessionContentSearchQuery,
  SessionContentSearchResult,
} from '../../adapter/ports/channel-session.js'
import type { ChannelOwner } from './owner.js'

/** Every semantic field the TUI asks the host to search, in display order. */
export const SESSION_CONTENT_SEARCH_FIELDS: readonly SessionContentField[] = Object.freeze([
  'title',
  'prompt',
  'response',
  'thinking',
  'tool-call',
  'tool-result',
])

const FIELD_SET: ReadonlySet<string> = new Set(SESSION_CONTENT_SEARCH_FIELDS)

/** Product result cap, matching the official Web initial search window. */
export const SESSION_CONTENT_SEARCH_LIMIT = 20

/**
 * DSH's closed `SessionOrigin` union, minus subagent children. The session
 * list hides subagents but keeps root, rewind-fork, and side sessions, so the
 * provider can drop subagents before ranking without hiding listable rows.
 */
const SESSION_CONTENT_SEARCH_ORIGINS = Object.freeze([null, 'rewind', 'side'] as const)

interface ProviderHighlight {
  readonly start: number
  readonly end: number
}

interface ProviderMatch {
  readonly field?: unknown
  readonly snippet?: unknown
  readonly highlights?: unknown
}

interface ProviderHit {
  readonly sessionId?: unknown
  readonly title?: unknown
  readonly cwd?: unknown
  readonly createdAt?: unknown
  readonly match?: ProviderMatch | null
}

interface ProviderFrame {
  readonly type?: unknown
  readonly items?: unknown
  readonly hasMore?: unknown
  readonly complete?: unknown
  readonly progress?: unknown
}

interface ProviderCapabilities {
  readonly enabled?: unknown
  readonly maxLimit?: unknown
}

interface SessionSearchQueryLike {
  readonly query: string
  readonly scope: { readonly kind: 'workspace'; readonly paths: readonly string[] }
  readonly fields: readonly SessionContentField[]
  readonly limit: number
  readonly origins: readonly (string | null)[]
  readonly excludeSessionIds?: readonly string[]
}

interface SessionSearchOptionsLike {
  readonly signal?: AbortSignal
  readonly preferContentExcerpt?: boolean
  readonly continuation?: boolean
}

interface SessionSearchServiceLike {
  capabilities(): ProviderCapabilities
  stream(
    query: SessionSearchQueryLike,
    options?: SessionSearchOptionsLike,
  ): AsyncIterable<ProviderFrame>
}

interface ResolvedSearchService {
  readonly service: SessionSearchServiceLike
  readonly maxLimit: number
}

/** Live bridge for one channel: availability at attach plus the search call. */
export interface SessionContentSearchBridge {
  /** True when a usable `sessionSearch` service was mounted and enabled. */
  readonly available: boolean
  /**
   * Run one workspace-scoped search, streaming sanitized hits through
   * `onBatch`. Never rejects for expected host failures. The returned result
   * omits `error` when the search completed or was cancelled by the caller or
   * channel lifetime.
   */
  search(
    query: SessionContentSearchQuery,
    onBatch: (hits: readonly SessionContentHit[]) => void,
    signal?: AbortSignal,
  ): Promise<SessionContentSearchResult>
}

/** Resolve and validate the optional host service; absent/disabled/partial is unavailable. */
function resolveService(ctx: Context): ResolvedSearchService | undefined {
  let candidate: unknown
  try {
    candidate = ctx.get('sessionSearch')
  } catch {
    return undefined
  }
  if (candidate === null || (typeof candidate !== 'object' && typeof candidate !== 'function')) return undefined
  const service = candidate as Partial<SessionSearchServiceLike>
  if (typeof service.capabilities !== 'function' || typeof service.stream !== 'function') return undefined
  try {
    const capabilities = service.capabilities()
    if (capabilities === null || typeof capabilities !== 'object' || capabilities.enabled !== true) return undefined
    const maxLimit = typeof capabilities.maxLimit === 'number' && Number.isFinite(capabilities.maxLimit) && capabilities.maxLimit >= 1
      ? Math.floor(capabilities.maxLimit)
      : SESSION_CONTENT_SEARCH_LIMIT
    return { service: service as SessionSearchServiceLike, maxLimit }
  } catch {
    return undefined
  }
}

/**
 * Whether the current context exposes an enabled session-search provider.
 * @param ctx - Plugin context; `ctx.get` is safe when no service is mounted.
 * @returns True only for an enabled provider with `capabilities` and `stream`.
 */
export function sessionContentSearchAvailable(ctx: Context): boolean {
  return resolveService(ctx) !== undefined
}

function errorCode(error: unknown): string | undefined {
  if (error === null || typeof error !== 'object') return undefined
  const code = (error as { readonly code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}

function errorDetail(error: unknown): string {
  if (error instanceof Error && error.message !== '') return error.message
  if (error !== null && typeof error === 'object') {
    const message = (error as { readonly message?: unknown }).message
    if (typeof message === 'string' && message !== '') return message
  }
  const code = errorCode(error)
  if (code !== undefined) return code
  return String(error)
}

function isAbort(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true
  if (errorCode(error) === 'SESSION_SEARCH_ABORTED') return true
  return error instanceof Error && error.name === 'AbortError'
}

function failureResult(error: unknown): SessionContentSearchResult {
  const code = errorCode(error)
  if (
    code === 'SESSION_SEARCH_DISABLED'
    || code === 'SESSION_SEARCH_CLOSED'
    || code === 'SESSION_SEARCH_SOURCE_UNAVAILABLE'
  ) {
    return { complete: false, hasMore: false, error: t('session-search-unavailable') }
  }
  return { complete: false, hasMore: false, error: t('session-search-failed', { err: errorDetail(error) }) }
}

function normalizeHighlights(value: unknown): readonly ProviderHighlight[] {
  if (!Array.isArray(value)) return []
  const highlights: ProviderHighlight[] = []
  for (const entry of value) {
    if (entry === null || typeof entry !== 'object') continue
    const start = (entry as { readonly start?: unknown }).start
    const end = (entry as { readonly end?: unknown }).end
    if (typeof start !== 'number' || !Number.isFinite(start)) continue
    if (typeof end !== 'number' || !Number.isFinite(end)) continue
    highlights.push({ start, end })
  }
  return highlights
}

function normalizeHit(raw: unknown): SessionContentHit | undefined {
  if (raw === null || typeof raw !== 'object') return undefined
  const hit = raw as ProviderHit
  if (typeof hit.sessionId !== 'string' || hit.sessionId === '') return undefined
  const match = hit.match
  if (match === null || typeof match !== 'object') return undefined
  if (typeof match.field !== 'string' || !FIELD_SET.has(match.field)) return undefined
  if (typeof match.snippet !== 'string') return undefined
  const sanitized = sanitizeHighlightedSnippet(match.snippet, normalizeHighlights(match.highlights))
  return {
    sessionId: hit.sessionId,
    ...(typeof hit.title === 'string' ? { title: hit.title } : {}),
    ...(typeof hit.cwd === 'string' ? { cwd: hit.cwd } : {}),
    createdAt: typeof hit.createdAt === 'number' && Number.isFinite(hit.createdAt) ? hit.createdAt : 0,
    match: {
      field: match.field as SessionContentField,
      snippet: sanitized.text,
      highlights: sanitized.highlights,
    },
  }
}

function normalizeProgress(value: unknown): SessionContentSearchProgress | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const state = (value as { readonly state?: unknown }).state
  if (state !== 'indexing' && state !== 'settled' && state !== 'failed') return undefined
  const rawCounts = (value as { readonly counts?: unknown }).counts
  let counts: { readonly indexed: number; readonly total: number } | undefined
  if (rawCounts !== null && typeof rawCounts === 'object') {
    const indexed = (rawCounts as { readonly indexed?: unknown }).indexed
    const total = (rawCounts as { readonly total?: unknown }).total
    if (typeof indexed === 'number' && Number.isFinite(indexed) && typeof total === 'number' && Number.isFinite(total)) {
      counts = { indexed, total }
    }
  }
  return { state, ...(counts === undefined ? {} : { counts }) }
}

/**
 * Archived sessions are excluded from the sidebar but still indexed; exclude
 * them provider-side (like the official Web list) so they never consume the
 * visible result limit. A missing or failing registry degrades to no extra
 * ids; the UI still filters its own visible rows.
 */
function archivedSessionIds(ctx: Context): readonly string[] {
  try {
    const registry = ctx.get('workspaceRegistry') as { readonly archivedSessionIds?: unknown } | undefined
    const ids = registry?.archivedSessionIds
    if (!Array.isArray(ids)) return []
    return ids.filter((id): id is string => typeof id === 'string' && id.length > 0)
  } catch {
    return []
  }
}

/**
 * Create the session-content search bridge for one channel lifetime.
 * @param ctx - Plugin context used to probe the optional host service.
 * @param owner - Channel lifetime; its signal is linked with caller aborts.
 * @returns Availability snapshot and the controlled search method.
 */
export function createSessionContentSearch(
  ctx: Context,
  owner: Pick<ChannelOwner, 'current' | 'signal'>,
): SessionContentSearchBridge {
  const available = resolveService(ctx) !== undefined

  const search = async (
    query: SessionContentSearchQuery,
    onBatch: (hits: readonly SessionContentHit[]) => void,
    callerSignal?: AbortSignal,
  ): Promise<SessionContentSearchResult> => {
    // Workspace scope is mandatory here: an empty list matches nothing and
    // must never widen into a global query.
    const workspacePaths = query.workspacePaths.filter(path => typeof path === 'string' && path.length > 0)
    if (workspacePaths.length === 0) return { complete: true, hasMore: false }
    const text = query.query.trim()
    if (text === '') return { complete: true, hasMore: false }
    if (!owner.current()) return { complete: false, hasMore: false }

    const signal = callerSignal === undefined ? owner.signal : AbortSignal.any([callerSignal, owner.signal])
    if (signal.aborted) return { complete: false, hasMore: false }
    const resolved = resolveService(ctx)
    if (resolved === undefined) {
      return { complete: false, hasMore: false, error: t('session-search-unavailable') }
    }
    const excluded = [...new Set([
      ...(query.excludeSessionIds ?? []).filter(id => typeof id === 'string' && id.length > 0),
      ...archivedSessionIds(ctx),
    ])]

    try {
      let complete = false
      let hasMore = false
      let sawDone = false
      let progress: SessionContentSearchProgress | undefined
      const stream = resolved.service.stream({
        query: text,
        scope: { kind: 'workspace', paths: workspacePaths },
        fields: SESSION_CONTENT_SEARCH_FIELDS,
        limit: Math.min(SESSION_CONTENT_SEARCH_LIMIT, resolved.maxLimit),
        origins: SESSION_CONTENT_SEARCH_ORIGINS,
        ...(excluded.length === 0 ? {} : { excludeSessionIds: excluded }),
      }, {
        signal,
        preferContentExcerpt: true,
        ...(query.continuation === true ? { continuation: true } : {}),
      })
      for await (const frame of stream) {
        if (signal.aborted || !owner.current()) return { complete: false, hasMore: false }
        if (frame === null || typeof frame !== 'object') continue
        if (frame.type === 'matches') {
          if (!Array.isArray(frame.items)) continue
          const batch: SessionContentHit[] = []
          for (const item of frame.items) {
            const hit = normalizeHit(item)
            if (hit !== undefined) batch.push(hit)
          }
          if (batch.length > 0) onBatch(batch)
          continue
        }
        if (frame.type === 'done') {
          complete = frame.complete === true
          hasMore = frame.hasMore === true
          progress = normalizeProgress(frame.progress)
          sawDone = true
          break
        }
      }
      // A provider may observe the abort and simply return without a done
      // frame; that is cancellation, not an incomplete/failed response.
      if (signal.aborted || !owner.current()) return { complete: false, hasMore: false }
      if (!sawDone) {
        return { complete: false, hasMore: false, error: t('session-search-failed-generic') }
      }
      if (progress?.state === 'failed') {
        return { complete, hasMore, progress, error: t('session-search-index-failed') }
      }
      return { complete, hasMore, ...(progress === undefined ? {} : { progress }) }
    } catch (error) {
      if (isAbort(error, signal)) return { complete: false, hasMore: false }
      return failureResult(error)
    }
  }

  return { available, search }
}
