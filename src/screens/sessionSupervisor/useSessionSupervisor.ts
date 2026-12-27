/**
 * Data, derived state and actions for the unified session screen.
 *
 * The screen keeps only assembly and key routing; everything that answers "what
 * is on screen and what does an action do" lives here. That is what makes the
 * two panes presentational and the derivations reachable from a regression.
 *
 * Two ownership rules must not be duplicated anywhere else:
 * - the cursor is ONE fact; every index is derived from it, so movement,
 *   rendering and Enter can never disagree;
 * - occupancy is re-read from the ledger on this screen own pulse and never
 *   captured from the parent render.
 */

import React, { useCallback, useMemo, useRef, useState } from 'react'
import { basename } from 'node:path'
import { formatSessionRef } from '../../agent/refs.js'
import { t } from '../../i18n.js'
import { truncateWidth } from '../../sessions/format.js'
import { normalizeWorkspaceCwd } from '../../sessions/view.js'
import { visibleWorkspaceSessions } from '../../sessions/workspaceCounts.js'
import { readSessionPins, sessionPinsDir, setSessionPinned } from '../../sessionPins.js'
import { readSessionOwners, type SessionMountOwner } from '../../sessionMounts.js'
import type { SessionSummary } from '../../dsh-adapter/sessions/index.js'
import type { TuiWorkspaceEntry, TuiWorkspaceTarget } from '../../workspaces.js'
import type { ChannelUi as Channel } from '../../adapter/channel/ui-policy.js'
import type { ResumeResult } from '../../adapter/ports/channel-view.js'
import type { SessionContentHit, SessionContentSearchMatch, SessionContentSearchResult } from '../../adapter/ports/channel-session.js'
import { resumeFailureText } from '../../sessions/resumeFailure.js'
import { RAIL_CHROME_ROWS, WORKSPACE_ROW_LINES, RAIL_MIN_TOTAL_COLUMNS, RAIL_WIDTH_MIN, RAIL_WIDTH_MAX, SESSION_ROW_LINES, SESSION_PANE_CHROME_ROWS, CONTENT_SEARCH_DEBOUNCE_MS, contentSearchShouldRetry, contentSearchRetryDelay, contentSearchWorkspacePaths, groupWorkspaceSessions, hiddenContentSearchSessionIds, mergeWorkspaceEntries, noticeLines, menuActionsFor, SupervisorLiveState, SupervisorSessionRow, RailEntry, UNREGISTERED_RAIL_ID, message, samePath, sessionMatchesQuery } from './model.js'

/**
 * The last successful listing, per channel, carried across mounts of this
 * screen.
 *
 * A snapshot, not a source of truth: it only decides what the screen paints
 * before the fresh listing lands; the listing every open re-runs stays the
 * truth: progress corrects titles and order, completion also removes deleted
 * rows. A failed listing never writes here — the screen keeps the displayed
 * rows beside its error notice.
 *
 * Keyed by the CHANNEL rather than by the process, because the rows belong to
 * one channel's persistence source and a process can host more than one: a
 * screen that switches channels must not paint another source's session
 * metadata, not even for one frame. `Chat` keeps one channel for the life of
 * the screen, so a reopen still finds its own snapshot. The map holds channel
 * → rows and never keeps a channel alive on its own.
 *
 * The slot also carries the listing generation, because reloads overlap:
 * `Ctrl+L`, a rename and a delete each re-run the listing, and the previous
 * mount's listing can still be in flight when the screen is reopened. Only the
 * NEWEST reload may publish — to the screen or to the snapshot — so a slow
 * answer landing late can neither repaint older rows over newer ones nor
 * become the next mount's first frame.
 */
interface ListingSnapshotSlot {
  /** Rows of this channel's last successful listing; undefined before one. */
  rows: readonly SessionSummary[] | undefined
  /** Sequence number of the newest reload; only that one may publish. */
  requestGeneration: number
}

const listingSnapshots = new WeakMap<Channel, ListingSnapshotSlot>()

type ContentSearchPhase = 'searching' | 'indexing' | 'incomplete' | 'ready' | 'error'

/**
 * One active content-search state. `key` binds the hits to the exact workspace
 * entry and trimmed query that produced them: a render after typing or
 * switching workspace immediately stops trusting an older key, even before
 * the effect aborts its in-flight request.
 */
interface ContentSearchState {
  readonly key: string
  readonly hits: ReadonlyMap<string, SessionContentSearchMatch>
  readonly phase: ContentSearchPhase
  readonly hasMore: boolean
  readonly error?: string
}

const EMPTY_CONTENT_MATCHES: ReadonlyMap<string, SessionContentSearchMatch> = new Map()

/** Identity of one workspace-scoped content query. */
function contentSearchKey(entry: RailEntry, query: string): string {
  return JSON.stringify([entry.id, entry.path, query])
}

/**
 * The snapshot slot for one channel, created on first use.
 * @param channel - The screen's channel, which owns the rows.
 * @returns The channel's slot, empty when it has never listed.
 */
function snapshotSlot(channel: Channel): ListingSnapshotSlot {
  let slot = listingSnapshots.get(channel)
  if (slot === undefined) {
    slot = { rows: undefined, requestGeneration: 0 }
    listingSnapshots.set(channel, slot)
  }
  return slot
}

/** Everything the screen owns that the model needs to read. */
export interface SessionSupervisorInput {
  readonly channel: Channel
  /** Home directory, for collapsing paths to `~`. */
  readonly home: string
  /** Mount a persisted session (the channel unified resume path). */
  onOpenSession(sessionId: string): Promise<ResumeResult>
  /** Start a fresh session in the workspace at `path`. */
  onNewSession(target: TuiWorkspaceTarget): Promise<boolean>
  /** Stop a background session of this terminal; false when it is not ours. */
  onStopSession(sessionId: string): Promise<boolean>
  /** This terminal live state for a session, or undefined when it has none. */
  liveStateOf(sessionId: string): SupervisorLiveState | undefined
  readonly columns: number
  readonly rows: number
  /** False while a foreign source tab owns the screen; its query is not a DSH workspace query. */
  readonly contentSearchEnabled?: boolean
}

