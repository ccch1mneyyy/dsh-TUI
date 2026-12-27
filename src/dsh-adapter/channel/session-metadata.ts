import type { DshBindingCapture, DshChannelBinding } from './binding.js'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type Message, type StreamChunk } from '@deepseek-ai/dsh-llm'
import type { Context } from '@deepseek-ai/cordis'
import { clearResumeTarget, forgetAgentViewSession, forgetSession, readResumeTarget, touchSession, writeResumeTarget } from '../../sessionHistory.js'
import { occupancyOf, readSessionOwners } from '../../sessionMounts.js'
import { t } from '../../i18n.js'
import { appendSessionTitle, deleteSessionLog, userTitleData } from '../compat/index.js'
import { snapshotLiveSessionEvents } from '../compat/liveSession.js'
import { collectRecentActivity, parseRecapResponse, RECAP_RECENT_CHARS, wrapRecapPrompt } from '../recap.js'
import { listSummaries, locateSession, previewSession, type SessionSource, type SessionSummary } from '../sessions/index.js'
import { openStepToolCallIds, runAsSideBranch, runSideQuestion, splitUnresolvedToolCalls, wrapSideQuestion, type InitiatorScope } from '../sideQuestion.js'
import { beginListingSnapshot, readListingSnapshot } from '../sessions/snapshot.js'
import type { ChannelOwner } from './owner.js'
import { createSessionListing } from './session-listing.js'
import { resolveRecapModel, type RecapSettingsLike } from './recap-model.js'
import type { CredentialStatus, SideQuestionLlm } from './types.js'
import { isUserInvocable } from '@deepseek-ai/dsh-skill'

export { resolveRecapModel } from './recap-model.js'
export type { ResolvedRecapModel, RecapSettingsLike } from './recap-model.js'

// These tool-less requests never enter the session log. Give each producer
// its own source kind, as required by 0.1.7 (the old catch-all was removed).
// 0.4.0 moved the extensible LLM maps onto the type-only subpath; both lines
// export `MessageSourceMap` there, and merging on the root would also pull
// host-only declarations into browser programs.
import type {} from '@deepseek-ai/dsh-llm/types'

declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    'dsh-tui-btw': { kind: 'dsh-tui-btw' }
    'dsh-tui-recap': { kind: 'dsh-tui-recap' }
  }
}

const PREVIEW_ENTRIES = 8

/** The host `workspaceRegistry.deleteSession` seam (0.4.0+). */
interface SessionDeleteWorkspaceRegistry {
  deleteSession?(sessionId: string): Promise<readonly unknown[]>
}

const errorNameOf = (error: unknown): string | undefined => {
  if (typeof error !== 'object' || error === null) return undefined
  const name = (error as { name?: unknown }).name
  return typeof name === 'string' ? name : undefined
}

const errorMessageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)

type Capture = DshBindingCapture
type Binding = Pick<DshChannelBinding, 'agent' | 'capture' | 'isCurrent'>

