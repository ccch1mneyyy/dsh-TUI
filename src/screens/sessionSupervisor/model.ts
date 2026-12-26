/**
 * Pure model for the unified session screen: constants, view types and the
 * derivations that are testable without a terminal.
 *
 * Kept apart from the screen so the hook and the screen can share them without
 * importing each other, and so a regression can drive them directly. Anything
 * that needs a channel, the filesystem or a render belongs to the hook instead.
 */

import type { SessionSummary } from '../../dsh-adapter/sessions/index.js'
import type { SessionContentSearchMatch, SessionContentSearchResult } from '../../adapter/ports/channel-session.js'
import type { TuiWorkspaceEntry } from '../../workspaces.js'
import wrapAnsi from 'wrap-ansi'
import { normalizeWorkspaceCwd } from '../../sessions/view.js'
import { truncateWidth } from '../../sessions/format.js'
import { stringWidth } from '../../ink/stringWidth.js'

/**
 * Rows the left rail always keeps: the section header, the hint line, and the
 * blank rows around them.
 *
 * There is no `+` row any more. A workspace enters the ledger by being the
 * directory a terminal started in (see the startup attach in `plugin.ts`), so
 * the rail has no creation control to reserve a row for.
 */
export const RAIL_CHROME_ROWS = 4
/** Terminal rows one rail entry occupies; see {@link HomeWorkspaceRow}. */
export const WORKSPACE_ROW_LINES = 1
/** Width the rail gets when the terminal is wide enough to show both panes. */
export const RAIL_MIN_TOTAL_COLUMNS = 84
export const RAIL_WIDTH_MIN = 24
export const RAIL_WIDTH_MAX = 38
/** Two lines per session row (title + facts), plus the filter and notice rows. */
export const SESSION_ROW_LINES = 2
/**
 * Debounce before a typed query reaches the host session-content index: local
 * metadata filtering already repaints on the keystroke, so waiting briefly
 * coalesces a burst without making the list feel lagged.
 */
export const CONTENT_SEARCH_DEBOUNCE_MS = 150
/**
 * Incomplete-index retry cadence, mirroring the official Web client defaults
 * (`searchRetryMs: 2_000`, doubling up to `searchRetryMaxMs: 30_000`). The
 * retry budget stops a provider that keeps reporting `indexing` from being
 * polled forever.
 */
export const CONTENT_SEARCH_RETRY_INITIAL_MS = 2_000
export const CONTENT_SEARCH_RETRY_MAX_MS = 30_000
export const CONTENT_SEARCH_MAX_RETRIES = 5
/** Chrome the right pane spends on banner, filter, new-session card, notice and hints. */
export const SESSION_PANE_CHROME_ROWS = 8
/**
 * Most rows the notice may grow to. A mount refusal carries the adapter's own
 * error text, which is routinely longer than one row; three rows show it in
 * full on ordinary widths without letting it push the list off the screen.
 */
export const NOTICE_MAX_LINES = 3

/**
 * The notice wrapped to `width` display columns, at most
 * {@link NOTICE_MAX_LINES} rows, the last one ellipsised when text remains.
 * Always at least one row, so an empty notice still holds its place.
 */
export function noticeLines(text: string | undefined, width: number): string[] {
  if (text === undefined || width <= 0) return ['']
  const rows = wrapAnsi(text, width, { hard: true, trim: true }).split('\n')
  if (rows.length <= NOTICE_MAX_LINES) return rows
  const kept = rows.slice(0, NOTICE_MAX_LINES)
  const last = kept[NOTICE_MAX_LINES - 1] ?? ''
  // The ellipsis marks the cut even when the kept row is short of `width`.
  kept[NOTICE_MAX_LINES - 1] = stringWidth(last) < width ? `${last}…` : truncateWidth(`${last}…`, width)
  return kept
}

export type MenuAction = 'edit' | 'new' | 'rename' | 'remove'
export const MENU_ACTIONS: readonly MenuAction[] = ['edit', 'new', 'rename', 'remove']
const HISTORY_MENU_ACTIONS: readonly MenuAction[] = ['edit', 'new']
export function menuActionsFor(entry: RailEntry): readonly MenuAction[] {
  return entry.from === 'unregistered' ? HISTORY_MENU_ACTIONS : MENU_ACTIONS
}
export const MENU_WIDTH = 30

export const MENU_LABEL_KEYS = {
  edit: 'home-menu-edit',
  new: 'home-menu-new',
  rename: 'home-menu-rename',
  remove: 'home-menu-remove',
} as const

/**
 * What this terminal knows about one session's live state, from the channel's
 * agent-view projection. Absent for a session this process never mounted.
 */
export interface SupervisorLiveState {
  /** The row status vocabulary the overview column already uses. */
  readonly status: 'working' | 'needs-input' | 'idle' | 'completed' | 'failed' | 'stopped'
  /** True when an agent for this session is alive in THIS process. */
  readonly live: boolean
  /** True when this is the session the terminal is attached to. */
  readonly current: boolean
  /** One-line activity summary. */
  readonly summary: string
}

