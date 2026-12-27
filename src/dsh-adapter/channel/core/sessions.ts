/**
 * Session lifecycle actions the core serves for a session no extension
 * claims: the session browser's catalog (listing, preview, rename, delete,
 * the launcher's last-session marker), `/resume`, `/fork` and the double-Esc
 * rewind. They are backed by the backend's offline `SessionCatalog`, its
 * `openSession` and the bound session's `fork` / `rewind` capabilities. A
 * missing backing is an explicit `capability-unavailable-backend`, never a
 * silent no-op.
 *
 * Within one backend per process: the catalog lists the bound backend's
 * sessions and a resume opens one of them; switching backends inside one
 * running TUI is not offered (a launch-time choice, `--backend`).
 */
import type { SessionCatalog } from '../../../agent/backend.js'
import { formatSessionRef } from '../../../agent/refs.js'
import type { AgentSession } from '../../../agent/session.js'
import { t, type I18nKey } from '../../../i18n.js'
import { WORKING_GATE_NOTICES } from '../../../commands.js'
import { occupancyOf, readSessionOwners } from '../../../sessionMounts.js'
import { beginListingSnapshot, readListingSnapshot } from '../../../sessions/listSnapshot.js'
import type { ChannelActionDelegates } from '../action-readiness.js'
import type { ChannelOwner } from '../owner.js'
import { createSessionListing } from '../session-listing.js'
import type { ChannelLaunchOptions } from '../state.js'
import type { PreviewEntry, SessionSummary, TuiRewindMode } from '../../../adapter/ports/channel-session.js'
import type { ChannelState, ChatRow, ResumeResult } from '../types.js'

/** Preview text of a dry-run file restore (`3 files · +10 −2`). */
function filesSummary(preview: { readonly filesChanged: readonly string[]; readonly insertions?: number; readonly deletions?: number }): string {
  const parts = [t('rewind-files-count', { n: preview.filesChanged.length })]
  if (preview.insertions !== undefined || preview.deletions !== undefined) parts.push(`+${preview.insertions ?? 0} −${preview.deletions ?? 0}`)
  return parts.join(' · ')
}

const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error)