/** Session-scoped metadata, persistence queries, and tool-less LLM reads. */
export function createSessionMetadataActions(ctx: Context, deps: {
  owner: Pick<ChannelOwner, 'current' | 'signal' | 'own'>
  binding: Binding
  provider(): string
  model(): string
  /** The browser's current workspace, prioritized during a cold listing. */
  cwd?(): string
  emit(): void
  sessionTitle(): string
  setSessionTitle(title: string): void
  setSessionColor(color: string): void
  /** Settings namespace holding `dsh-tui.recap.*` (defaults to `dsh-tui`). */
  settingsNamespace?: string
  /** TUI settings composite; absent falls back to `ctx.get('settings')`. */
  settingsService?: unknown
  /** Channel notification sink for explicit deletion failures. */
  notify?(text: string, options?: { color?: 'success' | 'error' | 'warning'; timeoutMs?: number }): unknown
  forgetAgentView(sessionId: string): void
  setPersistedSessions(rows: readonly SessionSummary[]): void
  skillRegistryFor(agent: Agent): { snapshot(options: { scope: Agent; cwd: string }): Promise<{ skills: readonly { name: string; description: string; source: string; invocation: unknown }[]; complete: boolean }> } | undefined
  skillViewOptions(agent: Agent): { scope: Agent; cwd: string }
}) {
  const current = (capture: Capture): boolean => deps.owner.current() && deps.binding.isCurrent(capture)
  const persistence = (): SessionSource | undefined => ctx.get('sessionPersistence') as SessionSource | undefined
  const withOwnerSignal = (signal?: AbortSignal): AbortSignal =>
    signal === undefined ? deps.owner.signal : AbortSignal.any([signal, deps.owner.signal])

  // The public registry-global getter is independent of workspace sessionIds:
  // archived sessions deliberately retain their workspace accounting slot.
  const archiveProjection = (): ((row: SessionSummary) => SessionSummary) => {
    const registry = ctx.get('workspaceRegistry') as { readonly archivedSessionIds?: readonly string[] } | undefined
    // Older hosts lack this capability. A present getter that throws must
    // reject the listing rather than masquerading as an empty archive set.
    const archived = new Set(registry?.archivedSessionIds ?? [])
    return row => ({ ...row, archived: archived.has(row.id) })
  }

  let lastListing: { source: SessionSource | symbol; rows: readonly SessionSummary[] } | undefined
  const remember = (source: SessionSource, rows: readonly SessionSummary[]): void => {
    lastListing = { source: source.identity ?? source, rows }
  }
  const cachedSessions = (): readonly SessionSummary[] | undefined => {
    const source = persistence()
    if (source === undefined) return undefined
    // Providers without a durable scope still keep same-instance reopen fast.
    // A replaced service never inherits this in-memory view.
    const rows = lastListing?.source === (source.identity ?? source)
      ? lastListing.rows
      : readListingSnapshot(source)
    return rows?.map(archiveProjection())
  }
  /** Deletion ids already cleaned by this Channel (bounded dedupe ledger). */
  const cleanedDeletionIds = new Set<string>()
  const listing = createSessionListing({
    owner: deps.owner,
    retryInvalidated: true,
    capture: () => {
      const capture = deps.binding.capture()
      const source = persistence()
      const identity = source?.identity
      const cwd = deps.cwd?.()
      return () => {
        const liveSource = persistence()
        // Legacy hosts may return a new service wrapper on every lookup;
        // only the provider's explicit identity is stable across proxies.
        return current(capture) && (liveSource !== undefined) === (source !== undefined)
          && liveSource?.identity === identity && deps.cwd?.() === cwd
      }
    },
    async read(listingCurrent, onEnriched, onPartial) {
      const source = persistence()
      if (!source) {
        if (listingCurrent()) deps.setPersistedSessions([])
        return []
      }
      const projectArchive = archiveProjection()
      const project = (rows: readonly SessionSummary[]): readonly SessionSummary[] =>
        rows.filter(row => !cleanedDeletionIds.has(row.id)).map(projectArchive)
      let summaries: readonly SessionSummary[] = []
      summaries = await listSummaries(source, deps.owner.signal, enriched => {
        if (!listingCurrent() || cleanedDeletionIds.has(enriched.id)) return
        enriched = projectArchive(enriched)
        summaries = summaries.map(row => row.id === enriched.id ? enriched : row)
        remember(source, summaries)
        deps.setPersistedSessions(summaries)
        onEnriched(enriched)
      }, rows => {
        if (listingCurrent()) onPartial(project(rows))
      }, deps.cwd?.())
      if (!listingCurrent()) return []
      const rawCount = summaries.length
      summaries = project(summaries)
      remember(source, summaries)
      deps.setPersistedSessions(summaries)
      // listSummaries saved the raw enumeration snapshot before returning;
      // filtering a deleted id here must replace that snapshot too.
      if (summaries.length !== rawCount) beginListingSnapshot(source)(summaries)
      return summaries
    },
  })
  const saveMutation = (rows: readonly SessionSummary[] | undefined): void => {
    listing.invalidate()
    const source = persistence()
    if (source === undefined) return
    // Revoke a pending scan's disk write even before any complete cache exists.
    const save = beginListingSnapshot(source)
    if (rows === undefined) return
    remember(source, rows)
    save(rows)
  }

  /** Drop every local trace of Sessions the host confirmed deleted (root and
   *  every cascade-deleted descendant): listing cache, MRU, agent-view ledger
   *  and the launcher resume target. Runs once per deletion, after success. */
  const cleanupDeletedSessions = (deletedIds: readonly string[]): void => {
    const fresh = deletedIds.filter(id => !cleanedDeletionIds.has(id))
    if (fresh.length === 0) return
    for (const id of fresh) {
      cleanedDeletionIds.add(id)
      // A Channel can delete many sessions over its life; keep the dedupe
      // ledger bounded (host events arrive immediately after our own success).
      if (cleanedDeletionIds.size > 128) {
        const oldest = cleanedDeletionIds.values().next().value
        if (oldest !== undefined) cleanedDeletionIds.delete(oldest)
      }
    }
    const deleted = new Set(fresh)
    if (deps.owner.current()) {
      saveMutation(cachedSessions()?.filter(row => !deleted.has(row.id)))
    } else {
      // A dead Channel must not reuse its private stale listing or the old
      // context's archive projection. Update only the shared disk snapshot,
      // and only when it still names a deleted id, so a newer Channel's
      // snapshot generation is never advanced needlessly.
      const source = persistence()
      if (source !== undefined) {
        const snapshot = readListingSnapshot(source)
        if (snapshot !== undefined && snapshot.some(row => deleted.has(row.id))) {
          beginListingSnapshot(source)(snapshot.filter(row => !deleted.has(row.id)))
        }
      }
    }
    const resumeTarget = readResumeTarget()
    if (resumeTarget !== undefined && deleted.has(resumeTarget)) clearResumeTarget()
    for (const id of fresh) {
      forgetSession(id)
      // The disk ledger is global and idempotent; only the live Channel's
      // in-memory folds/notify callback depends on owner lifetime.
      forgetAgentViewSession(id)
      if (deps.owner.current()) deps.forgetAgentView(id)
    }
  }

  /** Host-announced permanent deletions (0.4.0+): also clean sessions deleted
   *  by another surface, and the subset already gone after a partial failure. */
  const onDeleted = (ctx as {
    on?: (event: never, listener: (request: unknown) => void) => () => void
  }).on
  if (typeof onDeleted === 'function') {
    deps.owner.own(onDeleted.call(ctx, 'workspace/session-deleted' as never, request => {
      if (!deps.owner.current()) return
      if (typeof request !== 'object' || request === null) return
      const ids = (request as { readonly sessionIds?: unknown }).sessionIds
      if (!Array.isArray(ids)) return
      cleanupDeletedSessions(ids.filter((id): id is string => typeof id === 'string' && id !== ''))
    }))
  }

  /** Turn a host deletion refusal into an explicit, localized failure report. */
  const reportDeleteFailure = (sessionId: string, error: unknown, onError?: (message: string) => void): void => {
    let message: string
    switch (errorNameOf(error)) {
      case 'SessionAlreadyOwnedError': {
        const occupancy = occupancyOf(sessionId, readSessionOwners())
        message = occupancy.kind === 'occupied'
          ? t('session-delete-occupied', { pid: occupancy.pid })
          : t('session-delete-owned')
        break
      }
      case 'WorkspaceSessionDeleteOriginError':
        message = t('session-delete-origin')
        break
      case 'WorkspaceSessionReleaseTimeoutError':
        message = t('session-delete-release-timeout')
        break
      case 'WorkspaceSessionDeleteUnsupportedError':
        message = t('session-delete-unsupported')
        break
      case 'WorkspaceUnknownSessionError':
        message = t('session-delete-unknown')
        break
      default:
        message = t('session-delete-failed', { err: errorMessageOf(error) })
        break
    }
    if (onError !== undefined) onError(message)
    else deps.notify?.(message, { color: 'error', timeoutMs: 8000 })
  }

  const preview = async (sessionId: string) => {
    const capture = deps.binding.capture()
    const source = persistence()
    if (!source) return []
    const path = await locateSession(source, sessionId)
    if (!current(capture) || path === undefined) return []
    const entries = await previewSession(path, PREVIEW_ENTRIES)
    return current(capture) ? entries : []
  }

  const listSkills = async () => {
    const capture = deps.binding.capture()
    const target = capture.agent
    const registry = deps.skillRegistryFor(target)
    if (!registry) return []
    try {
      const observation = await registry.snapshot(deps.skillViewOptions(target))
      if (!current(capture) || !observation.complete) return undefined
      return observation.skills.map(skill => ({
        name: skill.name,
        description: skill.description,
        userInvocable: isUserInvocable(skill as Parameters<typeof isUserInvocable>[0]),
        source: skill.source,
      }))
    } catch {
      return current(capture) ? undefined : []
    }
  }

  const describeCredential = async (ref: string): Promise<CredentialStatus | undefined> => {
    const capture = deps.binding.capture()
    const credentials = ctx.get('credentials') as { describe(ref: string): Promise<CredentialStatus> } | undefined
    if (!credentials) return undefined
    try {
      const result = await credentials.describe(ref)
      return current(capture) ? result : undefined
    } catch (error) {      // `undefined` means the optional service is absent. Keep a live
      // credential service's read failure observable; only suppress it once
      // this Channel binding has been replaced or disposed.
      if (!current(capture)) return undefined
      throw error
    }
  }

  /**
   * Recaps omit conversation history but borrow its effective system text.
   * Derivation applies surface replacements and empty prompt tombstones;
   * scanning the event log would revive superseded instructions.
   */
  const currentSystemText = (capture: Capture): string | undefined => {
    try {
      const system = capture.agent.session.deriveMessages().findLast(message => message.role === 'system')
      const text = system?.content.map(block => block.type === 'text' ? block.text : '').join('') ?? ''
      return text === '' ? undefined : text
    } catch {
      // A session without derived history has no surface prompt to lend.
    }
    return undefined
  }

  const llmRequest = (capture: Capture, messages: Message[], includesHistory: boolean, signal?: AbortSignal): Record<string, unknown> => {
    const header = capture.agent.session.requestHeader()
    const config = header?.config
    // Pre-V3 headers carried the system prompt inline; V3 moved it to
    // `system/message` surface nodes (see currentSystemText).
    const legacySystem = (header as { system?: unknown } | undefined)?.system
    const system = messages.some(message => message.role === 'system')
      ? undefined
      : typeof legacySystem === 'string' ? legacySystem : includesHistory ? undefined : currentSystemText(capture)
    return {
      provider: config?.provider ?? deps.provider(),
      model: config?.model ?? deps.model(),
      messages,
      ...(system !== undefined && { system }),
      ...(config?.reasoningEffort !== undefined && { reasoningEffort: config.reasoningEffort }),
      ...(config?.temperature !== undefined && { temperature: config.temperature }),
      ...(config?.maxTokens !== undefined && { maxTokens: config.maxTokens }),
      ...(config?.stop !== undefined && { stop: [...config.stop] }),
      sessionId: capture.agent.session.id,
      ...(signal && { signal }),
    }
  }

  const sideQuestion = async (question: string, options?: { signal?: AbortSignal; onText?: (delta: string) => void }) => {
    const capture = deps.binding.capture()
    const llm = ctx.get('llm') as SideQuestionLlm | undefined
    if (!llm) return { answer: null, error: t('btw-llm-unavailable') }
    const signal = withOwnerSignal(options?.signal)
    // /btw can land mid-step; see splitUnresolvedToolCalls.
    const running = openStepToolCallIds(snapshotLiveSessionEvents(capture.agent.session))
    const history = splitUnresolvedToolCalls(capture.agent.session.deriveMessages(), running)
    const agents = ctx.get('agents') as Partial<InitiatorScope> | undefined
    const outcome = await runAsSideBranch(agents, capture.agent, () => runSideQuestion({
      stream: llm.stream.bind(llm),
      options: llmRequest(capture, [
        ...history.messages,
        createUserMessage({ content: [{ type: 'text', text: wrapSideQuestion(question, history.pending) }], source: { kind: 'dsh-tui-btw' } }),
      ], true, signal),
      // Do not let an old session append streamed UI facts after a switch.
      onText: delta => { if (current(capture) && !options?.signal?.aborted) options?.onText?.(delta) },
      signal,
    }))
    return current(capture) ? outcome : { answer: null }
  }

  const recapRecent = async (options?: { signal?: AbortSignal; onText?: (delta: string) => void }) => {
    const capture = deps.binding.capture()
    const llm = ctx.get('llm') as Partial<SideQuestionLlm> | undefined
    // Optional host services can be partially mounted while startup is still
    // composing. A present service without its streaming capability is just
    // as unavailable as an absent service; do not throw from an auto recap.
    if (typeof llm?.stream !== 'function') return { summary: null, error: t('recap-llm-unavailable') }
    const activity = collectRecentActivity(snapshotLiveSessionEvents(capture.agent.session), RECAP_RECENT_CHARS)
    if (activity === '') return { summary: null, error: t('recap-no-activity') }
    const signal = withOwnerSignal(options?.signal)
    const header = capture.agent.session.requestHeader()
    const primaryConfig = header?.config
    const primaryRoute = {
      provider: primaryConfig?.provider ?? deps.provider(),
      model: primaryConfig?.model ?? deps.model(),
    }
    let model: Awaited<ReturnType<typeof resolveRecapModel>>
    try {
      model = await resolveRecapModel(
        ctx,
        deps.settingsService as RecapSettingsLike | undefined,
        deps.settingsNamespace ?? 'dsh-tui',
        primaryRoute,
        signal,
      )
    } catch (error) {
      if (signal.aborted || !current(capture)) return { summary: null }
      return { summary: null, error: error instanceof Error ? error.message : String(error) }
    }
    if (!current(capture)) return { summary: null }
    const message = createUserMessage({
      content: [{ type: 'text', text: wrapRecapPrompt(activity) }],
      source: { kind: 'dsh-tui-recap' },
    })
    let stream: (options: object) => AsyncIterable<StreamChunk>
    let requestOptions: object
    if (model.legacy) {
      stream = llm.stream.bind(llm)
      requestOptions = llmRequest(capture, [message], false, signal)
    } else {
      const prepared = model.call
      if (prepared === undefined) return { summary: null, error: t('recap-llm-unavailable') }
      stream = options => prepared.stream(options)
      // Independent recap calls borrow only the main session's system text,
      // session id and signal — never its sampling controls or effort.
      const legacySystem = (header as { system?: unknown } | undefined)?.system
      const system = typeof legacySystem === 'string' ? legacySystem : currentSystemText(capture)
      requestOptions = {
        ...prepared.config,
        messages: [message],
        ...(system !== undefined ? { system } : {}),
        sessionId: capture.agent.session.id,
        signal,
      }
    }
    const outcome = await runSideQuestion({
      stream,
      options: requestOptions,
      onText: delta => { if (current(capture) && !options?.signal?.aborted) options?.onText?.(delta) },
      signal,
    })
    if (!current(capture) || outcome.answer === null) return { summary: null, ...(current(capture) ? { error: outcome.error } : {}) }
    const parsed = parseRecapResponse(outcome.answer)
    return parsed.title === undefined ? { summary: parsed.summary } : { summary: parsed.summary, title: parsed.title }
  }

  const renameSession = (title: string): void => {
    const capture = deps.binding.capture()
    if (!current(capture)) return
    // Live rename: the same strict-reader-required payload the offline append
    // writes — a `{ title }`-only event made the log unopenable (issue #1006).
    capture.agent.session.append('session/title', userTitleData(title))
    saveMutation(cachedSessions()?.map(row => row.id === capture.agent.session.id ? { ...row, title: { text: title, source: 'renamed' } } : row))
    deps.setSessionTitle(title)
    deps.emit()
  }
  const setSessionColor = (color: string): void => {
    const capture = deps.binding.capture()
    if (!current(capture)) return
    ;(capture.agent.session as unknown as { append(type: string, data: Record<string, unknown>): unknown })
      .append('session/color', { color })
    deps.setSessionColor(color)
    deps.emit()
  }
  const deleteSession = async (sessionId: string, options?: { onError?: (message: string) => void }): Promise<boolean> => {
    const onError = options?.onError
    const capture = deps.binding.capture()
    if (sessionId === capture.agent.session.id || !current(capture)) return false
    // Another TUI terminal holding the Session will also refuse the host's
    // write lock; fail fast with its pid and leave local state untouched.
    const occupancy = occupancyOf(sessionId, readSessionOwners())
    if (occupancy.kind === 'occupied') {
      const message = t('session-delete-occupied', { pid: occupancy.pid })
      if (onError !== undefined) onError(message)
      else deps.notify?.(message, { color: 'error', timeoutMs: 8000 })
      return false
    }
    const registry = ctx.get('workspaceRegistry') as SessionDeleteWorkspaceRegistry | undefined
    if (typeof registry?.deleteSession === 'function') {
      let deleted: readonly unknown[]
      try {
        deleted = await registry.deleteSession(sessionId)
      } catch (error) {
        if (deps.owner.current()) reportDeleteFailure(sessionId, error, onError)
        return false
      }
      // The host returns every cascaded member (root first); clean them all.
      const returned = Array.isArray(deleted)
        ? deleted.filter((id): id is string => typeof id === 'string' && id !== '')
        : []
      const deletedIds = [...new Set([sessionId, ...returned])]
      cleanupDeletedSessions(deletedIds)
      return true
    }
    // ≤0.3.0 / no workspace registry: keep the local log-directory fallback.
    if (deleteSessionLog(sessionId) !== 'deleted' || !current(capture)) return false
    cleanupDeletedSessions([sessionId])
    return true
  }
  const renameSessionTo = async (sessionId: string, title: string): Promise<boolean> => {
    const capture = deps.binding.capture()
    if (!current(capture)) return false
    if (sessionId === capture.agent.session.id) { renameSession(title); return true }
    if (appendSessionTitle(sessionId, title) !== 'appended' || !current(capture)) return false
    saveMutation(cachedSessions()?.map(row => row.id === sessionId ? { ...row, title: { text: title, source: 'renamed' } } : row))
    touchSession(sessionId)
    return true
  }

  return {
    cachedSessions, listSessions: listing.listSessions, previewSession: preview, listSkills, describeCredential,
    sideQuestion, recapRecent, setResumeTarget: writeResumeTarget,
    renameSession, setSessionColor, deleteSession, renameSessionTo,
  }
}