/**
 * One row of the workspace rail: a durable registration, or the fallback group
 * for sessions whose directory is NOT registered.
 *
 * The registry is not the whole session store — a host can run without the
 * workspace service at all (bare compositions return an empty registry), and a
 * session keeps existing after its registration is removed. Those sessions are
 * still resumable, so "no registration" must not read as "no history".
 */
export type RailEntry = TuiWorkspaceEntry & { readonly from: 'registry' | 'unregistered' }

/**
 * One session row in the supervisor list: the listing summary plus the
 * workspace content-search match attached when the active query found this
 * session in stored content. The row keeps the same two-line height either way.
 */
export type SupervisorSessionRow = SessionSummary & {
  readonly match?: SessionContentSearchMatch
}

/** Synthetic id/path for the fallback group; never persisted. */
export const UNREGISTERED_RAIL_ID = 'rail:unregistered'

export function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Case-insensitive path equality, matching the workspace ledger's own rule. */
export function samePath(left: string, right: string): boolean {
  return normalizeWorkspaceCwd(left) === normalizeWorkspaceCwd(right)
}

/**
 * Retry delay for the nth follow-up request, or undefined once the bounded
 * retry budget is spent.
 * @param retryIndex - 0-based index of the retry about to be scheduled.
 * @returns Delay in milliseconds, or undefined when no further retry is allowed.
 */
export function contentSearchRetryDelay(retryIndex: number): number | undefined {
  if (!Number.isInteger(retryIndex) || retryIndex < 0 || retryIndex >= CONTENT_SEARCH_MAX_RETRIES) return undefined
  return Math.min(CONTENT_SEARCH_RETRY_INITIAL_MS * 2 ** retryIndex, CONTENT_SEARCH_RETRY_MAX_MS)
}

/**
 * Whether a completed search attempt should be repeated automatically.
 * Only a provider-reported `indexing` state is retryable: `settled`, a missing
 * `progress` (older/other providers), `complete`, and errors all stop.
 * @param result - Controlled adapter result of one attempt.
 * @returns True only while the provider still reports indexing.
 */
export function contentSearchShouldRetry(result: SessionContentSearchResult): boolean {
  return result.error === undefined && result.complete !== true && result.progress?.state === 'indexing'
}

/**
 * Workspace paths sent to the provider for one selected workspace.
 *
 * The provider matches `session.cwd` by exact string equality, while upstream
 * canonicalizes workspace directories through `fs.realpath` and accepts any
 * absolute session cwd. Include the exact raw cwds of local sessions the
 * screen already groups under this workspace (`samePath` ignores Windows case
 * and trailing slashes) so those rows are searchable without expanding the
 * scope to another workspace.
 * @param entry - Selected registered workspace row.
 * @param sessions - Current session listing.
 * @returns Canonical workspace path first, then distinct grouped session spellings.
 */
export function contentSearchWorkspacePaths(entry: RailEntry, sessions: readonly SessionSummary[]): readonly string[] {
  const paths = [entry.path]
  for (const session of sessions) {
    if (session.cwd === '' || paths.includes(session.cwd) || !samePath(session.cwd, entry.path)) continue
    paths.push(session.cwd)
  }
  return paths
}

/**
 * Locally hidden sessions excluded before provider ranking so they cannot
 * consume the visible result quota. Mirrors `visibleWorkspaceSessions`:
 * archived, empty, subagent runs in this workspace and the current session's
 * fork ancestors. Subagents are also excluded through the provider `origins`
 * filter; archived ids are merged from the registry in the adapter.
 * @param sessions - Current session listing.
 * @param currentId - Attached session id whose fork ancestors stay hidden.
 * @param workspacePath - Selected workspace path.
 * @returns Distinct hidden session ids.
 */
export function hiddenContentSearchSessionIds(
  sessions: readonly SessionSummary[],
  currentId: string,
  workspacePath: string,
): readonly string[] {
  const byId = new Map(sessions.map(session => [session.id, session]))
  const hidden = new Set<string>()
  let cursor = byId.get(currentId)
  while (cursor?.kind.kind === 'fork') {
    const parent = cursor.kind.parent
    if (parent === undefined || hidden.has(parent)) break
    hidden.add(parent)
    cursor = byId.get(parent)
  }
  for (const session of sessions) {
    if (!samePath(session.cwd, workspacePath)) continue
    if (session.archived === true || !session.hasPrompt || session.kind.kind === 'subagent') hidden.add(session.id)
  }
  return [...hidden]
}

/**
 * Case-insensitive substring match over the fields a person searches by.
 *
 * Title and label are the obvious ones; the working directory and branch are
 * included because "which of these three look-alike sessions" is usually
 * answered by where it ran and what it was on, not by its truncated title.
 * @param session - The session to test.
 * @param needle - Lower-cased query; empty matches everything.
 * @returns True when the session should stay visible.
 */
export function sessionMatchesQuery(session: SessionSummary, needle: string): boolean {
  if (needle.length === 0) return true
  const haystack = [
    session.title.text,
    session.label ?? '',
    session.cwd,
    session.branch ?? '',
    session.model ?? '',
  ].join('\n').toLowerCase()
  return haystack.includes(needle)
}