export function createCoreSessionActions(deps: {
  owner: Pick<ChannelOwner, 'current' | 'own'>
  session(): AgentSession
  state: () => ChannelState
  notify: ChannelState['notify']
  unavailable(name: string): void
  catalog: SessionCatalog | undefined
  prefs: ChannelLaunchOptions['sessionPrefs']
  resumeCommand: ChannelLaunchOptions['resumeCommand']
  /** The core `/resume` transaction (session-switch.ts). */
  resume(sessionId: string, kind: 'resume' | 'rewind'): Promise<ResumeResult>
  /** Whether `/resume` is offered (the backend's `open` and catalog). */
  canOpen: boolean
}) {
  const { notify, unavailable } = deps
  const caps = (): AgentSession['capabilities'] => deps.session().capabilities
  /** The last successful listing (the browser's first paint; may be stale). */
  let cached: readonly SessionSummary[] | undefined
  let cachedSource: string | SessionCatalog | undefined
  const cachedSessions = (): readonly SessionSummary[] | undefined => {
    const catalog = deps.catalog
    if (catalog === undefined) return undefined
    const key = catalog.snapshotKey?.()
    if (cachedSource === (key ?? catalog)) return cached
    return key === undefined ? undefined : readListingSnapshot(key)
  }
  const remember = (rows: readonly SessionSummary[]): void => {
    cached = rows
    cachedSource = deps.catalog?.snapshotKey?.() ?? deps.catalog
  }
  const saveMutation = (rows: readonly SessionSummary[] | undefined): void => {
    listing.invalidate()
    if (rows === undefined) return
    remember(rows)
    const key = deps.catalog?.snapshotKey?.()
    if (key !== undefined) beginListingSnapshot(key)(rows)
  }
  const rowOf = (sessionId: string): SessionSummary | undefined => cachedSessions()?.find(row => row.id === sessionId)
  const isBound = (sessionId: string): boolean => deps.session().ref.sessionId === sessionId
  const failed = (key: I18nKey, error: unknown, onError?: (message: string) => void): void => {
    if (!deps.owner.current()) return
    const message = t(key, { err: errorText(error) })
    if (onError !== undefined) onError(message)
    else notify(message, { color: 'error', timeoutMs: 8000 })
  }

  const listing = createSessionListing({
    owner: deps.owner,
    capture: () => {
      const session = deps.session()
      const state = deps.state()
      const cwd = state.cwd
      const starting = state.ready === false && session.ref.sessionId === ''
      const bindingGeneration = state.agentBindingGeneration
      const key = deps.catalog?.snapshotKey?.()
      return () => {
        const state = deps.state()
        const bound = deps.session()
        // A same-workspace startup adoption keeps the pending catalog valid;
        // subsequent switches still revoke it, even when their cwd is equal.
        const adopted = starting && state.ready && state.agentBindingGeneration === bindingGeneration + 1
          && bound.ref.backendId === session.ref.backendId
        return deps.owner.current() && (bound === session || adopted) && state.cwd === cwd && deps.catalog?.snapshotKey?.() === key
      }
    },
    // Read this workspace before the global catalog. Only the complete
    // global result may replace the durable snapshot.
    async read(current, _onEnriched, onPartial) {
      const catalog = deps.catalog
      if (catalog === undefined) { unavailable('resume'); return [] }
      const key = catalog.snapshotKey?.()
      const save = key === undefined ? undefined : beginListingSnapshot(key)
      const publish = (rows: readonly SessionSummary[]): void => { if (current()) onPartial?.(rows) }
      const local = await catalog.list({ cwd: deps.state().cwd }, publish)
      if (!current()) return []
      publish(local)
      let all: readonly SessionSummary[]
      let complete = true
      try {
        all = await catalog.list({ allProjects: true }, rows => {
          const ids = new Set(rows.map(row => row.id))
          publish([...rows, ...local.filter(row => !ids.has(row.id))].sort((a, b) => b.updatedAt - a.updatedAt))
        })
      } catch {
        all = local
        complete = false
      }
      if (!current()) return []
      const ids = new Set(all.map(row => row.id))
      const merged = [...all, ...local.filter(row => !ids.has(row.id))].sort((a, b) => b.updatedAt - a.updatedAt)
      // Failed global reads and partial pages never replace a durable snapshot.
      if (complete) {
        remember(merged)
        save?.(merged)
      }
      return merged
    },
  })

  const delegates: Partial<ChannelActionDelegates> = {
    cachedSessions,
    listSessions: listing.listSessions,

    async previewSession(sessionId) {
      const preview = deps.catalog?.preview
      if (preview === undefined) { unavailable('resume'); return [] }
      try {
        const cwd = rowOf(sessionId)?.cwd
        const snapshot = await preview(sessionId, { ...(cwd === undefined || cwd === '' ? {} : { cwd }) })
        if (snapshot === undefined) return []
        const entries: PreviewEntry[] = []
        for (const event of snapshot.events) {
          if (event.type === 'user.message' && event.source === 'user') {
            const text = event.text.trim() || ((event.images?.length ?? 0) > 0
              || event.blocks.some(block => block.type === 'image' || block.type === 'localImage') ? `[${t('transcript-image')}]` : '')
            if (text !== '') entries.push({ role: 'user', text, at: event.time })
          } else if (event.type === 'assistant.message' && event.canonical && event.parentCallId === undefined) {
            const text = event.blocks.filter(block => block.type === 'text').map(block => block.text ?? '').join('').trim()
            if (text !== '') entries.push({ role: 'assistant', text, at: event.time })
          }
        }
        return entries.slice(-6)
      } catch {
        return []
      }
    },

    async renameSessionTo(sessionId, title) {
      const rename = deps.catalog?.rename
      if (rename === undefined) { unavailable('rename'); return false }
      const next = title.trim()
      if (next === '') return false
      try {
        await rename(sessionId, next, rowOf(sessionId)?.cwd)
      } catch (error) {
        failed('rename-failed', error)
        return false
      }
      saveMutation(cachedSessions()?.map(row => row.id === sessionId ? { ...row, title: { text: next, source: 'renamed' } } : row))
      if (isBound(sessionId) && deps.owner.current()) {
        const state = deps.state()
        state.sessionTitle = next
        state.emit()
      }
      return true
    },

    /**
     * Delete a stored session: never the bound one, and never one another
     * TUI process has mounted (its transcript is being written). The MRU note
     * and the launcher marker go with it.
     */
    async deleteSession(sessionId, options) {
      const remove = deps.catalog?.delete
      if (remove === undefined) { unavailable('resume'); return false }
      if (isBound(sessionId)) return false
      const key = formatSessionRef({ backendId: deps.session().ref.backendId, sessionId })
      const occupancy = occupancyOf(key, readSessionOwners())
      if (occupancy.kind === 'occupied') {
        const message = t('resume-session-occupied', { pid: occupancy.pid })
        if (options?.onError !== undefined) options.onError(message)
        else notify(message, { color: 'error', timeoutMs: 8000 })
        return false
      }
      try {
        await remove(sessionId, rowOf(sessionId)?.cwd)
      } catch (error) {
        failed(deps.catalog?.deleteAction === 'archive' ? 'session-archive-failed' : 'session-delete-failed', error, options?.onError)
        return false
      }
      deps.prefs?.forget(sessionId)
      saveMutation(cachedSessions()?.filter(row => row.id !== sessionId))
      return true
    },

    setResumeTarget(sessionId) {
      if (deps.prefs === undefined) { unavailable('resume'); return }
      deps.prefs.setLastSession(sessionId)
    },

    async resumeTo(sessionId) {
      if (!deps.canOpen) { unavailable('resume'); return { ok: false, reason: 'unavailable' } }
      const result = await deps.resume(sessionId, 'resume')
      if (result.ok) deps.prefs?.setLastSession(sessionId)
      return result
    },

    /**
     * `/fork`: a persisted copy of the bound session under a new id; the live
     * session keeps running untouched (the DSH `/fork` semantics). The notice
     * names how to enter the copy.
     */
    async forkSession() {
      const fork = caps().fork
      if (fork === undefined) { unavailable('fork'); return false }
      if (deps.state().working) {
        notify(t(WORKING_GATE_NOTICES.fork), { color: 'warning' })
        return false
      }
      let forked: { readonly sessionId: string }
      try {
        forked = await fork.fork()
      } catch (error) {
        failed('fork-failed', error)
        return false
      }
      if (!deps.owner.current()) return true
      const command = deps.resumeCommand?.(forked.sessionId) ?? `/resume ${forked.sessionId}`
      notify(t('fork-done', { id: forked.sessionId, command }), { timeoutMs: 8000 })
      return true
    },

    /**
     * The double-Esc rewind: `files` restores the tracked files to their
     * state at the picked message. The conversation rewind (the plain
     * confirm, or `both` after the files) continues in the backend's fork cut
     * just before that message, opened and adopted like a resume, and hands
     * the picked message back for re-editing.
     */
    async rewindTo(row: ChatRow, mode: string | null = null) {
      const rewind = caps().rewind
      if (rewind === undefined) { unavailable('rewind'); return null }
      if (row.anchor === undefined) {
        notify(t('rewind-unanchored'), { color: 'warning', timeoutMs: 6000 })
        return null
      }
      if (deps.state().working) {
        notify(t(WORKING_GATE_NOTICES.rewind), { color: 'warning' })
        return null
      }
      const kind = mode === 'files' ? 'files' : mode === 'both' ? 'both' : 'conversation'
      const session = deps.session()
      let outcome: Awaited<ReturnType<typeof rewind.rewind>>
      try {
        outcome = await rewind.rewind(row.anchor, kind)
      } catch (error) {
        failed('rewind-fork-failed', error)
        return null
      }
      if (!deps.owner.current()) return null
      if (outcome.kind === 'refused') {
        notify(t('rewind-fork-failed', { err: outcome.reason }), { color: 'error', timeoutMs: 8000 })
        return null
      }
      if (outcome.files !== undefined) notify(t('rewind-files-restored', { summary: filesSummary(outcome.files) }), { timeoutMs: 6000 })
      if (outcome.conversationError !== undefined) {
        // Half done: the files moved, the conversation did not.
        notify(t('rewind-conversation-failed', { err: outcome.conversationError }), { color: 'warning', timeoutMs: 10000 })
        return null
      }
      if (kind === 'files' || outcome.session.sessionId === session.ref.sessionId) return null
      const forkId = outcome.session.sessionId
      const forkKept = (): null => {
        if (deps.owner.current()) {
          notify(t('rewind-fork-kept', { command: deps.resumeCommand?.(forkId) ?? `/resume ${forkId}` }), { color: 'warning', timeoutMs: 10000 })
        }
        return null
      }
      // The fork is persisted whatever happens next, so a fork the channel
      // does not adopt is named. The user may have moved to another session
      // while the backend forked: that session stays.
      if (deps.session() !== session) return forkKept()
      const adopted = await deps.resume(forkId, 'rewind')
      if (!adopted.ok) return forkKept()
      return row.text
    },
  }

  /**
   * The rewind confirm pane's choices: with a file restore available (a dry
   * run reports changed files), "restore files" and "both" join the plain
   * conversation rewind, each described by the dry run; otherwise the plain
   * confirm. Plugin rewind modes (`tui/rewind-prompt`) are a DSH seam.
   */
  const promptRewind = async (row: ChatRow): Promise<{ modes: readonly TuiRewindMode[] } | 'cancel' | null> => {
    const rewind = caps().rewind
    if (rewind === undefined) { unavailable('rewind'); return 'cancel' }
    if (row.anchor === undefined) {
      notify(t('rewind-unanchored'), { color: 'warning', timeoutMs: 6000 })
      return 'cancel'
    }
    if (rewind.preview === undefined) return null
    let preview: Awaited<ReturnType<NonNullable<typeof rewind.preview>>>
    try {
      preview = await rewind.preview(row.anchor)
    } catch {
      // Nothing to restore (no checkpoint, or the files cannot be restored):
      // the plain conversation rewind stays.
      return null
    }
    if (preview.filesChanged.length === 0) return null
    const description = filesSummary(preview)
    return {
      modes: [
        { id: 'both', label: t('rewind-mode-both'), description },
        { id: 'files', label: t('rewind-mode-files'), description },
      ],
    }
  }

  return { delegates, promptRewind }
}