/**
 * Derive the whole screen model.
 * @param input - Channel, home, the opening/stop actions and the live lookup.
 * @returns Every value the screen renders from, plus the action callbacks.
 */
export function useSessionSupervisor(input: SessionSupervisorInput) {
  const { channel, home, onOpenSession, onNewSession, onStopSession, liveStateOf, columns, rows, contentSearchEnabled = true } = input
  /**
   * The bound backend: the screen lists ITS sessions. A DSH
   * channel (or a partial headless one without a snapshot) keeps today's
   * screen exactly; another backend has no workspace ledger (`/workspace` is
   * a DSH command), keeps its pins in its own file, and its rows are
   * renamed / deleted through its catalog.
   */
  // oxlint-disable-next-line typescript/no-unnecessary-condition -- runtime guard: headless hosts pass partial channels
  const backendId = channel.backendCapabilities?.backendId ?? 'dsh'
  // oxlint-disable-next-line typescript/no-unnecessary-condition -- runtime guard: headless hosts pass partial channels
  const workspaceLedger = channel.backendCapabilities?.commands.includes('workspace') ?? true
  const dshBackend = backendId === 'dsh'
  const archiveSessions = channel.backendCapabilities?.deleteAction === 'archive'
  // Multi-folder management exists only where the host exposes 0.4.0+
  // workspace environments through the guarded channel method.
  const directoryEditingSupported = typeof channel.setWorkspaceDirectories === 'function'
  const pinsDir = sessionPinsDir(backendId)

  const [entries, setEntries] = useState<readonly RailEntry[]>([])
  // Lazy so a non-empty snapshot from this channel's previous mount paints as
  // the first frame, including after restart; undefined alone means unknown.
  const [sessions, setSessions] = useState<readonly SessionSummary[]>(() => {
    const slot = snapshotSlot(channel)
    // Recheck the provider's scope on every mount (including service replacement).
    if (typeof channel.cachedSessions === 'function') {
      try { slot.rows = channel.cachedSessions() } catch { slot.rows = undefined }
    }
    return slot.rows ?? []
  })
  const [loading, setLoading] = useState(() => {
    const snapshot = snapshotSlot(channel).rows
    return snapshot === undefined
  })
  const [refreshing, setRefreshing] = useState(true)
  const [notice, setNotice] = useState<{ text: string; tone: 'info' | 'error' } | undefined>(undefined)
  /** Live status and occupancy are re-read on their own clock, not the listing's. */
  const [pulse, setPulse] = useState(0)
  const [query, setQuery] = useState('')
  const [contentSearch, setContentSearch] = useState<ContentSearchState | undefined>(undefined)
  const contentSearchGenerationRef = useRef(0)
  const contentSearchTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const contentSearchAbortRef = useRef<AbortController | undefined>(undefined)

  /**
   * Cross-process occupancy, re-read on the SAME tick as the live state.
   *
   * This has to be read here, not captured by the host: the ledger is a file
   * another process writes, so a snapshot taken during the parent's render went
   * stale the moment it was taken and nothing re-took it — the parent does not
   * re-render on this screen's 2s pulse, so a foreign terminal that acquired or
   * released a session left the row red (and unclickable) until some unrelated
   * channel event happened to repaint. Reading behind a pulse-keyed ref keeps
   * it to one read per tick while the rows and the click guard always see the
   * current holder.
   */
  const occupancyRef = useRef<ReadonlyMap<string, SessionMountOwner>>(new Map())
  const occupancyPulseRef = useRef(-1)
  if (occupancyPulseRef.current !== pulse) {
    occupancyPulseRef.current = pulse
    occupancyRef.current = readSessionOwners()
  }
  const holderOf = useCallback(
    (sessionId: string): number | undefined => {
      // The ledger keys a non-DSH session by its backend-qualified reference
      // (`claude:<id>`); DSH ids stay bare.
      const owner = occupancyRef.current.get(formatSessionRef({ backendId, sessionId }))
      return owner === undefined || owner.pid === process.pid ? undefined : owner.pid
    },
    [backendId],
  )

  /**
   * Sessions eligible for this screen, computed ONCE per listing so the rail's
   * per-workspace counts and the pane's rows always agree.
   *
   * Three things are hidden, and the third is the one that is easy to lose:
   * a delegated run (its own row belongs to the agent-run folding, not to a
   * workspace listing), a log holding no conversation, and the CURRENT
   * session's fork ANCESTORS. The last one matters because a `/resume` fork
   * records `parentSession` exactly like a delegated run does — listing the
   * chain makes one conversation look like several, with no way to tell which
   * row continues what the user is looking at.
   *
   * The current session itself stays listed (marked `current` by the live
   * state): this screen exists to show what the terminal hosts, and "the one
   * you are in" is the row the user is most likely looking for. Only the
   * ancestors go — they are the same conversation at an earlier point, which
   * the current row already represents. `buildView` hides the current id as
   * well because its list has no live-state column to mark it with.
   */
  const listedSessions = useMemo(() => {
    const seen = new Set<string>()
    return visibleWorkspaceSessions(sessions, channel.agentId).filter((session) => {
      if (seen.has(session.id)) return false
      seen.add(session.id)
      return true
    })
  }, [sessions, channel.agentId])

  /**
   * The rail's rows: the durable registry, plus rows for sessions that live in
   * a directory the registry does not know (or while it cannot be read at all).
   *
   * The registry is the sidebar's own ledger, and it is genuinely OPTIONAL:
   * `createLocalWorkspaceRuntime()` supports compositions with no workspace
   * stack and returns an empty one, a registration can be removed while its
   * session logs stay on disk, and the service itself can reject. Sessions in
   * every one of those cases are still resumable — the persistence store, not
   * the registry, is what holds them — so an empty rail must not render "no
   * history" and leave them unreachable.
   *
   * Each unregistered directory gets its OWN row (titled by its basename), so
   * the rail keeps telling the user WHERE a session ran; when even the session
   * paths are unavailable they all land in one synthetic group. These rows live
   * only inside this screen and are never written back to the ledger.
   */
  const railEntries = useMemo<readonly RailEntry[]>(() => {
    const orphans = listedSessions.filter(session =>
      !entries.some(entry => samePath(entry.path, session.cwd)))
    if (orphans.length === 0) return entries
    const byCwd = new Map<string, { path: string; count: number }>()
    for (const session of orphans) {
      const key = normalizeWorkspaceCwd(session.cwd)
      const existing = byCwd.get(key)
      if (existing === undefined) byCwd.set(key, { path: session.cwd, count: 1 })
      else existing.count += 1
    }
    return [...entries, ...[...byCwd.entries()].map(([key, group]): RailEntry => ({
      id: `${UNREGISTERED_RAIL_ID}:${key === '' ? 'unknown' : key}`,
      path: group.path === '' ? UNREGISTERED_RAIL_ID : group.path,
      title: basename(group.path) || t('supervisor-unregistered'),
      present: true,
      sessionCount: group.count,
      from: 'unregistered',
    }))]
  }, [entries, listedSessions])

  // Bucket strictly by each session's own cwd: a workspace's additional
  // folders never become a second home for a session that ran in its main
  // folder, and the grouping de-duplicates by session id defensively.
  const groupedEntries = useMemo(
    () => groupWorkspaceSessions(listedSessions, railEntries),
    [listedSessions, railEntries],
  )

  /** Session count for one rail row, from the same grouping the pane uses. */
  const countOf = useCallback(
    (entry: RailEntry): number => (groupedEntries.get(entry.path) ?? []).length,
    [groupedEntries],
  )

  const [railFocus, setRailFocus] = useState(0)
  /**
   * The id of the fallback-group row the user picked by hand — unregistered
   * groups are identified by their own id, never by "some group": a backend
   * without the workspace ledger has ONE such group per directory, and a pick
   * that forgot WHICH one kept resolving to the first. It exists only for this
   * screen's lifetime: selecting a group is a way to SEE those sessions, never
   * a way to register a directory, so it must not create a ledger record.
   */
  const [selectedUnregisteredId, setSelectedUnregisteredId] = useState<string | undefined>(undefined)
  const [selectedPath, setSelectedPath] = useState<string | undefined>(undefined)
  /** True once the user picked a rail row by hand; see the selection effect. */
  const [selectionManual, setSelectionManual] = useState(false)
  /** The rail row whose sessions the pane is showing (or the fallback group). */
  const selected = useMemo(() => {
    const registered = railEntries.find(entry =>
      entry.from === 'registry' && selectedPath !== undefined && samePath(entry.path, selectedPath))
    if (registered !== undefined) return registered
    if (selectedUnregisteredId !== undefined) return railEntries.find(entry => entry.id === selectedUnregisteredId)
    return railEntries.find(entry => samePath(entry.path, channel.cwd)) ?? railEntries[0]
  }, [railEntries, selectedPath, selectedUnregisteredId, channel.cwd])

  const trimmedQuery = query.trim()
  // Content search stays opt-in per channel and workspace: only a registered
  // workspace row may search its own history, never the synthetic unregistered
  // group (and never a global scope).
  const contentSearchAvailable = contentSearchEnabled
    && channel.sessionContentSearchAvailable === true
    && typeof channel.searchSessions === 'function'
  const contentSearchEntry = contentSearchAvailable
    && selected !== undefined
    && selected.from === 'registry'
    && selected.path !== UNREGISTERED_RAIL_ID
    && trimmedQuery.length > 0
    ? selected
    : undefined
  // Registry reloads recreate entry objects; key the effect by stable
  // id/path (plus the path-set key below) so only real scope changes restart.
  const contentSearchEntryPath = contentSearchEntry?.path
  const contentSearchEntryId = contentSearchEntry?.id
  const activeContentSearchKey = contentSearchEntry === undefined
    ? undefined
    : contentSearchKey(contentSearchEntry, trimmedQuery)
  const activeContentSearch = activeContentSearchKey !== undefined
    && contentSearch !== undefined
    && contentSearch.key === activeContentSearchKey
    ? contentSearch
    : undefined
  const activeContentMatches = activeContentSearch?.hits ?? EMPTY_CONTENT_MATCHES
  // Scope spellings and locally hidden ids are refreshed on every render and
  // read by each attempt. Hidden ids change without restarting the query; the
  // path set is part of the effect key below so a late listing that adds a
  // variant cwd spelling re-runs the active search with the expanded scope.
  const contentSearchPaths = contentSearchEntry === undefined
    ? []
    : contentSearchWorkspacePaths(contentSearchEntry, sessions)
  const [canonicalSearchPath, ...variantSearchPaths] = contentSearchPaths
  const contentSearchPathsKey = canonicalSearchPath === undefined
    ? ''
    : JSON.stringify([canonicalSearchPath, ...variantSearchPaths.sort()])
  const contentSearchPathsRef = useRef<readonly string[]>([])
  const contentSearchExcludedIdsRef = useRef<readonly string[]>([])
  contentSearchPathsRef.current = contentSearchPaths
  contentSearchExcludedIdsRef.current = contentSearchEntry === undefined
    ? []
    : hiddenContentSearchSessionIds(sessions, channel.agentId, contentSearchEntry.path)

  /**
   * Debounced workspace-scoped content search. Local metadata filtering is
   * synchronous and never waits on this effect; the effect only layers
   * streamed matches on top. Every query/workspace/channel change — and any
   * expansion/change of the workspace's effective path set, such as a late
   * listing bringing a trailing-slash cwd spelling — cancels the pending
   * debounce/retry and aborts the previous request; a late batch or result
   * from an older generation is dropped before it can touch the new state.
   * Incomplete-index retries are bounded and follow only a provider's
   * `indexing` progress state (2s doubling to 30s, matching the Web client).
   */
  React.useEffect(() => {
    contentSearchGenerationRef.current += 1
    const generation = contentSearchGenerationRef.current
    if (contentSearchTimerRef.current !== undefined) {
      clearTimeout(contentSearchTimerRef.current)
      contentSearchTimerRef.current = undefined
    }
    contentSearchAbortRef.current?.abort()
    contentSearchAbortRef.current = undefined
    if (contentSearchEntryPath === undefined || activeContentSearchKey === undefined) {
      setContentSearch(current => (current === undefined ? current : undefined))
      return
    }
    const searchSessions = channel.searchSessions
    if (typeof searchSessions !== 'function') {
      setContentSearch(current => (current === undefined ? current : undefined))
      return
    }
    const entryPath = contentSearchEntryPath
    const key = activeContentSearchKey
    const queryText = trimmedQuery
    const controller = new AbortController()
    contentSearchAbortRef.current = controller
    setContentSearch({ key, hits: new Map(), phase: 'searching', hasMore: false })
    let retries = 0

    const mergeBatch = (batch: readonly SessionContentHit[]): void => {
      if (contentSearchGenerationRef.current !== generation || controller.signal.aborted) return
      setContentSearch((current) => {
        if (current === undefined || current.key !== key) return current
        let hits: Map<string, SessionContentSearchMatch> | undefined
        for (const hit of batch) {
          if (typeof hit.sessionId !== 'string' || hit.sessionId === '') continue
          if (hits?.has(hit.sessionId) === true || current.hits.has(hit.sessionId)) continue
          hits ??= new Map(current.hits)
          hits.set(hit.sessionId, hit.match)
        }
        return hits === undefined ? current : { ...current, hits }
      })
    }

    const run = (continuation: boolean): void => {
      if (contentSearchGenerationRef.current !== generation || controller.signal.aborted) return
      let request: Promise<SessionContentSearchResult>
      const workspacePaths = contentSearchPathsRef.current.length > 0 ? contentSearchPathsRef.current : [entryPath]
      const excluded = contentSearchExcludedIdsRef.current
      try {
        request = searchSessions.call(
          channel,
          {
            query: queryText,
            workspacePaths,
            ...(continuation ? { continuation: true } : {}),
            ...(excluded.length === 0 ? {} : { excludeSessionIds: excluded }),
          },
          mergeBatch,
          controller.signal,
        )
      } catch (error) {
        request = Promise.resolve({ complete: false, hasMore: false, error: message(error) })
      }
      void request.then((result) => {
        if (contentSearchGenerationRef.current !== generation || controller.signal.aborted) return
        if (result.error !== undefined) {
          setContentSearch((current) => {
            if (current === undefined || current.key !== key) return current
            return {
              ...current,
              phase: 'error',
              error: result.error,
              hasMore: current.hasMore || result.hasMore,
            }
          })
          return
        }
        const retryable = contentSearchShouldRetry(result)
        const delay = retryable ? contentSearchRetryDelay(retries) : undefined
        setContentSearch((current) => {
          if (current === undefined || current.key !== key) return current
          return {
            ...current,
            // Retry budget spent: keep the merged hits and show an explicit
            // incomplete state instead of a forever-spinning Indexing indicator.
            phase: !retryable ? 'ready' : delay === undefined ? 'incomplete' : 'indexing',
            hasMore: result.complete === true ? result.hasMore : current.hasMore || result.hasMore,
            error: undefined,
          }
        })
        if (delay === undefined) return
        retries += 1
        contentSearchTimerRef.current = setTimeout(() => {
          contentSearchTimerRef.current = undefined
          run(true)
        }, delay)
      }, (error: unknown) => {
        if (contentSearchGenerationRef.current !== generation || controller.signal.aborted) return
        setContentSearch((current) => {
          if (current === undefined || current.key !== key) return current
          return { ...current, phase: 'error', error: message(error) }
        })
      })
    }

    contentSearchTimerRef.current = setTimeout(() => {
      contentSearchTimerRef.current = undefined
      run(false)
    }, CONTENT_SEARCH_DEBOUNCE_MS)

    return () => {
      if (contentSearchTimerRef.current !== undefined) {
        clearTimeout(contentSearchTimerRef.current)
        contentSearchTimerRef.current = undefined
      }
      controller.abort()
      if (contentSearchAbortRef.current === controller) contentSearchAbortRef.current = undefined
    }
  }, [
    channel,
    contentSearchEntryId,
    contentSearchEntryPath,
    activeContentSearchKey,
    trimmedQuery,
    contentSearchAvailable,
    contentSearchPathsKey,
  ])

  /** Cancel a pending/in-flight content search immediately (Esc clearing the filter). */
  const cancelContentSearch = useCallback((): void => {
    contentSearchGenerationRef.current += 1
    if (contentSearchTimerRef.current !== undefined) {
      clearTimeout(contentSearchTimerRef.current)
      contentSearchTimerRef.current = undefined
    }
    contentSearchAbortRef.current?.abort()
    contentSearchAbortRef.current = undefined
    setContentSearch(undefined)
  }, [])

  // Recency chooses the default even when an older live row sorts above it.
  const mostRecentIn = useCallback((path: string): string | undefined => {
    const needle = query.trim().toLowerCase()
    const matches = selected !== undefined && samePath(selected.path, path) ? activeContentMatches : EMPTY_CONTENT_MATCHES
    let recent: SessionSummary | undefined
    for (const session of groupedEntries.get(path) ?? []) {
      if ((sessionMatchesQuery(session, needle) || matches.has(session.id))
        && (recent === undefined || session.updatedAt > recent.updatedAt)) recent = session
    }
    return recent?.id
  }, [groupedEntries, query, selected, activeContentMatches])
  const recentSessionId = useMemo(() => selected === undefined ? undefined : mostRecentIn(selected.path), [selected?.path, mostRecentIn])
  /**
   * The session column's cursor, as ONE fact.
   *
   * It used to be three: a `sessionFocus` index, a `sessionFocusRef` mirror and
   * a `focusSessionId`, with the render deriving the index from the id while
   * Enter read the ref. The filter and the live-state re-sort move rows, so the
   * ref went stale and Enter opened a row other than the one under `❯`. The id
   * (or the card) is stored here and the index is always DERIVED from it.
   */
  /**
   * The cursor of the session column, as ONE fact: the session id it is on, or
   * undefined for the new-session card.
   *
   * The screen used to keep an index, a ref mirror and an id beside each other,
   * with the render deriving an index from the id while Enter read the ref. The
   * filter and the live-state re-sort move rows, so the stored index kept
   * pointing at the offset it had held while `❯` was drawn from the id — Enter
   * then acted on a row the user had never selected. There is one fact now, and
   * {@link focusIndex} is derived from it for the render, for movement and for
   * Enter alike.
   */
  const [focusSessionId, setFocusSessionIdState] = useState<string | undefined>(recentSessionId)
  const initialFocusPending = useRef(true)
  const setFocusSessionId = useCallback((id: string | undefined): void => {
    initialFocusPending.current = false
    setFocusSessionIdState(id)
  }, [])
  // Keep the workspace's default current until the user chooses a list row.
  React.useEffect(() => {
    if (!initialFocusPending.current) return
    setFocusSessionIdState(recentSessionId)
  }, [recentSessionId])
  /**
   * Which column owns the keyboard, and therefore which column draws the `❯`
   * cursor. Exactly one at a time: two cursors mean "where does Enter go?" has
   * no answer, and ←/→ is how this screen answers it.
   */
  const [activePane, setActivePane] = useState<'rail' | 'list'>('list')
  const [pins, setPins] = useState<ReadonlySet<string>>(() => readSessionPins(pinsDir))
  /** A stored session being renamed / confirmed for deletion (non-DSH rows). */
  const [sessionRename, setSessionRename] = useState<{ id: string; draft: string } | undefined>(undefined)
  const [confirmDelete, setConfirmDelete] = useState<string | undefined>(undefined)

  const [menu, setMenu] = useState<{ path: string; col: number; row: number; item: number } | undefined>(undefined)
  const [rename, setRename] = useState<{ path: string; draft: string } | undefined>(undefined)
  const [confirmRemove, setConfirmRemove] = useState<string | undefined>(undefined)
  const [dirsEditor, setDirsEditor] = useState<{ entry: RailEntry } | undefined>(undefined)

  const railRef = useRef(railFocus)
  railRef.current = railFocus
  const menuRef = useRef(menu)
  menuRef.current = menu
  const queryRef = useRef(query)
  queryRef.current = query

  const now = Date.now()

  /**
   * One cheap tick that re-derives live status and cross-process occupancy.
   *
   * Deliberately NOT a re-listing: the listing is the expensive part (a stat
   * per session and a revision-keyed digest), while status and occupancy are
   * two in-memory reads over data the process already holds. So the tick is
   * affordable at a rate that keeps `/resume` honest about a sibling
   * terminal — the user sees another TUI take or release a session while
   * looking at the screen, without this screen re-reading the session store.
   */
  React.useEffect(() => {
    const timer = setInterval(() => setPulse(value => value + 1), 2000)
    return () => clearInterval(timer)
  }, [])

  /**
   * Reload the ledger and the session listing together.
   *
   * One `listSessions()` pass feeds every workspace: re-reading the whole
   * store per workspace click would be both slower and inconsistent between
   * the two panes.
   *
   * The ledger read degrades to an EMPTY rail when the host does not expose it,
   * instead of failing the whole reload: `/bg` opens this screen, and a host
   * written before the workspace ledger existed (the older in-repo regressions
   * compose exactly that) would otherwise get "failed to read sessions" on
   * screen and lose the session listing with it. The session list is the half
   * this screen cannot work without, so it must survive a missing ledger.
   */
  const reload = useCallback(async (): Promise<void> => {
    // Claim this reload's generation before the first await: everything below
    // only publishes while it is still the newest request, so a slower earlier
    // one that lands later cannot repaint the screen (or the snapshot) with
    // rows the newer listing has already corrected.
    const slot = snapshotSlot(channel)
    const generation = ++slot.requestGeneration
    const bindingGeneration = channel.agentBindingGeneration
    const current = (): boolean => slot.requestGeneration === generation
      && channel.agentBindingGeneration === bindingGeneration
    setRefreshing(true)

    // The two reads are independent, and the session listing is the half this
    // screen cannot work without: a registry that rejects (bare composition,
    // unmounted service, a provider throwing) must not take the history down
    // with it. So the listing is settled on its own, and a registry failure
    // degrades to the empty rail the cwd-derived fallback groups already cover.
    await Promise.all([
      (async (): Promise<void> => {
        try {
          const fresh = await channel.listSessions(enriched => {
            if (!current()) return
            slot.rows = slot.rows?.map(row => row.id === enriched.id ? enriched : row)
            setSessions(current => current.map(row => row.id === enriched.id ? enriched : row))
          }, partial => {
            // Fresh workspace rows supersede cached metadata immediately;
            // retain other cached workspaces until the full listing arrives.
            if (!current()) return
            setSessions(current => [...new Map([...current, ...partial].map(row => [row.id, row])).values()]
              .sort((left, right) => right.updatedAt - left.updatedAt))
            setLoading(false)
          })
          // Recorded only after success: a failed listing keeps the previous
          // snapshot, and only the newest reload may write it.
          if (!current()) return
          slot.rows = fresh
          setSessions(fresh)
          setNotice(current => (current?.tone === 'error' ? undefined : current))
        } catch (error) {
          if (!current()) return
          setNotice({ text: t('home-sessions-failed', { err: message(error) }), tone: 'error' })
        }
      })(),
      (async (): Promise<void> => {
        try {
          const registry = typeof channel.listWorkspaceRegistry === 'function' && workspaceLedger
            ? await channel.listWorkspaceRegistry()
            : []
          if (!current()) return
          // Merge same-cwd registrations into their first registry entry (the
          // representative row `resolveByPath` selects), so the rail stays one
          // row per cwd while writes target only that first workspace.
          setEntries(mergeWorkspaceEntries(registry).map(entry => ({ ...entry, from: 'registry' })))
        } catch {
          // An unreadable registry is not an empty history: the sessions stay
          // listed (and resumable) under the cwd-derived fallback groups.
          if (!current()) return
          setEntries([])
        }
      })(),
    ])
    if (current()) {
      setLoading(false)
      setRefreshing(false)
    }
  }, [channel, workspaceLedger, channel.cwd, channel.ready, channel.agentBindingGeneration])

  React.useEffect(() => {
    void reload()
  }, [reload])

  React.useEffect(() => () => {
    snapshotSlot(channel).requestGeneration++
  }, [channel])

  // Selection follows the terminal's own directory, then the ledger: the rail
  // must open on the workspace this terminal is IN, not on whichever record
  // sorts first — otherwise launching in a workspace you have never opened
  // lands the marker on some unrelated project.
  //
  // It deliberately does NOT latch the first default it computes. The listing
  // arrives asynchronously, so the very first pass runs against an EMPTY ledger;
  // latching there would pin the rail to whatever record arrives first and never
  // reconsider. While the selection is still ours to make, every ledger update
  // re-derives it (`entries[0]` remains the fallback when the terminal's own
  // directory is not registered); once the user picks a row by hand, that choice
  // wins until its entry disappears.
  //
  // `channel.cwd` is a dependency, not just a first read: resuming a session
  // from another workspace moves this terminal to that workspace, and the rail
  // follows the session the pane is showing rather than the launch directory.
  // Commit the automatic pick before input can act on the newly painted rail.
  // A passive effect can otherwise overwrite a click with its older default.
  React.useLayoutEffect(() => {
    if (railEntries.length === 0) {
      if (selectedPath !== undefined && !selectionManual) setSelectedPath(undefined)
      return
    }
    if (
      selectionManual
      && selectedPath !== undefined
      && railEntries.some(entry => entry.from === 'registry' && samePath(entry.path, selectedPath))
    ) return
    // A hand-picked fallback group stays picked while it is still on the rail.
    // Without this the group would be dropped on the very next listing pass and
    // the sessions it was showing would vanish again.
    if (selectionManual && selectedUnregisteredId !== undefined
      && railEntries.some(entry => entry.id === selectedUnregisteredId)) return
    // The terminal's own directory, registered OR a fallback group: a backend
    // without the workspace ledger lists every directory as a group of its own,
    // and its rail must open on the one this terminal is in just the same.
    const here = railEntries.find(entry => entry.from === 'registry' && samePath(entry.path, channel.cwd))
      ?? railEntries.find(entry => entry.from === 'unregistered' && samePath(entry.path, channel.cwd))
    const next = here ?? railEntries[0]!
    setSelectedPath(next.from === 'registry' ? next.path : undefined)
    setSelectedUnregisteredId(next.from === 'unregistered' ? next.id : undefined)
    // The cursor travels with an automatic selection. It starts at 0, so
    // leaving it there while the selection lands elsewhere paints two green
    // rows — `❯` on the first record and the marker on the selected one — until
    // some input moves it. The two are one position on this screen, and the
    // very first frame has to render that way. A pick the user made by hand is
    // left alone (it already moved the cursor itself).
    setRailFocus(current => {
      const index = railEntries.findIndex(entry => entry.id === next.id)
      return index < 0 || current === index ? current : index
    })
  }, [railEntries, selectedPath, selectedUnregisteredId, selectionManual, channel.cwd])

  // The cursor indexes the entry list directly (there is no `+` row in front of
  // it), so a shrinking ledger has to pull it back inside or the last row would
  // highlight nothing.
  React.useEffect(() => {
    setRailFocus(current => Math.min(current, Math.max(0, railEntries.length - 1)))
  }, [railEntries.length])

  /**
   * Sessions whose recorded cwd is the selected workspace, minus the search
   * filter. Live sessions in this workspace sort above stopped ones, then by
   * recency: what this terminal is currently running is what the user is
   * most likely switching between.
   */
  const visibleSessions = useMemo<readonly SupervisorSessionRow[]>(() => {
    if (selected === undefined) return []
    const needle = query.trim().toLowerCase()
    void pulse
    const rows: SupervisorSessionRow[] = []
    for (const session of groupedEntries.get(selected.path) ?? []) {
      const match = activeContentMatches.get(session.id)
      if (!sessionMatchesQuery(session, needle) && match === undefined) continue
      rows.push(match === undefined ? session : { ...session, match })
    }
    return rows.sort((left, right) => {
      const leftLive = liveStateOf(left.id)?.live === true ? 1 : 0
      const rightLive = liveStateOf(right.id)?.live === true ? 1 : 0
      return rightLive - leftLive || right.updatedAt - left.updatedAt
    })
  }, [groupedEntries, selected, query, liveStateOf, pulse, activeContentMatches])

  /**
   * Cursor identity: rows reorder on every reload and filter, so the cursor
   * follows an ID rather than an index — and the cursor space includes the
   * new-session card as row 0. The card is not decoration: it has to be
   * selectable like every other card, or the keyboard loses a path to the one
   * action that still works when the list is empty.
   */
  const sessionIndex = useMemo(() => {
    // No focused session means the card (row 0) holds the cursor.
    if (focusSessionId === undefined) return 0
    const byId = visibleSessions.findIndex(session => session.id === focusSessionId)
    if (byId >= 0) return byId + 1
    // The focused session is not on screen (the filter removed it). The cursor
    // must still stand on a REAL row, because Enter acts on whatever it stands
    // on: landing on the card would turn "search, then Enter" into "start a new
    // session" — an action the user never asked for. With an empty match set the
    // card is the only row there is, so it keeps the cursor.
    return visibleSessions.length === 0 ? 0 : 1
  }, [visibleSessions, focusSessionId])

  /** True while the new-session card holds the cursor; the render says why. */
  const cardFocused = activePane === 'list' && sessionIndex === 0

  /** The new-session card is the list's row 0; sessions start at 1. */
  const sessionAt = useCallback(
    (index: number): SessionSummary | undefined => visibleSessions[index - 1],
    [visibleSessions],
  )

  /** Enter the session column without changing its selected row. */
  const activateList = useCallback((): void => {
    setActivePane('list')
  }, [])

  /** Enter the workspace column. */
  const activateRail = useCallback((): void => {
    setActivePane('rail')
  }, [])

  const railWidth = columns >= RAIL_MIN_TOTAL_COLUMNS
    ? Math.min(RAIL_WIDTH_MAX, Math.max(RAIL_WIDTH_MIN, Math.floor(columns * 0.3)))
    : columns
  const railVisible = columns >= RAIL_MIN_TOTAL_COLUMNS
  const sessionWidth = Math.max(20, columns - (railVisible ? railWidth + 1 : 0))
  const railListHeight = Math.max(1, rows - RAIL_CHROME_ROWS)
  /**
   * How many WHOLE workspaces the rail can show. `HomeWorkspaceRow` is always
   * {@link WORKSPACE_ROW_LINES} rows, so the row budget has to be divided by
   * that before it can be used as a window size; handing the row count to the
   * window math directly let the list render twice as many entries as fit and
   * clipped the focused one out of the viewport.
   */
  const railEntryCapacity = Math.max(1, Math.floor(railListHeight / WORKSPACE_ROW_LINES))
  /**
   * The notice wraps (a mount refusal carries the adapter's full error), and
   * every row it takes beyond its reserved one comes out of the list window —
   * otherwise the list would overflow and clip the focused row instead.
   */
  // Wrapped to the VISIBLE width: below 20 columns the pane keeps its 20-cell
  // floor and the renderer clips at the terminal edge, which would cut every
  // notice row short of the reason it carries.
  const noticeRows = noticeLines(notice?.text, Math.max(0, Math.min(sessionWidth, columns) - 3))
  const sessionListHeight = Math.max(
    SESSION_ROW_LINES,
    rows - SESSION_PANE_CHROME_ROWS - (noticeRows.length - 1),
  )

  const report = useCallback((text: string, tone: 'info' | 'error'): void => {
    setNotice({ text, tone })
  }, [])

  const persistPin = useCallback((id: string, pinned: boolean): void => {
    const result = setSessionPinned(id, pinned, pinsDir)
    if (!result.ok) {
      report(t('resume-pin-save-failed'), 'error')
      return
    }
    setPins(result.pins)
  }, [report, pinsDir])

  /** Rename a stored session through the backend's catalog (non-DSH rows). */
  const renameSession = useCallback((sessionId: string, title: string): void => {
    const next = title.trim()
    if (next === '') {
      report(t('home-rename-empty'), 'error')
      return
    }
    void channel.renameSessionTo(sessionId, next)
      .then((ok) => {
        if (ok) return reload()
        report(t('rename-failed', { err: '' }), 'error')
        return undefined
      })
      .catch(error => report(t('rename-failed', { err: message(error) }), 'error'))
  }, [channel, reload, report])

  /**
   * Delete a stored session through the backend's catalog (non-DSH rows):
   * never the one this terminal is in, never one another terminal holds.
   */
  const deleteSession = useCallback((session: SessionSummary): void => {
    if (liveStateOf(session.id)?.current === true) {
      report(t(archiveSessions ? 'supervisor-archive-current' : 'supervisor-delete-current'), 'error')
      return
    }
    const holder = holderOf(session.id)
    if (holder !== undefined) {
      report(t('supervisor-occupied', { pid: holder }), 'error')
      return
    }
    let reportedError = false
    const onError = (text: string): void => {
      reportedError = true
      report(text, 'error')
    }
    void channel.deleteSession(session.id, { onError })
      .then((ok) => {
        if (!ok) {
          if (!reportedError) {
            report(t(archiveSessions ? 'supervisor-archive-failed' : 'supervisor-delete-failed', { name: session.title.text }), 'error')
          }
          return undefined
        }
        report(t(archiveSessions ? 'supervisor-archived' : 'supervisor-deleted', { name: session.title.text }), 'info')
        return reload()
      })
      .catch(error => report(t(archiveSessions ? 'session-archive-failed' : 'session-delete-failed', { err: message(error) }), 'error'))
  }, [archiveSessions, channel, holderOf, liveStateOf, reload, report])

  const selectEntry = useCallback((entry: RailEntry): void => {
    setActivePane('rail')
    setSelectedPath(entry.from === 'registry' ? entry.path : undefined)
    setSelectedUnregisteredId(entry.from === 'unregistered' ? entry.id : undefined)
    setSelectionManual(true)
    if (selected === undefined || !samePath(selected.path, entry.path)) {
      // One selection belongs to the current workspace, without a per-workspace
      // memory. A cold group's default follows incoming rows until list movement.
      initialFocusPending.current = true
      setFocusSessionIdState(mostRecentIn(entry.path))
    }
  }, [selected, mostRecentIn])

  /**
   * Mount a session, refusing one another terminal holds.
   *
   * The occupancy test runs here as well as in the adapter: the adapter's is
   * the authority (it must hold for every caller), but checking first lets the
   * screen say WHICH terminal owns the session instead of reporting a generic
   * failure, and keeps a refused row from looking like a broken one.
   */
  const openSession = useCallback((session: SessionSummary): void => {
    const holder = holderOf(session.id)
    if (holder !== undefined) {
      report(t('supervisor-occupied', { pid: holder }), 'error')
      return
    }
    setNotice(undefined)
    void onOpenSession(session.id)
      .then((result) => {
        // The reason is shown HERE, not in a channel notification: this
        // screen replaces the conversation, so the composer that draws
        // notifications is not mounted and a "see below" pointer led nowhere.
        // `cancelled` stays silent (the user or a rival switch asked for it).
        // A plain failure shows the bare error: "Could not enter" already says
        // resuming failed, and the rows it would repeat are the error's own.
        const reason = !result.ok && result.reason === 'failed' ? result.error : resumeFailureText(result)
        if (reason !== undefined) report(t('supervisor-open-failed', { name: session.title.text, reason }), 'error')
      })
      .catch(error => report(t('session-resume-failed', { err: message(error) }), 'error'))
  }, [holderOf, onOpenSession, report])

  const newSessionIn = useCallback((entry: TuiWorkspaceEntry): void => {
    setNotice(undefined)
    void channel.resolveWorkspace(entry.path)
      .then((target) => {
        if (target === undefined) {
          report(t('workspace-open-invalid', { target: entry.path }), 'error')
          return undefined
        }
        return onNewSession(target).then((ok) => {
          if (!ok) report(t('new-session-failed', { err: '' }), 'error')
          return ok
        })
      })
      .catch(error => report(t('new-session-failed', { err: message(error) }), 'error'))
  }, [channel, onNewSession, report])

  const renameEntry = useCallback((path: string, title: string): void => {
    const next = title.trim()
    if (next === '') {
      report(t('home-rename-empty'), 'error')
      return
    }
    void channel.renameWorkspaceAt(path, next)
      .then((ok) => {
        if (ok) return reload()
        report(t('home-rename-failed', { err: '' }), 'error')
        return undefined
      })
      .catch(error => report(t('home-rename-failed', { err: message(error) }), 'error'))
  }, [channel, reload, report])

  const removeEntry = useCallback((path: string): void => {
    void channel.removeWorkspace(path)
      .then((ok) => {
        if (ok) {
          report(t('supervisor-workspace-removed'), 'info')
          return reload()
        }
        report(t('workspace-remove-unknown', { target: path }), 'error')
        return undefined
      })
      .catch(error => report(t('workspace-remove-failed', { err: message(error) }), 'error'))
  }, [channel, reload, report])

  /** Stop a parked background session; the attached one is not stoppable. */
  const stopSession = useCallback((session: SessionSummary): void => {
    const state = liveStateOf(session.id)
    if (state?.current === true) {
      report(t('supervisor-stop-current'), 'error')
      return
    }
    if (state?.live !== true) return
    void onStopSession(session.id)
      .then((stopped) => {
        report(
          stopped ? t('supervisor-stopped', { name: session.title.text }) : t('supervisor-stop-failed'),
          stopped ? 'info' : 'error',
        )
      })
      .catch((error: unknown) => report(t('supervisor-stop-failed') + ` · ${message(error)}`, 'error'))
  }, [liveStateOf, onStopSession, report])

  const closeMenu = useCallback((): void => {
    menuRef.current = undefined
    setMenu(undefined)
  }, [])

  const openDirsEditor = useCallback((entry: RailEntry): void => {
    setDirsEditor({ entry })
  }, [])
  const closeDirsEditor = useCallback((): void => {
    setDirsEditor(undefined)
  }, [])
  /**
   * Persist a folder list from the editor. The representative entry's id is
   * passed so the write addresses exactly the first workspace for that cwd
   * even when duplicate registrations exist; the host performs validation and
   * its error text is surfaced inside the editor without closing it.
   */
  const saveWorkspaceDirectories = useCallback(async (
    entry: RailEntry,
    directories: readonly string[],
  ): Promise<{ ok: true } | { ok: false; error: string }> => {
    const setter = channel.setWorkspaceDirectories
    if (typeof setter !== 'function') return { ok: false, error: t('workspace-dirs-unsupported') }
    try {
      await setter.call(channel, entry.id, directories)
      await reload()
      report(t('home-dirs-saved'), 'info')
      return { ok: true }
    } catch (error) {
      return { ok: false, error: t('home-dirs-save-failed', { err: message(error) }) }
    }
  }, [channel, reload, report])

  const activateMenu = useCallback((entry: RailEntry, item: number): void => {
    closeMenu()
    const action = menuActionsFor(entry, directoryEditingSupported)[item]
    if (action === undefined) return
    if (action === 'edit') selectEntry(entry)
    else if (action === 'new') newSessionIn(entry)
    // The fallback group is not a registration, so there is no ledger row to
    // rename or drop: those two actions would either fail or (worse) try to
    // mutate a record that does not exist.
    else if (entry.from === 'unregistered') return
    else if (action === 'directories') openDirsEditor(entry)
    else if (action === 'rename') setRename({ path: entry.path, draft: entry.title })
    else setConfirmRemove(entry.path)
  }, [closeMenu, directoryEditingSupported, newSessionIn, openDirsEditor, selectEntry])

  const moveRail = useCallback((by: 1 | -1): void => {
    // The rail is the ledger (plus the unregistered fallback group), so every
    // row is a workspace and the cursor is an entry index over that list alone.
    const total = Math.max(1, railEntries.length)
    const next = (railRef.current + by + total) % total
    railRef.current = next
    setRailFocus(next)
    const entry = railEntries[next]
    if (entry !== undefined) selectEntry(entry)
  }, [railEntries, selectEntry])

  const moveSession = useCallback((by: 1 | -1): void => {
    // +1: the cursor space includes the new-session card as row 0, and with an
    // EMPTY list the card is still a row the user can stand on. Clamping the
    // index at 0 instead would have made ↓/↑ do nothing at all there.
    const total = visibleSessions.length + 1
    const next = Math.min(total - 1, Math.max(0, sessionIndex + by))
    // Landing on the card CLEARS the id: leaving the last session's id in place
    // made the derived index resolve back to that session's row, which is what
    // put `❯` on the first session while the user had selected the card.
    const landed = sessionAt(next)
    setFocusSessionId(landed?.id)
  }, [visibleSessions, sessionAt, sessionIndex, setFocusSessionId])

  /** The session under the cursor, or undefined while the card (row 0) holds it. */
  const focusedSession = sessionAt(sessionIndex)

  return {
    dshBackend,
    archiveSessions,
    directoryEditingSupported,
    sessionRename,
    setSessionRename,
    confirmDelete,
    setConfirmDelete,
    renameSession,
    deleteSession,
    entries,
    sessions,
    loading,
    refreshing,
    notice,
    setNotice,
    query,
    setQuery,
    contentSearchPhase: activeContentSearch?.phase === 'ready' ? undefined : activeContentSearch?.phase,
    contentSearchError: activeContentSearch?.phase === 'error' ? activeContentSearch.error : undefined,
    contentSearchHasMore: activeContentSearch?.phase === 'ready' ? activeContentSearch.hasMore : undefined,
    cancelContentSearch,
    holderOf,
    listedSessions,
    railEntries,
    countOf,
    railFocus,
    setRailFocus,
    setFocusSessionId,
    activePane,
    pins,
    menu,
    setMenu,
    rename,
    setRename,
    confirmRemove,
    setConfirmRemove,
    dirsEditor,
    openDirsEditor,
    closeDirsEditor,
    saveWorkspaceDirectories,
    railRef,
    menuRef,
    queryRef,
    now,
    reload,
    selected,
    visibleSessions,
    sessionIndex,
    cardFocused,
    sessionAt,
    activateList,
    activateRail,
    railWidth,
    railVisible,
    sessionWidth,
    railEntryCapacity,
    sessionListHeight,
    noticeRows,
    persistPin,
    selectEntry,
    openSession,
    newSessionIn,
    renameEntry,
    removeEntry,
    stopSession,
    closeMenu,
    activateMenu,
    moveRail,
    moveSession,
    focusedSession,
  }
}
