import React, { useState } from 'react'
import { getLang, subscribeLang, t, type Lang } from '../i18n.js'
import { Box, Text, useTerminalSize, type ScrollBoxHandle } from '../ui.js'
import type { ClickEvent } from '../ink/events/click-event.js'
import type { ChatRow, ToolRow, ToolCallView, ToolResultView, SubagentRow, JobGroupRow, JobRow } from '../dsh-adapter/channel.js'
import type { TurnUsageSummary } from '../adapter/ports/channel-view.js'
import type { JobGroupFoldMode } from '../tuiDisplayPrefs.js'
import { normalizeIdePath } from '../dsh-adapter/ide-channel.js'
import type { TranscriptImage } from '../dsh-adapter/transcript-images.js'
import type { DOMElement } from '../ink/dom.js'
import { Divider } from './design-system/Divider.js'
import { UserPromptMessage } from './messages/UserPromptMessage.js'
import { TeamMessageBubble } from './messages/TeamMessageBubble.js'
import { AssistantTextLeafRow, ThinkingLeafRow, ToolLeafRow } from './messages/TranscriptLeaves.js'
import { liveOutputMaxLines, liveOutputRows } from './messages/liveOutputLines.js'
import { SubagentMessage } from './Chat/SubagentMessage.js'
import { JobCard } from './Chat/JobCard.js'
import { JobGroupHeader } from './Chat/JobGroupHeader.js'
import { isMinimalUiMode } from '../minimalUiMode.js'
import { noteFrameCause, noteListGeometry } from '../ink/geometry-trace.js'
import { getTerminalFlushTick } from '../ink/flush-tick.js'
import { TurnInterruptedRow } from './TurnInterruptedRow.js'
import { TurnUsageRow } from './TurnUsageRow.js'
import { LogoV2 } from './LogoV2.js'
import type { SplashEgg } from './splashEggs.js'
import type { Brand } from '../branding.js'
import { StreamingMarkdown } from './StreamingMarkdown.js'
import { MessageMetadata } from './messages/MessageMetadata.js'
import { stripNarration } from '../utils/narration.js'
import { foldLongLines } from '../utils/fold-long-lines.js'
import { stringWidth } from '../ink/stringWidth.js'
import { truncateToWidth } from '../ink/truncateToWidth.js'
import { clipPreview, type TimelineSnapshot, type TimelineTurn } from '../ink/timeline-rail.js'
import type { ToolBackground } from '../tuiDisplayPrefs.js'
import { transcriptRowIdentity } from '../adapter/channel/read-view.js'
import { findRevealKey, getRevealVersion, revealLengthOf, revealTextOf, scopeRevealKey } from './smoothReveal.js'
import { useRevealScope } from './revealScope.js'
import { useRevealVersion } from '../hooks/useRevealVersion.js'
import { TranscriptImages } from './messages/TranscriptImages.js'
import { primaryComboString } from '../utils/keymap.js'

/**
 * Transcript rows rendered with the dsh-TUI message layout: user prompts
 * on a grey bubble with a `❯` pointer, assistant text with a `●` bullet and
 * markdown, thinking as a live three-line/full toggle then a settled
 * `⚓ Thinking` row with the localized ctrl+o expand hint, and tool calls as
 * status-dot cards.
 * `expanded` (Ctrl+O) shows full reasoning + full tool
 * args/results; `expandedRows` (message-selection mode, Enter) expands single
 * rows; `selectedId` highlights the selected row.
 */
/** Render cap for very long sessions: older rows fold behind a Divider until
 *  Ctrl+E expands them.
 *  120 (was 300): opening a long session paints the whole cap into the
 *  main-screen scrollback (historyPaint), and each row's first markdown
 *  lex + wrap costs ~2-5ms — 300 rows saturated the main thread for ~6s
 *  on open (measured, 800-row inline session). 120 rows ≈ 4-5 screens of
 *  paint (<1s) with the rest behind the show-previous divider. The transcript
 *  is a viewport, not a printout; load-earlier restores older rows. */
const RENDERED_ROW_CAP = 120

/** Threshold of the `auto` jobGroupFold policy: a run of this many (or
 *  more) FULLY SETTLED jobs folds into its own summary line. Two jobs are
 *  still a pair worth reading card by card — the group rail alone already
 *  saves their separator lines there. `always` uses 2, `never` uses none.
 *  Ctrl+O and a click on the summary reopen any group; clicking again folds
 *  it back. */
const JOB_GROUP_FOLD_MIN = 3

// --- layout virtualization constants -------------------------------------
// Offscreen rows render as fixed-height spacers whose heights come from the
// previous commit's Yoga layout, so the pure-JS Yoga engine never walks
// their subtrees. Spacers preserve the scroll geometry (content height,
// sticky follow, scrollbar) of a fully-mounted list.
/** Lines of extra content mounted above/below the visible window. */
const OVERSCAN_LINES = 8
/** Fallback row height before the first measurement (terminal lines). */
const DEFAULT_ROW_HEIGHT = 2
/** Cold-start estimate of the header block above the rows; corrected by the
 *  first layout measurement. */
const DEFAULT_HEADER_LINES = 14
/** Stable fallbacks for the stream-view toggle props: verify/repro harnesses
 *  and embedders render MessageList with prop sets that predate them, and the
 *  render must not throw (same rule as Chat's stubbed channel APIs). Module
 *  scope keeps the identities stable so MemoRow's shallow compare and the
 *  toggle callback's deps never churn. */
const NO_STREAM_VIEW_TOGGLED: ReadonlySet<number> = new Set()
const NOOP_TOGGLE_STREAM_VIEW = (_rowId: number): void => {}

// --- smooth-streaming display text -----------------------------------------
// Render-phase reads of the shared reveal cursors (see smoothReveal.ts for
// why the cursors live outside React). `active` gates cursor CREATION to
// live-arrived content (streaming rows, live-settled rows marked `fresh`,
// replayed history paints complete); once created, a cursor keeps revealing
// until it catches up — settling mid-reveal must not snap (that is the
// "non-streaming delivery becomes a smooth flow" contract).

/** A row that opens a turn on the rail and the pinned header: a user row,
 *  but not an Agent Teams peer message (never the human's prompt). */
function isTurnRow(row: ChatRow): boolean {
  return row.kind === 'user' && row.label !== 'team-message'
}

/** The sender a team-message row shows (empty when the event named none);
 *  undefined for every other row, which renders as the human's prompt. */
function teamSenderOf(row: ChatRow): string | undefined {
  return row.label === 'team-message' ? row.sender ?? '' : undefined
}

/** Keep a settled text-only reply visible when narration is its whole body. */
function assistantDisplayText(row: ChatRow): string {
  const text = row.text ?? ''
  const stripped = stripNarration(text)
  return row.streaming !== true && (row.images?.length ?? 0) === 0 && stripped.trim() === ''
    ? text
    : stripped
}

/**
 * Empty settled assistant rows (PR #383's duplicate-dot bug): when the model
 * calls a tool without producing text, the assistant/message event carries
 * empty text — rendered as a lone `●` bullet dangling above the tool card.
 * Filter them BEFORE virtualization (not by rendering null in TranscriptRow):
 * a null row never mounts, never enters paintedOnce, and would stall the
 * main-screen history-paint batch loop forever. A row that is STILL STREAMING
 * keeps its place even with empty text. Image-only rows retain their content.
 */
function rendersEmptyAssistant(row: ChatRow): boolean {
  return (
    row.kind === 'assistant' &&
    row.streaming !== true &&
    (row.images?.length ?? 0) === 0 &&
    assistantDisplayText(row).trim() === ''
  )
}

/** Lightweight integer counters for cache-hit regression tests and benchmarks. */
export interface MessageListCacheStats {
  readonly visibleRowsExactHits: number
  readonly visibleRowsFastPathHits: number
  readonly visibleRowsRebuilds: number
  readonly timelineMemoHits: number
  readonly timelineMemoRebuilds: number
}

const cacheStats = {
  visibleRowsExactHits: 0,
  visibleRowsFastPathHits: 0,
  visibleRowsRebuilds: 0,
  timelineMemoHits: 0,
  timelineMemoRebuilds: 0,
}

export function getMessageListCacheStats(): MessageListCacheStats {
  return { ...cacheStats }
}

export function resetMessageListCacheStats(): void {
  cacheStats.visibleRowsExactHits = 0
  cacheStats.visibleRowsFastPathHits = 0
  cacheStats.visibleRowsRebuilds = 0
  cacheStats.timelineMemoHits = 0
  cacheStats.timelineMemoRebuilds = 0
}

/** Scratch buffers for the frozen-array visibleRows fast path; always cleared
 *  immediately after use so module scope never retains row objects. */
const fastPathOutIndices: number[] = []
const fastPathOutRows: ChatRow[] = []

/** Display length only (layout signature; no slice allocation). */
function revealDisplayLen(row: ChatRow, enabled: boolean, scope: string | undefined): number {
  if (row.kind !== 'assistant' && row.kind !== 'reasoning') return row.text.length
  const text = row.kind === 'assistant' ? assistantDisplayText(row) : row.text
  const owner = transcriptRowIdentity(row)
  const key = enabled ? scopeRevealKey(scope, owner) : findRevealKey(scope, owner)
  return key === undefined ? text.length : revealLengthOf(key, text, {
    enabled, active: row.streaming === true || (row.kind === 'assistant' && row.fresh === true),
  })
}

/**
 * Display form of an IDE-selection path (T-FIX-01): when the path lives
 * under the session cwd, strip that prefix so the indicator line reads
 * `src/a.ts` instead of a long absolute path (UAT finding — the extension
 * anchors at its workspace root while the TUI session cwd is the git
 * worktree root, so raw paths are long and redundant). Pure display layer:
 * the `<attached-file>` block keeps its absolute path for the model.
 *
 * Comparison reuses normalizeIdePath (the ide-channel lock matcher's
 * normalizer: backslashes folded to forward slashes, trailing slashes
 * stripped, case folded on case-insensitive filesystems) so Windows forms
 * like `d:/x` vs `D:\X` still match. Prefix hits return the remainder
 * (`src/a.ts`); everything else — outside cwd, empty/undefined cwd, or the
 * path being the cwd itself — returns the input unchanged. NOT basename:
 * that would drop the directory context and collide on same-named files.
 * `caseInsensitive` is parameterized so verifiers can pin either mode on
 * any host.
 */
export function displaySelectionPath(
  path: string,
  sessionCwd: string | undefined,
  caseInsensitive: boolean = process.platform === 'win32' || process.platform === 'darwin',
): string {
  if (sessionCwd === undefined || sessionCwd === '') return path
  // Shared normalizer (lock matching uses the same): backslashes fold to
  // forward slashes, trailing slashes stripped — transforms that preserve
  // character positions, so slicing the canonical path at the cwd's length
  // keeps the file's own casing in the displayed relative string. Folding
  // decides only WHETHER the prefix matches, never what gets sliced off.
  const pathNorm = normalizeIdePath(path, false)
  const cwdNorm = normalizeIdePath(sessionCwd, false)
  if (cwdNorm === '' || cwdNorm.length >= pathNorm.length) return path
  // The POSIX root `/` is a prefix of every absolute path without a further
  // separator — `/repo/file.ts` under cwd `/` displays as `repo/file.ts`.
  // (A `startsWith('/' + '/')` check would never match; coderabbit review.)
  if (cwdNorm === '/') {
    return pathNorm.startsWith('/') ? pathNorm.slice(1) : path
  }
  const foldedPath = normalizeIdePath(pathNorm, caseInsensitive)
  const foldedCwd = normalizeIdePath(cwdNorm, caseInsensitive)
  if (!foldedPath.startsWith(`${foldedCwd}/`)) return path
  return pathNorm.slice(cwdNorm.length + 1)
}

/**
 * Per-kind layout signature PARTS: the O(1) identity of every input that
 * decides a row's rendered HEIGHT (see the height cache in MessageList). Fields are
 * scoped to the row's own renderer — a global flat signature
 * over-invalidates (a diffLayout switch must not drop user-message
 * heights). Text uses length as the proxy: full-text hashing per row per
 * frame would defeat virtualization's budget, and a same-length miss only
 * degrades to the previous behavior.
 *
 * Returns a PARTS VECTOR instead of a joined string: the caller compares
 * slot-by-slot against the cached vector (all primitives), allocating only
 * when a row's inputs actually changed. Building a joined string per row
 * per render was O(rows) allocation churn on every scroll tick — the GC
 * share of the long-session scroll profile.
 *
 * The vector is a MODULE-LEVEL SCRATCH BUFFER: single-threaded synchronous
 * render makes reuse safe, and the unchanged case (the overwhelming
 * majority) allocates nothing. Callers that retain the vector must copy
 * (parts.slice()).
 */
const signatureScratch: Array<string | number | boolean> = []

/** Status code for the job-group fingerprint (a hash input only — the values
 *  just have to be distinct per status). */
function jobStatusCode(status: string): number {
  switch (status) {
    case 'running': return 1
    case 'stopping': return 2
    case 'completed': return 3
    case 'failed': return 4
    case 'killed': return 5
    default: return 7
  }
}

function signatureParts(
  row: ChatRow,
  columns: number,
  expanded: boolean,
  expandedRows: ReadonlySet<number>,
  streamViewToggledRows: ReadonlySet<number>,
  thinkingVisible: boolean,
  thinkingFold: string,
  diffLayout: string,
  foldTerminalCommand: boolean,
  model: string,
  failureHintRowId: number | null | undefined,
  failureHint: string | undefined,
  displayTextLen: number,
  sessionCwd: string | undefined,
  fullscreen: boolean,
): Array<string | number | boolean> {
  signatureScratch.length = 0
  // Universal height inputs: width reflows every row; kind switches height
  // semantics wholesale; text length drives wrapping. `displayTextLen` is the
  // REVEALED length while smooth streaming is painting (the height follows
  // what is on screen, not what has arrived).
  signatureScratch.push(columns, row.kind, displayTextLen)
  const images = row.images
  signatureScratch.push(images?.length ?? 0)
  if (images?.length === 1) {
    signatureScratch.push(images[0]!.width, images[0]!.height)
  }
  switch (row.kind) {
    case 'assistant':
      // Streaming vs settled swaps renderers; Ctrl+O/per-row expand adds the
      // metadata row (model only renders expanded — keeps an idle /model
      // switch from touching settled rows).
      signatureScratch.push(row.streaming === true, expanded, expandedRows.has(row.id), expanded ? model : '')
      break
    case 'reasoning':
      // thinkingFold (preview vs full), its per-row live override, and the
      // visibility filter all change the card's height.
      signatureScratch.push(row.streaming === true, row.thinkingOpen === true, expanded, expandedRows.has(row.id), streamViewToggledRows.has(row.id), thinkingVisible, thinkingFold)
      break
    case 'tool': {
      const tool = row.tool
      signatureScratch.push(
        expanded,
        expandedRows.has(row.id),
        diffLayout,
        // Terminal header folding changes the header's height the same way
        // diffLayout changes the body's — without it, a /settings toggle
        // leaves already-mounted tool cards at their stale cached height.
        foldTerminalCommand,
        tool?.status ?? '',
        tool?.resultText?.length ?? 0,
        tool?.resultFull?.length ?? 0,
        tool?.errorText?.length ?? 0,
        // Source-fold disclosure and the uncapped terminal exit/signal tail
        // change the card's height when they (dis)appear — the window fold
        // drops payloads and a settled terminal view adds its verdict lines.
        row.folded === true,
        tool?.resultView?.card ?? '',
        row.id === failureHintRowId ? failureHint ?? '' : '',
        // Live output rows of a running call (omitted header + lines): the
        // count saturates once the tail fills the card's window, so a
        // steady stream stops invalidating the cached height.
        tool?.status === 'running'
          ? liveOutputRows(tool.liveOutput, tool.liveOutputDropped ?? 0, liveOutputMaxLines(expanded || expandedRows.has(row.id), fullscreen))
          : 0,
      )
      break
    }
    case 'subagent':
      // 卡片高度输入：running→settled 折叠 waterfall+tool 行（5→1 行），
      // failed 增加 error 行。缺这些字段的话 offscreen 结算后 cached
      // height 永不过期 → 滚回 blank band / 滚不到底。
      signatureScratch.push(
        row.subagent?.status ?? '',
        row.subagent?.toolCalls.length ?? 0,
        row.subagent?.outputLines.length ?? 0,
        row.subagent?.error?.length ?? 0,
      )
      break
    case 'job': {
      // Command expansion and group folding change the row height; output
      // stays within a fixed two-row tail, independent of command expansion.
      const group = row.jobGroup
      signatureScratch.push(
        expanded,
        expandedRows.has(row.id),
        row.job?.status ?? '',
        // Script text, including blank-line changes, determines expanded height.
        row.job?.label ?? '',
        row.job?.description ?? '',
        row.job?.command ?? '',
        row.job?.outputLines.length ?? 0,
        row.job?.detail?.length ?? 0,
        row.job?.progress?.length ?? 0,
        // The waterfall wraps its tail and keeps the last rows, so how much
        // text those tail lines carry decides how many rows actually paint.
        row.job === undefined
          ? ''
          : row.job.outputLines.slice(-2).map(line => `${line.text.length}:${line.gapBefore === true}`).join(','),
        // The group head adds a summary; folded groups hide their card bodies.
        group !== undefined,
        group?.head === true,
        group?.folded === true,
      )
      break
    }
    case 'compact':
      // Folded one-liner vs full summary text.
      signatureScratch.push(expanded, expandedRows.has(row.id))
      break
    case 'turn-summary':
      // Immutable payload, single truncate-end line: the kind switch alone
      // covers the height semantics (content never changes after creation).
      break
    case 'user': {
      // T06: the selection indicator line above the bubble adds one rendered
      // row whose text wraps with width — its presence and content length
      // are height inputs. Missing this would leave offscreen spacer heights
      // stale when the field arrives (scroll jump, DESIGN R4).
      // T-FIX-01: the indicator renders the cwd-relative display path, so
      // the signature hashes THAT string — a cwd switch (/workspace) that
      // changes the display form must invalidate the cached height too.
      // width is the display-CELL width (emoji / CJK / combining / ANSI
      // differ from JS length), not the JS string length — two paths with
      // equal length but different terminal widths must not share a cached
      // height (coderabbit review, repo width convention).
      const sel = row.selectionAttached
      signatureScratch.push(
        sel === undefined ? 0 : 1,
        sel === undefined ? 0 : stringWidth(displaySelectionPath(sel.path, sessionCwd)),
        sel === undefined ? '' : String(sel.lines ?? ''),
        // A team message adds its sender line above the body.
        teamSenderOf(row) ?? '',
      )
      // Long-line fold: expanding a folded row swaps the folded preview for
      // the raw line (thousands of rows), so both expansion switches are
      // height inputs on user rows too — same rationale as the default arm.
      signatureScratch.push(expanded, expandedRows.has(row.id))
      break
    }
    default:
      // notice / interrupt / local / local-output: height follows
      // text + columns alone (selection/background never change height) —
      // EXCEPT the long-line fold: expanding a folded row swaps ~10 rows of
      // folded text for the raw line (thousands), so both expansion switches
      // are height inputs here too. Without them the stale cached height
      // feeds topPad/bottomPad and the offsets scan, and the expanded tail
      // can end up unreachable behind a wrong scroll range.
      signatureScratch.push(expanded, expandedRows.has(row.id))
      break
  }
  return signatureScratch
}

export function MessageList({
  rows,
  expanded,
  expandedRows,
  selectedId,
  onToggleRow,
  streamViewToggledRows = NO_STREAM_VIEW_TOGGLED,
  onToggleStreamView = NOOP_TOGGLE_STREAM_VIEW,
  model,
  diffLayout = 'auto',
  thinkingFold = 'preview',
  jobGroupFold = 'auto',
  toolBackground = 'none',
  foldTerminalCommand = false,
  turnUsageRow = false,
  smoothStreaming = false,
  activityFrames,
  showAll,
  onToggleAll,
  onLoadOlder,
  olderHistory,
  thinkingVisible = true,
  historyPaintEnabled = true,
  fullscreen = false,
  registerRowRef,
  scrollHandle,
  forceMountRowId,
  newSinceRowId,
  onUnseenCount,
  onTimeline,
  failureHintRowId,
  failureHint,
  onOpenSubagent,
  onOpenSubagentView,
  onOpenJobs,
  onWatchJobOutput,
  onOpenFile,
  onPreviewFile,
  sessionCwd,
  onPreviewImage,
  suppressImageGraphics = false,
}: {
  rows: readonly ChatRow[]
  expanded: boolean
  expandedRows: ReadonlySet<number>
  selectedId: number | null
  onToggleRow: (rowId: number) => void
  /** 流式 reasoning 行相对 thinkingFold 默认视图的逐行切换。 */
  streamViewToggledRows?: ReadonlySet<number>
  onToggleStreamView?: (rowId: number) => void
  model: string
  /** Edit/Write diff presentation preference (forwarded to tool cards). */
  diffLayout?: 'auto' | 'split' | 'unified'
  /** Thinking-block display mode from channel (`preview`/`full`). */
  thinkingFold?: 'preview' | 'full'
  /** Grouping/folding of consecutive job-card runs (settings
   *  `dsh-tui.jobGroupFold`): `auto` folds a settled run of ≥3 into its
   *  summary header, `always` folds any run of ≥2, `never` leaves runs open
   *  (a header click still folds one by hand). */
  jobGroupFold?: JobGroupFoldMode
  /** Tool-card background treatment from the live channel settings. */
  toolBackground?: ToolBackground
  /** Terminal-card header folding from the live channel settings. */
  foldTerminalCommand?: boolean
  /** Turn-usage ledger row from the live channel settings (default off):
   *  off filters the rows out of the visible window BEFORE virtualization —
   *  the ledger itself keeps feeding `turnUsage`, /tokens, /status and the
   *  footer hover. */
  turnUsageRow?: boolean
  /** Smooth streaming reveal from the live channel settings (default off at
   *  this layer — embedders and verify harnesses keep exact-paint behavior;
   *  Chat passes the channel's `dsh-tui.smoothStreaming` value). */
  smoothStreaming?: boolean
  /** Working-activity preset name from the channel; drives the subagent
   *  card's running glyph so both indicators follow one setting. */
  activityFrames?: string
  showAll: boolean
  onToggleAll: () => void
  /** Restore folded-away older rows from the session log; shown only when
   *  rows were folded (or `olderHistory` says more exists before them). */
  onLoadOlder?: () => void
  /** The session has history older than the first row (a compaction cut it
   *  off before a resume): the "load earlier" divider shows without any
   *  folded row. */
  olderHistory?: boolean
  /** A job card on screen keeps its output tail fresh (returns the unwatch). */
  onWatchJobOutput?: (id: string) => () => void
  thinkingVisible?: boolean
  /**
   * Whether rows outside the virtualization window must still be painted
   * once (main-screen mode: unpainted rows leave NO copy in the terminal
   * scrollback, so preset history would vanish). The alt-screen has no
   * scrollback — passing false skips the mount-everything-on-open
   * expansion there (a 300-row fold window of markdown otherwise costs
   * seconds of lex/highlight/layout before first paint).
   */
  historyPaintEnabled?: boolean
  /** Fullscreen layout: running tool cards show more live output lines. */
  fullscreen?: boolean
  /** Transcript search: register each row's DOM element for scroll-to-match. */
  registerRowRef?: (rowId: number, el: DOMElement | null) => void
  /** Scroll viewport the list virtualizes against. */
  scrollHandle?: ScrollBoxHandle | null
  /** Row that must be mounted this pass (seek target for scrollToElement). */
  forceMountRowId?: number | null
  /** "Seen up to" anchor for the new-messages pill: rows with id greater
   *  than this are new. Null when pinned to the bottom (nothing unseen). */
  newSinceRowId?: number | null
  /** Reports how many new rows still sit below the viewport bottom edge. */
  onUnseenCount?: (count: number) => void
  /**
   * Reports the conversation timeline snapshot for the sticky prompt
   * header AND the transcript's turn rail: one entry per user turn
   * (stable row id + content-space text top + preview line), plus the
   * viewport-derived navigation targets, all computed from the same
   * offsets[]/base geometry the mount window uses:
   *
   *  - active: the LAST turn whose prompt top is at-or-above the viewport
   *    top (the turn whose content owns the top row — the one being
   *    read); the FIRST turn stands in while pre-turn content (logo /
   *    loaded-context) owns the top. Never null while any turn exists.
   *    Top-anchored on purpose (Grok timeline semantics), not
   *    "topmost visible prompt": the highlight moves only when a turn
   *    boundary crosses the viewport top, so it never leaps when nudging
   *    off the bottom, and the header/rail can never disagree.
   *  - upId: nearest turn STRICTLY above the viewport top (▲ target).
   *  - downId: nearest turn below the top whose top ≤ maxScroll — turns
   *    past maxScroll can never own the top row (the renderer clamps
   *    there), so naming them would make ▼ repeat itself forever.
   *
   * Reported post-commit, only when the signature changes.
   */
  onTimeline?: (state: TimelineSnapshot) => void
  /**
   * Row id that should carry the trajectory footnote — the newest unseen
   * failure, or null. Exactly one row ever carries it: repeating the pointer
   * under every historical failure is the clutter this design avoids.
   */
  failureHintRowId?: number | null
  /** Footnote text, e.g. `ctrl+t for the full trajectory`. */
  failureHint?: string
  /** 打开子代理详情场景（transcript 内点击子代理卡）。 */
  onOpenSubagent?: (agentId: string) => void
  /** 从转录里的子代理卡打开主屏只读 Agent View。 */
  onOpenSubagentView?: (agentId: string, rowId: number) => void
  /** 打开 /jobs 后台任务面板（transcript 内点击任务卡）。 */
  onOpenJobs?: (focusId?: string) => void
  /** 点击工具卡内的文件路径（打开文件操作菜单）。 */
  onOpenFile?: (path: string) => void
  /** 点击交付卡里的图片行（打开共享大图预览）。 */
  onPreviewFile?: (path: string) => void
  /** Session working directory (fs path, `channel.cwd`): the IDE-selection
   *  indicator line strips this prefix for display (T-FIX-01). Optional —
   *  repro/verify harnesses that predate the field render unchanged with
   *  raw paths. The real fs cwd, NOT displayCwd: remote URI display forms
   *  can't prefix-match selection paths. */
  sessionCwd?: string | undefined
  /** 点击 transcript 缩略图（打开共享的大图预览 overlay）。 */
  onPreviewImage?: (image: TranscriptImage) => void
  /** Modal preview owns the terminal-image frame budget while open. */
  suppressImageGraphics?: boolean
}) {
  const lang = React.useSyncExternalStore(subscribeLang, getLang)
  // Reveal memory is per Chat root: a recompose can mount this transcript
  // under a fresh root, and each root owns its row ids.
  const revealScope = useRevealScope()
  const hiddenCount = rows.length - RENDERED_ROW_CAP
  // The thinking filter runs BEFORE virtualization so window indices line up.
  //
  // Fingerprint memo: every scroll tick re-rendered this pipeline even when
  // nothing changed — slice + filter allocate a fresh rows-length array and
  // the margins pre-pass allocates a Map with one entry per row (3200-row
  // session ⇒ ~200KB churn per 16ms tick, the GC share of the scroll
  // profile). The inputs are all identity-stable across ticks: channel.rows
  // is a live in-place array (identity changes only on rewind/new session),
  // showAll/thinkingVisible are React state. Rows APPENDED in place keep the
  // identity — the cache must key on rows.length too (streaming appends).
  const visibleRowsCacheRef = React.useRef<{
    rows: readonly ChatRow[]
    rowsLength: number
    showAll: boolean
    thinkingVisible: boolean
    out: ChatRow[]
    margins: ReadonlyMap<number, boolean>
    /** Per-row `streaming === true` bits. The settle flip (streaming cleared
     * in place, rows identity/length unchanged) changes empty-assistant
     * filtering below, so the cache must rebuild on any bit change. */
    streamBits: Uint8Array
    /** Job-status/toggle fingerprint (see below): job cards settle IN PLACE,
     *  and a settling run changes how — and whether — its members render. */
    jobsSig: number
    /** Turn-usage row toggle: flipping it adds/removes turn-summary rows
     *  from the visible window without touching the row array. */
    turnRowOn: boolean
    /** Start index of the active window inside `rows`. */
    sliceStart: number
    /** Window boundary ids for O(1) fast-path screening. */
    firstId: number | undefined
    lastId: number | undefined
    /** Maps slice-relative index `s` → index in `out` (or -1 if filtered out),
     *  so frozen-array streaming updates refresh changed row references in
     *  place without rebuilding margins/streamBits or bumping visGenRef. */
    outIndexBySliceIndex: Int32Array | null
  } | null>(null)
  /** Generation counter for the visibleRows cache (timeline memo key). */
  const visGenRef = React.useRef(0)
  const visibleCache = visibleRowsCacheRef.current
  // Single allocation-free pass over `rows` computing three per-frame facts:
  //   1. Streaming-bit fingerprint: in-place `streaming = false` writes (turn
  //      settle) cross the empty-assistant filter boundary.
  //   2. Job-group fingerprint: job statuses land in place (`row.job` is
  //      re-assigned by the projection) and expand toggles live in a Set.
  //   3. Folded-row presence for the load-earlier divider (skipped when
  //      `olderHistory === true`, eliminating a separate `rows.some` pass).
  let streamBitsSame = visibleCache !== null && visibleCache.streamBits.length === rows.length
  const cachedStreamBits = streamBitsSame ? visibleCache!.streamBits : null
  let jobsSig = (expanded ? 1 : 0) * 7 + (jobGroupFold === 'always' ? 1 : jobGroupFold === 'never' ? 2 : 3)
  let hasOlderOrFolded = olderHistory === true
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!
    if (streamBitsSame && cachedStreamBits![i] !== (row.streaming === true ? 1 : 0)) {
      streamBitsSame = false
    }
    if (row.kind === 'job' && row.job !== undefined) {
      jobsSig = (jobsSig * 33 + row.id + jobStatusCode(row.job.status) + (expandedRows.has(row.id) ? 7 : 0)) | 0
    }
    if (!hasOlderOrFolded && row.folded) {
      hasOlderOrFolded = true
    }
  }
  const showAllEffective = showAll || hiddenCount <= 0
  const sliceStart = showAllEffective ? 0 : hiddenCount
  const headerMatches =
    visibleCache !== null &&
    visibleCache.rowsLength === rows.length &&
    visibleCache.showAll === showAllEffective &&
    visibleCache.thinkingVisible === thinkingVisible &&
    visibleCache.jobsSig === jobsSig &&
    visibleCache.turnRowOn === turnUsageRow &&
    streamBitsSame
  let needsFullRebuild = !headerMatches
  if (headerMatches) {
    if (visibleCache!.rows === rows) {
      cacheStats.visibleRowsExactHits++
    } else {
      // Production `read-view` returns a fresh frozen `rows` container on every
      // 16ms streaming frame while structurally sharing unchanged historical
      // rows. Refresh only the changed row slots in `out` when membership,
      // kinds, empty-assistant filter states, user-turn previews, and job-group
      // metadata are all invariant — avoiding full slice/margins/streamBits
      // churn and preserving `visGenRef` so `timelineMemoRef` stays warm.
      const prevRows = visibleCache!.rows
      const indexMap = visibleCache!.outIndexBySliceIndex
      let canFastPath =
        indexMap !== null &&
        visibleCache!.sliceStart === sliceStart &&
        (rows.length === 0 || (
          rows[sliceStart]!.id === visibleCache!.firstId &&
          rows[rows.length - 1]!.id === visibleCache!.lastId
        ))
      if (canFastPath) {
        // Hidden prefix (above `sliceStart`): only user turn rows feed
        // `timelineMemoRef`, so bail if any prefix user row changed.
        for (let i = 0; i < sliceStart; i++) {
          const prevRow = prevRows[i]!
          const nextRow = rows[i]!
          if (nextRow !== prevRow && (isTurnRow(prevRow) || isTurnRow(nextRow))) {
            canFastPath = false
            break
          }
        }
      }
      if (canFastPath) {
        const out = visibleCache!.out
        const sliceLen = rows.length - sliceStart
        fastPathOutIndices.length = 0
        fastPathOutRows.length = 0
        for (let s = 0; s < sliceLen; s++) {
          const srcIdx = sliceStart + s
          const prevRow = prevRows[srcIdx]!
          const nextRow = rows[srcIdx]!
          const outIdx = indexMap![s]!
          if (nextRow === prevRow) {
            // Production rows are frozen (`Object.isFrozen` is O(1)); for
            // mutable test fixtures, guard against in-place text edits that
            // cross the settled empty-assistant filter boundary.
            if (
              nextRow.kind === 'assistant' &&
              nextRow.streaming !== true &&
              !Object.isFrozen(nextRow) &&
              (outIdx === -1) !== rendersEmptyAssistant(nextRow)
            ) {
              canFastPath = false
              break
            }
            continue
          }
          if (nextRow.id !== prevRow.id || nextRow.kind !== prevRow.kind) {
            canFastPath = false
            break
          }
          if (
            nextRow.kind === 'assistant' &&
            nextRow.streaming !== true &&
            (outIdx === -1) !== rendersEmptyAssistant(nextRow)
          ) {
            canFastPath = false
            break
          }
          if (
            isTurnRow(nextRow) &&
            (nextRow.text !== prevRow.text || (nextRow.images?.length ?? 0) !== (prevRow.images?.length ?? 0))
          ) {
            canFastPath = false
            break
          }
          if (nextRow.kind === 'job') {
            if ((nextRow.job !== undefined) !== (prevRow.job !== undefined)) {
              canFastPath = false
              break
            }
            if (outIdx !== -1) {
              const existingGroup = out[outIdx]!.jobGroup
              if (existingGroup !== undefined) {
                if (
                  nextRow.job?.startedAt !== prevRow.job?.startedAt ||
                  nextRow.job?.finishedAt !== prevRow.job?.finishedAt
                ) {
                  canFastPath = false
                  break
                }
                fastPathOutIndices.push(outIdx)
                fastPathOutRows.push({ ...nextRow, jobGroup: existingGroup })
              } else {
                fastPathOutIndices.push(outIdx)
                fastPathOutRows.push(nextRow)
              }
            }
          } else if (outIdx !== -1) {
            fastPathOutIndices.push(outIdx)
            fastPathOutRows.push(nextRow)
          }
        }
        if (canFastPath) {
          for (let u = 0; u < fastPathOutIndices.length; u++) {
            out[fastPathOutIndices[u]!] = fastPathOutRows[u]!
          }
          visibleCache!.rows = rows
          cacheStats.visibleRowsFastPathHits++
        } else {
          needsFullRebuild = true
        }
        fastPathOutIndices.length = 0
        fastPathOutRows.length = 0
      } else {
        needsFullRebuild = true
      }
    }
  }
  if (needsFullRebuild) {
    const sliced = showAllEffective
      ? rows
      : rows.slice(hiddenCount)
    let hasEmptyAssistant = false
    for (const row of sliced) {
      if (rendersEmptyAssistant(row)) {
        hasEmptyAssistant = true
        break
      }
    }
    // The transcript can arrive FROZEN end to end: the session projection
    // freezes both the row array and every row object (session-projection.ts
    // `Object.freeze(rows.map(row => Object.freeze({ ...row })))`), so the
    // pass-through branch below must COPY rather than alias it. The group
    // decoration further down is render-local derived state: it rides
    // shallow copies inside this writable array, never the shared row
    // objects (an in-place write throws on a frozen row and takes the TUI
    // down at startup — the resume/replay first frame delivers exactly
    // that shape).
    let out: ChatRow[] = hasEmptyAssistant
      ? sliced.filter(row =>
          !rendersEmptyAssistant(row) &&
          (thinkingVisible || row.kind !== 'reasoning'),
        )
      : thinkingVisible
        ? sliced.slice()
        : sliced.filter(row => row.kind !== 'reasoning')
    // Turn-usage rows (settings `dsh-tui.turnUsageRow`, default off): a
    // pure PRESENTATION gate — filtering here (not render-null) keeps the
    // row out of the window entirely, so no cached height or mounted node
    // survives the toggle. The ledger data itself is collected regardless.
    if (!turnUsageRow) out = out.filter(row => row.kind !== 'turn-summary')
    // --- consecutive-job groups ------------------------------------------
    // A batch of run_in_background calls lands as N adjacent job cards (the
    // projection pushes the whole roster in one sync) and EVERY card pays
    // the 1-row block margin — a pile of near-identical rows for work nobody
    // reads card by card. Read ≥2 adjacent job rows as ONE group instead:
    // members drop the blank line between them, hang off a shared chain
    // rail, and the head row carries the run summary. A fully settled run
    // (≥ JOB_GROUP_FOLD_MIN) folds into that summary alone.
    //
    // Folded members are removed HERE, before virtualization, so window
    // indices line up (same rule as the thinking filter). The fold is the
    // ordinary per-row expand gesture: clicking the summary — or Ctrl+O —
    // reopens the run, clicking again folds it back.
    //
    // Runs are detected in the VISIBLE list, so a run whose head fell behind
    // the RENDERED_ROW_CAP fold window is read from the first visible member
    // (the header then counts what is on screen — never a headerless rail).
    const foldedMembers = new Set<number>()
    for (let i = 0; i < out.length; i++) {
      const head = out[i]!
      if (head.kind !== 'job' || head.job === undefined) continue
      let end = i
      while (end + 1 < out.length) {
        const next = out[end + 1]!
        if (next.kind !== 'job' || next.job === undefined) break
        end++
      }
      const count = end - i + 1
      if (count < 2) {
        // A lone card renders exactly as it did before groups existed (no
        // rail, its own block margin). Nothing to clear: the decoration
        // lives on per-pass shallow copies, never on the shared rows.
        i = end
        continue
      }
      let running = 0
      let completed = 0
      let failed = 0
      let killed = 0
      let startedAt = Number.POSITIVE_INFINITY
      let endedAt: number | undefined
      for (let k = i; k <= end; k++) {
        const job = out[k]!.job!
        switch (job.status) {
          case 'running':
          case 'stopping':
            running++
            break
          case 'completed':
            completed++
            break
          case 'killed':
            killed++
            break
          default:
            failed++
        }
        startedAt = Math.min(startedAt, job.startedAt)
        if (job.finishedAt !== undefined) endedAt = Math.max(endedAt ?? job.finishedAt, job.finishedAt)
      }
      // A live member means the run is not over: no duration to freeze.
      if (running > 0) endedAt = undefined
      // Fold policy (settings `dsh-tui.jobGroupFold`): `auto` waits for the
      // whole run to settle, `always` folds a run of 2+ immediately (live
      // members included — the header still reports what is running), and
      // `never` leaves the decision to a header click. Ctrl+O force-expands
      // every run; the header click lands in expandedRows.
      const foldMin = jobGroupFold === 'always' ? 2 : JOB_GROUP_FOLD_MIN
      const folded = jobGroupFold !== 'never' && count >= foldMin &&
        (jobGroupFold === 'always' || running === 0) && !expanded && !expandedRows.has(head.id)
      for (let k = i; k <= end; k++) {
        // Copy-on-write: decorate a shallow copy. `out[k].jobGroup = …` in
        // place throws on the frozen rows the session projection delivers
        // (resume/replay), crashing the TUI at startup.
        out[k] = {
          ...(out[k]!),
          jobGroup: {
            head: k === i,
            last: k === end,
            count,
            folded,
            running,
            completed,
            failed,
            killed,
            startedAt,
            ...(endedAt === undefined ? {} : { endedAt }),
          },
        }
      }
      if (folded) {
        for (let k = i + 1; k <= end; k++) foldedMembers.add(out[k]!.id)
      }
      i = end
    }
    const visibleOut = foldedMembers.size === 0 ? out : out.filter(row => !foldedMembers.has(row.id))
    // Every rendered block gets a 1-row top margin except the first. Pre-pass
    // over the FULL list so a windowed row keeps the exact spacing it would
    // have in a fully-mounted list. Group members are the exception: they sit
    // flush under their head, which is the separator line the group removes.
    const margins = new Map<number, boolean>()
    {
      let prev: ChatRow['kind'] | undefined
      for (const row of visibleOut) {
        const member = row.jobGroup !== undefined && !row.jobGroup.head
        margins.set(row.id, prev !== undefined && !member)
        prev = row.kind
      }
    }
    const streamBits = new Uint8Array(rows.length)
    for (let i = 0; i < rows.length; i++) streamBits[i] = rows[i]!.streaming === true ? 1 : 0
    const sliceLen = rows.length - sliceStart
    const outIndexBySliceIndex = new Int32Array(sliceLen)
    let outCursor = 0
    for (let s = 0; s < sliceLen; s++) {
      const row = rows[sliceStart + s]!
      if (outCursor < visibleOut.length && visibleOut[outCursor]!.id === row.id) {
        outIndexBySliceIndex[s] = outCursor++
      } else {
        outIndexBySliceIndex[s] = -1
      }
    }
    visibleRowsCacheRef.current = {
      rows,
      rowsLength: rows.length,
      showAll: showAllEffective,
      thinkingVisible,
      out: visibleOut,
      margins,
      streamBits,
      jobsSig,
      turnRowOn: turnUsageRow,
      sliceStart,
      firstId: rows.length > 0 ? rows[sliceStart]!.id : undefined,
      lastId: rows.length > 0 ? rows[rows.length - 1]!.id : undefined,
      outIndexBySliceIndex: outCursor === visibleOut.length ? outIndexBySliceIndex : null,
    }
    visGenRef.current++
    cacheStats.visibleRowsRebuilds++
  }
  const visibleRows = visibleRowsCacheRef.current!.out
  const margins = visibleRowsCacheRef.current!.margins
  // Selection keeps its highlight; expanding a row adds no band of its own.
  // A tool card supplies the configured tool-card surface (and its diff line
  // tints) from the inside; the band itself stays limited to selection.
  const rowBackground = (rowId: number) => {
    const isSelected = selectedId === rowId
    if (isSelected) return 'messageActionsBackground'
    return undefined
  }

  // --- layout virtualization ---------------------------------------------
  const { columns, rows: termRows } = useTerminalSize()
  // Smooth-reveal wakeups: the scheduler's tick bumps this hook, re-running
  // MessageList so the revealed `text`/line-count reads below feed fresh
  // values through the same MemoRow-prop pipeline an arriving chunk uses —
  // memo miss → re-render → post-commit height re-measure. Without this
  // subscription a reveal living in child state would change row heights
  // invisibly to the virtualization (stale cached heights → blank bands).
  // DefaultLane on purpose (useRevealVersion): a useSyncExternalStore wakeup
  // would force a SyncLane render per 33ms tick, and each such commit ending
  // with streaming work still pending feeds React's nested-update counter
  // until error #185 kills the process (beta.3).
  useRevealVersion()
  // Measured row heights, remembered after a row unmounts so virtualization
  // can compute total content height. Bounded: row ids grow monotonically
  // and rows are never removed from the transcript (foldRows keeps the
  // row), so without a cap this Map grew by one entry per row forever.
  // Eviction is FIFO (oldest row first); a forgotten height falls back to
  // DEFAULT_ROW_HEIGHT, which only perturbs deep scrollback estimates.
  const HEIGHTS_CACHE_MAX = 5000
  const heightsRef = React.useRef(new Map<number, {
    /** Zero marks an existing measurement invalidated by a layout change. */
    height: number
    signature: Array<string | number | boolean>
  }>())
  /** Geometry version: bumped at EVERY heightsRef mutation so downstream
   *  memos (timeline tops) can key on it instead of re-deriving offsets. */
  const heightsVersionRef = React.useRef(0)
  const localRefs = React.useRef(new Map<number, DOMElement>())
  /** Row ids that have been mounted (and therefore painted into the
   *  terminal) at least once. The sticky window may skip a row ONLY after
   *  this: an unpainted row above the window has no scrollback copy, so
   *  skipping it would erase it from the user's history entirely — preset
   *  history at boot (session resume) landed exactly there. Cleared when
   *  the list head changes identity (rewind / new session / loadOlder
   *  prepends restored rows that must paint again). */
  const paintedOnceRef = React.useRef<Set<number>>(new Set())
  const paintedBaseRef = React.useRef<number | undefined>(undefined)
  /** Window-expansion hold: after the window WIDENS (new rows mounted),
   *  refuse to tighten until a frame containing that layout has actually
   *  been FLUSHED to the terminal (flush-tick based, issue #574). React
   *  commits and terminal writes are decoupled — the throttled deferred
   *  leading edge lets a later commit supersede the wide one inside the
   *  same task, so a wall-clock hold (the old 120ms timer) expires during
   *  long cold-cache layout work (~190ms on the repro) and the measure-tick
   *  re-render still drops the rows before a single byte of them was
   *  written; never-mounted rows have no scrollback copy and preset history
   *  vanishes. Once flushed, tightening is visually free: those rows sit in
   *  scrollback and the diff skips them. */
  const lastStartRef = React.useRef<number>(-1)
  const holdFlushTickRef = React.useRef<number>(-1)
  /** True when frame-budgeted history painting still has batches left
   *  (main-screen open): the layout effect schedules the next slice. */
  const paintPendingRef = React.useRef(false)
  const paintTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  /** Persistent history-paint edge: how far batched painting has advanced
   *  (index into visibleRows). -1 = not painting / reset (list head change:
   *  rewind, new session, loadOlder — must repaint from scratch). */
  const paintEdgeRef = React.useRef(-1)
  const listHeadId = visibleRows[0]?.id
  if (listHeadId !== undefined && paintedBaseRef.current !== undefined && listHeadId !== paintedBaseRef.current) {
    paintedOnceRef.current = new Set()
    // History repaints from scratch after a head change too (rewind /
    // loadOlder prepends rows that must paint again).
    paintEdgeRef.current = -1
  }
  if (listHeadId !== undefined) paintedBaseRef.current = listHeadId
  /** Content-space offset of visibleRows[0] (header + dividers), measured. */
  const baseRef = React.useRef<number | null>(null)
  const measureTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  const [, setMeasureTick] = React.useState(0)
  const [, setScrollTick] = React.useState(0)
  React.useEffect(() => () => {
    if (measureTimerRef.current !== null) {
      clearTimeout(measureTimerRef.current)
      measureTimerRef.current = null
    }
    if (paintTimerRef.current !== null) {
      clearTimeout(paintTimerRef.current)
      paintTimerRef.current = null
    }
  }, [])

  // A width change reflows every row — all measurements are stale.
  const lastColumns = React.useRef(columns)
  if (lastColumns.current !== columns) {
    lastColumns.current = columns
    for (const entry of heightsRef.current.values()) entry.height = 0
    heightsVersionRef.current++
    baseRef.current = null
  }

  // --- layout signature: stale-height invalidation ------------------------
  // heightsRef entries outlive the commits that measured them, but many
  // state changes rewrite a row's height WITHOUT a columns change: Ctrl+O
  // (expanded), single-row expand (expandedRows), reasoning stream→fold,
  // a tool result/error/footnote arriving, diff layout switch, assistant
  // text growth, thinking visibility. A cached height from before such a
  // change feeds topPad/bottomPad spacers, the offsets scan, and the
  // ScrollBox clamps with geometry that no longer exists — blank bands,
  // overlapping rows, wrong scrollTop after toggles (the audit's stale
  // height cache). Track the inputs that decide each row's height; changes
  // invalidate the cache, except text-only growth of an active stream keeps
  // its last measured estimate until the mounted row is re-measured. The
  // window extension remounts invalidated rows for useLayoutEffect to measure.
  // Text identity uses length as an O(1) proxy — per-frame full-text
  // hashing over every row would defeat virtualization's budget, and a
  // same-length miss only degrades to the previous behavior.
  //
  // VECTORS, not strings: the cache stores the parts VECTOR and the
  // comparison is slot-by-slot — the unchanged case (every measured row on
  // every scroll tick) allocates nothing. A joined string per row per
  // render was O(rows) garbage per tick (3200-row session ⇒ several MB/s
  // into minor GC; the GC share of the scroll profile).
  const rowSignature = (row: ChatRow) => signatureParts(
    row,
    columns,
    expanded,
    expandedRows,
    streamViewToggledRows,
    thinkingVisible,
    thinkingFold,
    diffLayout,
    foldTerminalCommand,
    model,
    failureHintRowId,
    failureHint,
    revealDisplayLen(row, smoothStreaming, revealScope),
    sessionCwd,
    fullscreen,
  )
  let growingStreamNeedsMeasure = false
  for (const row of visibleRows) {
    const parts = rowSignature(row)
    const cached = heightsRef.current.get(row.id)
    if (cached === undefined) continue
    const cachedParts = cached.signature
    let same = false
    if (cachedParts.length === parts.length) {
      same = true
      for (let s = 0; s < parts.length; s++) {
        if (parts[s] !== cachedParts[s]) { same = false; break }
      }
    }
    if (same) continue
    cached.signature = parts.slice()
    // Keep a streaming row's last measured extent when only its text grows.
    // If it leaves the mount window before the next measurement, falling
    // back to DEFAULT_ROW_HEIGHT would manufacture a content collapse.
    const growingStream = row.streaming === true &&
      parts.length === cachedParts.length &&
      typeof parts[2] === 'number' && typeof cachedParts[2] === 'number' && parts[2] >= cachedParts[2] &&
      parts.every((part, index) => index === 2 || part === cachedParts[index])
    // Keep a mounted row's estimate until the fresh Yoga read: falling back
    // here could eject still-visible rows from this render's mount window.
    // An unmounted row really paints the fallback spacer until it remounts.
    // Retaining an estimate must never skip the next fresh measurement.
    // Only bump heightsVersionRef when `cached.height` actually changed (or a
    // user turn row's preview changed); a mounted streaming tail row whose
    // height estimate stayed put will bump heightsVersionRef in useLayoutEffect
    // if Yoga actually measures a new height, keeping timelineMemoRef warm on
    // same-line streaming frames.
    if (localRefs.current.has(row.id)) {
      growingStreamNeedsMeasure = true
      if (isTurnRow(row)) heightsVersionRef.current++
    } else if (!growingStream) {
      if (cached.height !== 0) {
        cached.height = 0
        heightsVersionRef.current++
      } else if (isTurnRow(row)) {
        heightsVersionRef.current++
      }
    }
  }

  // Scrolling bypasses React (imperative DOM scrollTop): subscribe so the
  // window follows the viewport.
  React.useEffect(() => {
    if (!scrollHandle) return
    const tick = (): void =>{  setScrollTick(t => t + 1) }
    return scrollHandle.subscribe(tick)
  }, [scrollHandle])

  // Cached rail/header preview per user row (see the timeline block for why
  // the length guard exists alongside the id key).
  const previewCacheRef = React.useRef(new Map<number, { len: number; imageCount: number; lang: Lang; preview: string }>())

  const heightOf = (row: ChatRow): number =>
    heightsRef.current.get(row.id)?.height || DEFAULT_ROW_HEIGHT
  // Reused offsets buffer: the prefix-scan itself must run every render
  // (heightsRef mutates in the measure effect), but the ARRAY need not be
  // fresh — offsets never escapes this render scope. A new 3200-slot array
  // per scroll tick was pure GC fodder.
  const offsetsBufRef = React.useRef<number[]>([])
  const offsets: number[] = offsetsBufRef.current
  offsets.length = visibleRows.length
  let total = 0
  for (let i = 0; i < visibleRows.length; i++) {
    offsets[i] = total
    total += heightOf(visibleRows[i])
  }

  // Predict the anchor's signed offset delta before scanning the mount window.
  // A remeasured offscreen spacer must return its provisional shrink, not leave
  // the reader permanently over-corrected. Scan against the corrected position
  // so the anchor stays mounted; the layout effect refines that prediction
  // from fresh Yoga before paint. Never fight following, wheel debt, or a
  // position the user changed. A row below the viewport top (the header's
  // fallback pick) does not own the reader's position.
  const anchorRef = React.useRef<{ id: number; index: number; top: number; scrollTop: number } | null>(null)
  const scrollTopRaw = scrollHandle?.getScrollTop() ?? 0
  const pending = scrollHandle?.getPendingDelta() ?? 0
  const viewport = scrollHandle?.getViewportHeight() ?? 24
  const sticky = scrollHandle?.isSticky() ?? true
  const base = baseRef.current ?? DEFAULT_HEADER_LINES
  const prevAnchor = anchorRef.current
  let anchorCorrection = 0
  if (
    scrollHandle && prevAnchor !== null && prevAnchor.top <= prevAnchor.scrollTop &&
    !sticky && pending === 0 && scrollTopRaw === prevAnchor.scrollTop
  ) {
    const anchored = visibleRows[prevAnchor.index]
    if (anchored !== undefined && anchored.id === prevAnchor.id) {
      anchorCorrection = prevAnchor.top - (base + (offsets[prevAnchor.index] ?? 0))
    }
  }
  const scrollTop = Math.max(0, scrollTopRaw - anchorCorrection)

  // Mount the union of the committed position and any in-flight pending
  // delta, plus overscan; when sticky, always reach the tail (streaming row).
  const relTop = Math.min(scrollTop, scrollTop + pending) - OVERSCAN_LINES - base
  const relBottom = Math.max(scrollTop, scrollTop + pending) + viewport + OVERSCAN_LINES - base
  let start = 0
  while (start < visibleRows.length && offsets[start] + heightOf(visibleRows[start]) <= relTop) start++
  // Resize invalidates cached heights, so a manual scrollTop can overshoot
  // the entire estimated list. Keep its last row mounted to re-measure:
  // an empty window has no measurement wakeup and collapses scrollHeight,
  // leaving the transcript blank and the gutter believing nothing scrolls.
  if (start === visibleRows.length && start > 0) start--
  let end = start
  while (end < visibleRows.length && offsets[end] < relBottom) end++
  if (sticky || !scrollHandle) end = visibleRows.length
  // Pinned to bottom: the tail row must stay mounted EVERY pass. The
  // streaming row's measured height only lands in heightsRef when it
  // survives mounted across two consecutive commits (useLayoutEffect reads
  // the previous Yoga pass). If an underestimated `total` ever lets relTop
  // overshoot it, start=len unmounts everything → content collapses to the
  // header → follow yanks scrollTop to 0 → next pass remounts all → follow
  // back to the real bottom: a self-sustaining ping-pong that blanks the
  // transcript mid-stream.
  if (sticky && visibleRows.length > 0) {
    // Sticky (follow-bottom): the viewport shows the TAIL of the content —
    // mount exactly the tail window the floor walk covers, not everything
    // from the scrollTop scan. Main-screen ScrollBox reports its viewport
    // as the CONTENT height (the terminal itself is the scroller), so both
    // the scan and an unclamped floor walk mount EVERY row in long
    // sessions — and React's commit traverses every fiber of every mounted
    // row per frame (measured as the dominant long-session stall). The
    // user only ever sees terminal rows: clamp the walk-back coverage to
    // the TERMINAL viewport plus overscan.
    start = Math.min(start, visibleRows.length - 1)
    // Blank-band guard: sticky scrollTop tracks the renderer's FRESH Yoga
    // scrollHeight, while these offsets use per-row heights measured one to
    // two commits late. During fast streaming the accurate scrollTop scans
    // deeper through the underestimated offsets than the real viewport does,
    // unmounting rows that are still on screen (visible spacer band). Walk
    // backwards from the tail with the known heights and mount at least one
    // terminal viewport plus overscan of content above it, so the window
    // can never open a gap inside what the user is looking at.
    let covered = Math.min(viewport, termRows) + OVERSCAN_LINES
    let floor = visibleRows.length - 1
    while (floor > 0 && covered > 0) {
      covered -= heightOf(visibleRows[floor])
      floor--
    }
    // The walk exhausted the whole list: every row is within coverage —
    // floor+1 here would drop row 0 (its content then has no terminal copy
    // anywhere; preset history lost its head — CI repro-inline-scrollback).
    start = floor === 0 && covered > 0 ? 0 : floor + 1
    // Paint-at-least-once: extend the window over any row that has never
    // been mounted. A row the window skips keeps only its terminal/scrollback
    // copy — a row that was never painted has NO copy anywhere, so preset
    // history (session resume, repro-inline-scrollback's #39 family) would
    // vanish from the user's scrollback. Extending mounts everything above
    // on the first frame (topPad 0, full paint), then the set fills and the
    // window tightens to the tail.
    // MAIN-SCREEN ONLY (historyPaintEnabled): the alt-screen has no
    // scrollback — a row outside the window has no "copy" to preserve, and
    // mounting the whole fold window on open lexed/highlighted/laid out
    // hundreds of markdown rows the user never sees (measured: 4.3s of
    // saturated main thread before first paint on a 960-row session; the
    // virtualization window re-mounts rows on demand as they scroll in).
    // FRAME-BUDGETED: mounting the whole window in ONE commit saturated the
    // main thread for seconds (measured 6s wall with ZERO frames in the
    // first second on an 800-row inline open — every input queued behind
    // the React render). Extend in batches of ~2 viewports of measured
    // height per commit instead; the pending-batch effect schedules the
    // next slice, so the app paints, drains input, and stays interactive
    // while history streams in above the fold (opencode-style progressive
    // transcript hydration; the terminal accepts rows whenever they land).
    const paintedOnce = paintedOnceRef.current
    let paintPending = false
    if (historyPaintEnabled) {
      // Persistent batch edge: the sticky floor-walk RESETS start to the
      // tail every frame, so a per-frame budget walk from `start` re-spends
      // its whole budget on already-painted rows and never reaches deeper
      // unpainted ones (measured: an infinite 0.3ms/frame batch loop).
      // Remember how far painting has advanced; each batch extends THAT
      // edge upward by the budget.
      if (paintEdgeRef.current < 0) paintEdgeRef.current = start
      let firstUnpainted = -1
      for (let i = 0; i < paintEdgeRef.current; i++) {
        if (!paintedOnce.has(visibleRows[i]!.id)) {
          firstUnpainted = i
          break
        }
      }
      if (firstUnpainted !== -1) {
        // Budget: extend the paint edge upward by ~half a viewport of
        // measured content per commit (height estimates; unknown rows fall
        // back to DEFAULT_ROW_HEIGHT and over-mount slightly — harmless).
        // Measured: larger batches (2 viewports) put 50ms+ of first-wrap
        // yoga into one frame; half a viewport keeps batches near the
        // 16ms frame budget while still finishing an 800-row open in
        // well under two seconds of background batches.
        let budget = Math.min(viewport, termRows) / 2 + OVERSCAN_LINES
        let j = paintEdgeRef.current
        while (j > firstUnpainted && budget > 0) {
          j--
          budget -= heightOf(visibleRows[j]!)
        }
        paintEdgeRef.current = j
        start = Math.min(start, j)
        paintPending = j > 0
      }
    } else {
      paintEdgeRef.current = -1
    }
    paintPendingRef.current = paintPending
    // A known stale height must be measured again so its spacer follows the
    // new layout. A missing entry was never measured or aged out of the cache;
    // pulling it back into the window would evict another row in its place.
    // Streaming rows settle to a fresh measurement when their stream ends.
    for (let i = 0; i < start; i++) {
      if (visibleRows[i]!.streaming === true) continue
      const rowId = visibleRows[i]!.id
      if (heightsRef.current.get(rowId)?.height === 0) {
        start = i
        break
      }
    }
    // Expansion hold — AFTER the extension so it tracks the FINAL window:
    // never tighten past a widen until a frame with that layout has been
    // flushed (getTerminalFlushTick advanced since the widen). A mount
    // followed by the measure-tick re-render that drops the row paints only
    // the DROPPED layout, and the row's painted-once mark (set at the first
    // commit) is a lie; holding until the flush makes the mark real.
    if (
      lastStartRef.current >= 0 &&
      start > lastStartRef.current &&
      getTerminalFlushTick() === holdFlushTickRef.current
    ) {
      start = lastStartRef.current
    }
    if (lastStartRef.current < 0 || start < lastStartRef.current) {
      holdFlushTickRef.current = getTerminalFlushTick()
    }
    lastStartRef.current = start
  }
  // Tail-side invalidated-height extension (see the start-side loop above
  // for the rationale and both guards): rows BELOW the window whose height
  // was just invalidated remount to re-measure, so bottomPad keeps real
  // geometry while the user reads scrolled-up content and the tail streams.
  // Runs for non-sticky views; sticky mounts the tail anyway. Streaming
  // rows are skipped — THIS loop is the measured hot path of the
  // read-while-streaming stall (the streaming tail row sits below the
  // window and invalidated per chunk).
  for (let i = end; i < visibleRows.length; i++) {
    if (visibleRows[i]!.streaming === true) continue
    const rowId = visibleRows[i]!.id
    if (heightsRef.current.get(rowId)?.height === 0) end = i + 1
  }
  if (forceMountRowId !== undefined && forceMountRowId !== null) {
    const idx = visibleRows.findIndex(row => row.id === forceMountRowId)
    if (idx !== -1) {
      start = Math.min(start, idx)
      end = Math.max(end, idx + 1)
    }
  }
  // The failure footnote is row content, not a seek request. Pinning its
  // row also mounted EVERY later tool card until the trajectory was opened,
  // defeating virtualization for the rest of a tool-heavy conversation.
  // It reappears when scrolled into view; only forceMountRowId widens for a seek.
  const topPad = offsets[start] ?? 0
  const mountedBottom = end < visibleRows.length ? offsets[end] : total
  const bottomPad = total - mountedBottom
  noteListGeometry({
    start,
    end,
    topPad,
    bottomPad,
    total,
    base,
    sticky,
    pending,
    viewport,
    termRows,
    columns,
    rowCount: visibleRows.length,
  })

  // New-messages pill count: rows past the seen-anchor whose top edge is
  // still below the viewport bottom. Same rows-space math as the window
  // (offsets are rows-space, scrollTop content-space — subtract the header
  // base). Decrements as the user scrolls down through the new rows; 0 once
  // every new row has appeared on screen. Reported post-commit (parent
  // setState with an unchanged value is a React no-op, so the per-render
  // effect only re-renders on actual count changes).
  let unseenCount = 0
  if (newSinceRowId !== null && newSinceRowId !== undefined) {
    const firstNew = visibleRows.findIndex(row => row.id > newSinceRowId)
    if (firstNew !== -1) {
      const seenBottom = scrollTop + viewport - base
      for (let i = firstNew; i < visibleRows.length; i++) {
        if (offsets[i]! >= seenBottom) unseenCount++
      }
    }
  }
  const lastUnseenReportRef = React.useRef(-1)
  React.useEffect(() => {
    if (unseenCount !== lastUnseenReportRef.current) {
      lastUnseenReportRef.current = unseenCount
      onUnseenCount?.(unseenCount)
    }
  })

  // Conversation timeline snapshot: one entry per user turn (stable id +
  // content-space text top + preview), plus the viewport-derived targets
  // consumed by BOTH the sticky prompt header (active) and the transcript
  // turn rail (active highlight, ▲/▼). Top-anchored semantics (Grok
  // timeline): active = the LAST turn whose prompt top is at-or-above the
  // viewport top — the turn whose content owns the top row, "the turn
  // being read" — with the first turn standing in while pre-turn content
  // (logo / loaded-context) owns the top. The highlight moves only when a
  // turn boundary crosses the viewport top, never when a later prompt
  // merely becomes visible lower on screen, so it cannot leap when
  // nudging off the bottom and the header/rail can never disagree. The
  // projected top (scrollTop + pending) is used so boundary crossings
  // register during wheel bursts, not one drain frame late. Same
  // rows-space math as the mount window (offsets are rows-space,
  // scrollTop content-space — add the header base). downId additionally
  // requires the turn's top ≤ maxScroll: the renderer clamps scrollTop
  // there, so a turn past it could never own the top row, and naming it
  // would make ▼ repeat itself forever (the stuck-▼ bug). Reported
  // post-commit, only when the signature changes.
  let timelineTurns: TimelineTurn[] = []
  let activeTurnIndex: number | null = null
  let pinnedTurnIndex: number | null = null
  let upTurnIndex: number | null = null
  let downTurnIndex: number | null = null
  const timelineMemoRef = React.useRef<{ key: string; turns: TimelineTurn[] } | null>(null)
  {
    // Split into (a) a GEOMETRY-memoized turns list and (b) a per-frame
    // allocation-free target scan. Before the split this block rebuilt on
    // EVERY scroll tick: an 800-object turns array, an 800-entry
    // measuredTops Map, and the report effect's turns.map().join('|')
    // signature — several hundred KB of churn per second of scrolling on a
    // tool-heavy session.
    //
    // (a) turns/tops/folded change ONLY when geometry changes: row heights
    // (heightsVersion — bumped at every heightsRef mutation), the visible
    // window's content (visGen — bumped when the visibleRows cache
    // rebuilds), the measured header base, or the rows array growing. Key
    // on those and the language used by image-only previews.
    const memo = timelineMemoRef.current
    const memoKey = `${visGenRef.current}:${heightsVersionRef.current}:${base}:${rows.length}:${columns}:${lang}`
    if (memo === null || memo.key !== memoKey) {
      cacheStats.timelineMemoRebuilds++
      const previewCache = previewCacheRef.current
      if (previewCache.size > 2000) previewCache.clear()
      // Measured tops for turns INSIDE the fold window (user rows are never
      // filtered by the thinking toggle, so a user row absent from
      // visibleRows is exactly a folded one).
      const measuredTops = new Map<number, number>()
      for (let i = 0; i < visibleRows.length; i++) {
        const row = visibleRows[i]!
        if (!isTurnRow(row)) continue
        measuredTops.set(row.id, base + offsets[i]! + (margins.get(row.id) === true ? 1 : 0))
      }
      // Walk ALL rows (not the fold window): the rail must cover the whole
      // conversation — a tool-heavy session packs 300 rows into a handful
      // of turns, and window-only turns made the rail show "2-3 nodes".
      // Folded turns carry folded:true + top:-1; their tops are unknown
      // until revealed (they are all ABOVE the viewport, so active/down
      // over measured turns is unaffected; ▲ may name a folded turn — its
      // click goes through the reveal path, not scrollTo).
      const turns: TimelineTurn[] = []
      for (const row of rows) {
        if (!isTurnRow(row)) continue
        let cached = previewCache.get(row.id)
        const imageCount = row.images?.length ?? 0
        if (cached === undefined || cached.len !== row.text.length || cached.imageCount !== imageCount || cached.lang !== lang) {
          cached = {
            len: row.text.length,
            imageCount,
            lang,
            preview: row.text === '' && imageCount > 0
              ? t('transcript-image-message', { count: imageCount })
              : clipPreview(row.text),
          }
          previewCache.set(row.id, cached)
        }
        const textTop = measuredTops.get(row.id)
        if (textTop !== undefined) {
          turns.push({ id: row.id, top: textTop, preview: cached.preview })
        } else {
          turns.push({ id: row.id, top: -1, preview: cached.preview, folded: true })
        }
      }
      timelineMemoRef.current = { key: memoKey, turns }
    } else {
      cacheStats.timelineMemoHits++
    }
    timelineTurns = timelineMemoRef.current!.turns
    // (b) per-frame target scan — pure integer comparisons over the
    // memoized list; viewTop is projected (scrollTop + pending) so
    // boundary crossings register during wheel bursts, not one drain
    // frame late. downId additionally requires top ≤ maxScroll: the
    // renderer clamps scrollTop there, so a turn past it could never own
    // the top row, and naming it would make ▼ repeat itself forever.
    const viewTop = scrollTop + pending
    const maxScroll = Math.max(0, (scrollHandle?.getScrollHeight() ?? 0) - viewport)
    for (let i = 0; i < timelineTurns.length; i++) {
      const t = timelineTurns[i]!
      if (t.folded === true) {
        // Above the fold ⇒ strictly above the viewport: a legal ▲ target.
        upTurnIndex = i
        continue
      }
      if (t.top <= viewTop) activeTurnIndex = i
      if (t.top < viewTop) upTurnIndex = i
      if (downTurnIndex === null && t.top > viewTop && t.top <= maxScroll) {
        downTurnIndex = i
      }
    }
    if (timelineTurns.length > 0 && activeTurnIndex === null) activeTurnIndex = 0
    if (activeTurnIndex !== null) {
      const active = timelineTurns[activeTurnIndex]!
      if (active.folded === true || active.top < viewTop) pinnedTurnIndex = activeTurnIndex
    }
  }
  const timeline: TimelineSnapshot = {
    turns: timelineTurns,
    activeId: activeTurnIndex === null ? null : timelineTurns[activeTurnIndex]!.id,
    pinnedId: pinnedTurnIndex === null ? null : timelineTurns[pinnedTurnIndex]!.id,
    upId: upTurnIndex === null ? null : timelineTurns[upTurnIndex]!.id,
    downId: downTurnIndex === null ? null : timelineTurns[downTurnIndex]!.id,
  }
  const lastTimelineReportRef = React.useRef<TimelineSnapshot | null>(null)
  React.useEffect(() => {
    // Value-level dedup, not geometry-key-level: the memo key pins to
    // heightsVersion, which a GROWING streamed row bumps on every commit,
    // so a key-pinned signature re-reports an identical snapshot every
    // commit of a long stream. Each report is a setState dispatched into
    // Chat from this passive effect; it lands as pending residue at commit
    // end, keeping the commit dirty and feeding React's nested-update
    // counter (50 consecutive dirty commits → error #185, the beta.3
    // crash). The O(turns) compare below is integer/string-reference
    // compares only — cheap next to the joined-string signature the memo
    // key replaced, and it fires exactly when the snapshot content changes.
    const prev = lastTimelineReportRef.current
    if (
      prev !== null &&
      prev.activeId === timeline.activeId &&
      prev.pinnedId === timeline.pinnedId &&
      prev.upId === timeline.upId &&
      prev.downId === timeline.downId &&
      prev.turns.length === timeline.turns.length &&
      prev.turns.every((t, i) => {
        const n = timeline.turns[i]!
        return t.id === n.id && t.top === n.top && t.folded === n.folded && t.preview === n.preview
      })
    ) return
    lastTimelineReportRef.current = timeline
    onTimeline?.(timeline)
  })

  // Scroll anchoring, commit half of the render-time pass above.
  // Post-commit: measure mounted rows, derive the content-space base from
  // the first mounted row's Yoga top, and clamp render-time scrollTop to the
  // mounted coverage so burst scrolls never show blank spacer.
  React.useLayoutEffect(() => {
    let changed = false
    for (let i = start; i < end; i++) {
      const row = visibleRows[i]!
      const element = localRefs.current.get(row.id)
      if (element === undefined) continue
      paintedOnceRef.current.add(row.id)
      const height = element.yogaNode?.getComputedHeight()
      if (height === undefined || height <= 0) continue
      const cached = heightsRef.current.get(row.id)
      if (cached?.height === height) continue
      if (cached === undefined) {
        if (heightsRef.current.size >= HEIGHTS_CACHE_MAX) {
          const oldest = heightsRef.current.keys().next().value
          if (oldest !== undefined) heightsRef.current.delete(oldest)
        }
        heightsRef.current.set(row.id, { height, signature: rowSignature(row).slice() })
      } else {
        cached.height = height
      }
      heightsVersionRef.current++
      changed = true
    }
    const firstMounted = visibleRows[start]
    // oxlint-disable-next-line typescript/no-unnecessary-condition -- runtime guard: empty list window
    const firstEl = firstMounted ? localRefs.current.get(firstMounted.id) : undefined
    const top = firstEl?.yogaNode?.getComputedTop()
    if (top !== undefined) {
      const measured = top - (offsets[start] ?? 0)
      if (baseRef.current !== measured) {
        baseRef.current = measured
        changed = true
      }
    }
    if (scrollHandle) {
      // Fresh bounds must move with a prefix's real height, too: an estimated
      // max can otherwise clamp away a positive correction larger than overscan.
      const mountedTop = top ?? base + topPad
      const lastMounted = visibleRows[end - 1]
      const lastYoga = lastMounted ? localRefs.current.get(lastMounted.id)?.yogaNode : undefined
      const mountedEnd = lastYoga === undefined
        ? base + mountedBottom
        : lastYoga.getComputedTop() + lastYoga.getComputedHeight()
      if (sticky || (start === 0 && end >= visibleRows.length)) {
        // Sticky still needs the MIN clamp: the first wheel-up breaks sticky
        // on the DOM (ScrollBox.scrollBy) several frames before React
        // commits a new mount window, and the drain frames in between paint
        // unmounted spacer rows as a blank band. Clamping to the currently
        // mounted top shows the edge content until React catches up - same
        // behavior as the steady-state scroll path. The MAX clamp stays
        // disabled: sticky follow pushes scrollTop to each frame's new
        // maxScroll, which a stale mounted max would clamp away.
        const min = start > 0 ? Math.max(0, mountedTop - viewport) : undefined
        scrollHandle.setClampBounds(min, undefined)
      } else {
        // With no top spacer, the mounted header must remain reachable at Home.
        const min = start > 0 ? Math.max(0, mountedTop - viewport) : 0
        // Upper clamp only while unmounted content remains below the window
        // (bottomPad spacer): it exists to pin the paint to the mounted edge
        // during burst scrolls that outrun React's window re-render. Once the
        // tail is fully mounted (bottomPad 0) there IS no unmounted gap — the
        // estimated `mountedBottom` can sit a line short of the real Yoga
        // extent (engine flex-basis cache vs final child layout drift, see
        // render-node-to-output's scrollHeight floor), and an estimated clamp
        // would then cull the last line at every non-sticky paint — the
        // scrolled-away-and-back tail loss. Leave the max open; the renderer
        // still caps at the frame's real maxScroll.
        scrollHandle.setClampBounds(
          min,
          bottomPad <= 0 ? undefined : Math.max(min, mountedEnd - viewport),
        )
      }
      // Yoga is fresh even when this render retained an old height estimate.
      // Refine the prediction before paint, not on the later measure tick, and
      // recheck input intent in case scrolling moved between render and commit.
      const anchorBase = baseRef.current ?? base
      let anchoredTop = scrollHandle.getScrollTop()
      if (
        prevAnchor !== null && prevAnchor.top <= prevAnchor.scrollTop &&
        visibleRows[prevAnchor.index]?.id === prevAnchor.id &&
        !scrollHandle.isSticky() && scrollHandle.getPendingDelta() === 0 &&
        anchoredTop === prevAnchor.scrollTop
      ) {
        const measuredTop = localRefs.current.get(prevAnchor.id)?.yogaNode?.getComputedTop()
        const correction = measuredTop === undefined ? anchorCorrection : prevAnchor.top - measuredTop
        if (correction !== 0) {
          scrollHandle.anchorBy(-correction)
          anchoredTop = scrollHandle.getScrollTop()
        }
      } else if (anchorCorrection !== 0) {
        changed = true
      }
      // Pick and record in the same fresh coordinates as the correction.
      // Recording old offsets after a fresh read would consume that delta again.
      let pick = start
      let pickedTop = anchorBase + (offsets[start] ?? 0)
      for (let i = start; i < end; i++) {
        const row = visibleRows[i]!
        const rowTop = localRefs.current.get(row.id)?.yogaNode?.getComputedTop() ?? anchorBase + (offsets[i] ?? 0)
        if (i === start || rowTop <= anchoredTop) {
          pick = i
          pickedTop = rowTop
        }
        if (rowTop > anchoredTop) break
      }
      const picked = visibleRows[pick]
      anchorRef.current = picked === undefined
        ? null
        : { id: picked.id, index: pick, top: pickedTop, scrollTop: anchoredTop }
    }
    if ((changed || growingStreamNeedsMeasure) && measureTimerRef.current === null) {
      // Layout corrections can cascade for many rows. Yield to the next
      // macrotask so React does not count the valid convergence as nested
      // updates when a streaming/reveal commit is already in flight.
      measureTimerRef.current = setTimeout(() => {
        measureTimerRef.current = null
        noteFrameCause('measure')
        setMeasureTick(t => t + 1)
      }, 0)
    }
    // History-paint continuation (main-screen open): more never-painted
    // batches remain — schedule the next slice on the macrotask queue so
    // pending input events (wheel, keys) drain between batches and the app
    // stays interactive while preset history streams in. A timeout of 0 is
    // enough: each batch's mount+measure work is bounded (~2 viewports),
    // unlike the previous single-commit full mount that saturated the main
    // thread for seconds.
    if (paintPendingRef.current && paintTimerRef.current === null) {
      paintTimerRef.current = setTimeout(() => {
        paintTimerRef.current = null
        if (!paintPendingRef.current) return
        noteFrameCause('measure')
        setMeasureTick(t => t + 1)
      }, 0)
    }
  })

  // useCallback: the reference feeds MemoRow's shallow compare; a fresh
  // closure per render would defeat every row's memo.
  const setRowRef = React.useCallback((rowId: number, el: DOMElement | null): void => {
    if (el) localRefs.current.set(rowId, el)
    else localRefs.current.delete(rowId)
    registerRowRef?.(rowId, el)
  }, [registerRowRef])

  return (
    <>
      {hasOlderOrFolded && (
        <ClickableDivider title={t('load-earlier')} onClick={onLoadOlder} />
      )}
      {!showAll && hiddenCount > 0 && (
        <ClickableDivider title={t('show-previous-messages', { n: hiddenCount, key: primaryComboString('showAll') })} onClick={onToggleAll} />
      )}
      {topPad > 0 && <Box height={topPad} flexShrink={0} />}
      {visibleRows
        .slice(start, end)
        .map((row) => {
        // The pre-pass result keeps windowed rows at full-mount
        // spacing; only the very first row of the whole list has none.
          const marginTopOnTurn = margins.get(row.id) === true
          const tool = row.tool
          const subagent = row.kind === 'subagent' ? row.subagent : undefined
          const job = row.kind === 'job' ? row.job : undefined
          const jobGroup = row.kind === 'job' ? row.jobGroup : undefined
          const revealVersion = smoothStreaming && row.kind === 'tool' && row.fresh === true &&
            row.tool?.status === 'running' && row.tool.resultView === undefined
            ? getRevealVersion()
            : 0
          // Smooth reveal feeds the SAME flattened text prop a chunk feeds,
          // and keeps the streaming layout alive until the reveal catches up
          // (settling mid-reveal must not snap — a one-shot non-streaming
          // delivery still paints as a flow).
          let displayText = row.text
          let displayStreaming = row.streaming === true
          if (row.kind === 'assistant' && smoothStreaming) {
            const stripped = assistantDisplayText(row)
            displayText = revealTextOf(scopeRevealKey(revealScope, transcriptRowIdentity(row)), stripped, {
              enabled: true,
              active: displayStreaming || row.fresh === true,
            })
            displayStreaming = displayStreaming || displayText.length !== stripped.length
          } else if (row.kind === 'assistant') {
            displayText = assistantDisplayText(row)
          } else if (row.kind === 'reasoning' && smoothStreaming) {
            displayText = revealTextOf(scopeRevealKey(revealScope, transcriptRowIdentity(row)), row.text, { enabled: true, active: displayStreaming })
          }
          return (
            <MemoRow
              key={row.id}
              rowId={row.id}
              kind={row.kind}
              text={displayText}
              compactSummaryPreview={row.compactPreview}
              interruptBackend={row.interruptBackend}
              images={row.images}
              textFull={row.kind === 'reasoning' ? row.text : undefined}
              executionTarget={row.executionTarget}
              selectionAttached={row.selectionAttached}
              sender={teamSenderOf(row)}
              streaming={displayStreaming}
              thinkingOpen={row.thinkingOpen === true}
              durationMs={row.durationMs}
              reasoningTokens={row.reasoningTokens}
              time={row.time}
              marginTopOnTurn={marginTopOnTurn}
              isSelected={selectedId === row.id}
              isExpanded={expandedRows.has(row.id)}
              expanded={expanded}
              model={model}
              diffLayout={diffLayout}
              thinkingFold={thinkingFold}
              toolBackground={toolBackground}
              foldTerminalCommand={foldTerminalCommand}
              smoothStreaming={smoothStreaming}
              fresh={row.fresh === true}
              revealVersion={revealVersion}
              toolRevealOwner={tool === undefined ? undefined : transcriptRowIdentity(row)}
              activityFrames={activityFrames}
              background={rowBackground(row.id)}
              toolCallId={tool?.callId}
              toolName={tool?.name}
              toolArgsText={tool?.argsText}
              toolArgsFull={tool?.argsFull}
              toolStatus={tool?.status}
              toolResultText={tool?.resultText}
              toolResultFull={tool?.resultFull}
              toolErrorText={tool?.errorText}
              toolFootnote={failureHintRowId === row.id ? failureHint : undefined}
              toolCallView={tool?.callView}
              toolResultView={tool?.resultView}
              toolStartedAt={tool?.startedAt}
              toolDurationMs={tool?.durationMs}
              toolSourceFolded={row.folded === true}
              toolLiveOutput={tool?.liveOutput}
              toolLiveOutputDropped={tool?.liveOutputDropped}
              fullscreen={fullscreen}
              turnUsage={row.turnUsage}
              subagent={subagent}
              job={job}
              jobGroup={jobGroup}
              onToggleRow={onToggleRow}
              onToggleStreamView={onToggleStreamView}
              streamViewToggled={streamViewToggledRows.has(row.id)}
              onOpenSubagent={onOpenSubagent}
          onOpenSubagentView={onOpenSubagentView}
              onOpenJobs={onOpenJobs}
              onWatchJobOutput={onWatchJobOutput}
              onOpenFile={onOpenFile}
              onPreviewFile={onPreviewFile}
              sessionCwd={sessionCwd}
              onPreviewImage={onPreviewImage}
              suppressImageGraphics={suppressImageGraphics}
              setRowRef={setRowRef}
            />
          )
        })}
      {bottomPad > 0 && <Box height={bottomPad} flexShrink={0} />}
    </>
  )
}

// --- per-row memoization ---------------------------------------------------
// channel.ts mutates rows in place (`text += chunk`, `tool.status = ...`),
// so row-object identity can never detect an update. MemoRow flattens every
// rendered field into primitive props: React.memo's default shallow compare
// then sees each mutation as a changed string/number, while an untouched
// row compares equal in O(1) and skips render + reconciler diff entirely.
// Before this, every streamed chunk re-rendered every mounted row (~30-40
// in the virtualization window) and re-ran each row's markdown pipeline —
// the dominant long-session jank source.
type MemoRowProps = {
  compactSummaryPreview?: string
  rowId: number
  kind: ChatRow['kind']
  text: string
  interruptBackend?: string
  images: readonly TranscriptImage[] | undefined
  /** Reasoning rows: the FULL un-revealed text — the live three-line preview
   *  ticker follows the newest arrived content (never the reveal), while the
   *  expanded body shows the revealed slice in `text`. */
  textFull?: string
  executionTarget: string | undefined
  /** IDE selection indicator (user rows): rendered above the prompt bubble. */
  selectionAttached: ChatRow['selectionAttached']
  sender: ChatRow['sender']
  /** Session cwd for the indicator's display-path relativization (T-FIX-01). */
  sessionCwd: string | undefined
  streaming: boolean
  thinkingOpen: boolean
  durationMs: number | undefined
  /** Estimated thinking tokens of a count-only reasoning row. */
  reasoningTokens: number | undefined
  time: number | undefined
  marginTopOnTurn: boolean
  isSelected: boolean
  isExpanded: boolean
  expanded: boolean
  model: string
  /** Edit/Write diff presentation preference (forwarded to tool cards). */
  diffLayout: 'auto' | 'split' | 'unified'
  /** Smooth streaming reveal (forwarded to thinking/tool renderers). */
  smoothStreaming: boolean
  /** Live-arrived row flag (drives tool-card reveal participation). */
  fresh: boolean
  /** Version tick for active tool reveal; 0 keeps settled rows memoized. */
  revealVersion: number
  toolRevealOwner?: object
  thinkingFold: 'preview' | 'full'
  toolBackground: ToolBackground
  /** Terminal-card header folding (forwarded to tool cards). */
  foldTerminalCommand: boolean
  /** Working-activity preset name; drives the subagent card's running glyph. */
  activityFrames: string | undefined
  background: 'messageActionsBackground' | undefined
  // ToolRow, flattened: the channel writes status/result fields in place,
  // so passing the object itself would make mutations invisible to memo.
  toolCallId: string | undefined
  toolName: string | undefined
  toolArgsText: string | undefined
  toolArgsFull: string | undefined
  toolStatus: ToolRow['status'] | undefined
  toolResultText: string | undefined
  toolResultFull: string | undefined
  toolErrorText: string | undefined
  /** Trajectory footnote, present on at most one row (the newest failure). */
  toolFootnote: string | undefined
  /** Presentation views are set-once stable refs (creation / settle), so a
   *  plain ref compare stays correct under the in-place mutation model. */
  toolCallView: ToolCallView | undefined
  toolResultView: ToolResultView | undefined
  toolStartedAt: number | undefined
  toolDurationMs: number | undefined
  /** Row-level source fold (window cap dropped full payloads): the expanded
   *  card discloses preview-only instead of passing it off as full text. */
  toolSourceFolded: boolean
  /** Live output tail of a running call (a string: every new chunk is a
   *  new value, so only that card's memo misses) and its dropped count. */
  toolLiveOutput: string | undefined
  toolLiveOutputDropped: number | undefined
  /** Fullscreen layout (running cards show more live output lines). */
  fullscreen: boolean
  /** Turn-summary payload (kind === 'turn-summary'); set-once immutable
   *  ref created at turn.end, so a plain ref compare is complete. */
  turnUsage: TurnUsageSummary | undefined
  // SubagentRow, stable ref (subagent lifecycle events update the store, not
  // the row ref itself, so a plain ref compare stays correct).
  subagent: SubagentRow | undefined
  // JobRow, same update contract as SubagentRow (replaced per job commit).
  job: JobRow | undefined
  /** Group decoration for a run of consecutive job cards (see JobGroupRow). */
  jobGroup: JobGroupRow | undefined
  onToggleRow: (rowId: number) => void
  /** 流式 reasoning 行在三行预览/全文间切换；落定行用 onToggleRow。 */
  onToggleStreamView: (rowId: number) => void
  /** 是否反转该流式行的 thinkingFold 默认视图。 */
  streamViewToggled: boolean
  onOpenSubagent: ((agentId: string) => void) | undefined
  onOpenSubagentView: ((agentId: string, rowId: number) => void) | undefined
  onOpenJobs: ((focusId?: string) => void) | undefined
  onWatchJobOutput: ((id: string) => () => void) | undefined
  onOpenFile: ((path: string) => void) | undefined
  onPreviewFile: ((path: string) => void) | undefined
  onPreviewImage: ((image: TranscriptImage) => void) | undefined
  suppressImageGraphics: boolean
  setRowRef: (rowId: number, el: DOMElement | null) => void
}

/** Load-earlier / show-previous divider row with a mouse hover tint — the
 *  clickability is otherwise invisible (audit C-04). */
function ClickableDivider({ title, onClick }: { title: string; onClick?: () => void }): React.ReactNode {
  const [hovered, setHovered] = useState(false)
  return (
    <Box
      marginTop={1}
      onClick={onClick}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      backgroundColor={hovered ? 'userMessageBackgroundHover' : undefined}
    >
      <Divider title={title} />
    </Box>
  )
}

function TranscriptRow({
  rowId,
  kind,
  text,
  compactSummaryPreview,
  interruptBackend,
  images,
  textFull,
  executionTarget,
  selectionAttached,
  sender,
  sessionCwd,
  streaming,
  thinkingOpen,
  durationMs,
  reasoningTokens,
  time,
  marginTopOnTurn,
  isSelected,
  isExpanded,
  expanded,
  model,
  diffLayout,
  smoothStreaming,
  fresh,
  revealVersion,
  toolRevealOwner,
  thinkingFold,
  toolBackground,
  foldTerminalCommand,
  activityFrames,
  background,
  toolCallId,
  toolName,
  toolArgsText,
  toolArgsFull,
  toolStatus,
  toolResultText,
  toolResultFull,
  toolErrorText,
  toolFootnote,
  toolCallView,
  toolResultView,
  toolStartedAt,
  toolDurationMs,
  toolSourceFolded,
  toolLiveOutput,
  toolLiveOutputDropped,
  fullscreen,
  turnUsage,
  subagent,
  job,
  jobGroup,
  onToggleRow,
  onToggleStreamView,
  streamViewToggled,
  onOpenSubagent,
  onOpenSubagentView,
  onOpenJobs,
  onWatchJobOutput,
  onOpenFile,
  onPreviewFile,
  onPreviewImage,
  suppressImageGraphics,
  setRowRef,
}: MemoRowProps): React.ReactNode {
  const ref = React.useCallback(
    (el: DOMElement | null): void => {
      setRowRef(rowId, el)
    },
    [setRowRef, rowId],
  )
  // 可折叠行（工具卡/思考/compact 摘要）共用：点击切换展开，全宽行右侧
  // 空白（屏幕缓冲未写入单元格）不触发——点击空白想选字/拖拽时不再误触
  // 展开/收起（审计 C-03/cellIsBlank 零消费）。纯文本行（user/assistant）
  // 平时不可点：转录是阅读区（用户反馈），折叠语义留给带视觉指示的行——
  // 唯一例外是**被折叠的超长单行**：那时整行就是展开开关（见 foldClickable）。
  const foldOnClick = React.useCallback((event: ClickEvent): void => {
    if (event.cellIsBlank) return
    onToggleRow(rowId)
  }, [onToggleRow, rowId])
  // 当前回合仍展开的 reasoning 行：点击在三行预览/全文间切换。它反转
  // thinkingFold 的默认值，回合落定后语义自动回到 foldOnClick。
  const streamViewOnClick = React.useCallback((event: ClickEvent): void => {
    if (event.cellIsBlank) return
    onToggleStreamView(rowId)
  }, [onToggleStreamView, rowId])
  // 任务组：点击组头行折叠/展开整组（与工具卡的折叠同一套手势：行点击 =
  // expandedRows 切换，Ctrl+O 展开全部）。
  const toggleJobGroup = React.useCallback((): void => {
    onToggleRow(rowId)
  }, [onToggleRow, rowId])
  // 子代理卡：点击打开详情场景（不是折叠）。
  const openSubagent = React.useCallback(() => {
    if (subagent !== undefined) onOpenSubagent?.(subagent.agentId)
  }, [onOpenSubagent, subagent])
  // compact 摘要折叠行 hover 轻指示（∴ 提亮，不刷背景）。
  const [compactHovered, setCompactHovered] = useState(false)

  // Long single lines are clipped before layout (utils/fold-long-lines.ts):
  // one 300k-char paste or minified-JS line otherwise wraps into thousands of
  // visual rows and that per-frame wrap — not the row count — dominates the
  // frame. Ctrl+O (global) AND a row click (per-row, the same `expandedRows`
  // gesture message-selection mode uses) both paint the raw text again.
  // Reasoning rows are deliberately excluded: their preview is already a fixed
  // three-row ticker. Tool cards fold inside their own header/body
  // (AssistantToolUseMessage), whose text never rides this prop.
  // `lang` is a dependency because the fold marker is localized: a row that
  // re-renders unchanged after /lang must not keep the previous language.
  const lang = getLang()
  const foldable = kind !== 'reasoning' && kind !== 'tool'
  const folded = React.useMemo(
    () => (foldable ? foldLongLines(text) : { text, hiddenChars: 0, foldedLines: 0 }),
    [foldable, text, lang],
  )
  const displayText = expanded || isExpanded ? text : folded.text
  // Mouse toggle: only a row that ACTUALLY hides something is clickable (an
  // ordinary message stays inert so plain clicks and drag-selection keep
  // working there). A streaming row is clickable too — the same contract the
  // tool card has while running: the click paints the full ARRIVED text, and
  // the reveal keeps growing it.
  const foldClickable = foldable && folded.hiddenChars > 0

  switch (kind) {
    case 'user':
      return (
        <Box flexDirection="column" ref={ref} preferHyperlinks onClick={foldClickable ? foldOnClick : undefined}>
          {selectionAttached && (
            <Text dimColor>
              {'⧉ '}{t('selection-attached', {
                lines: selectionAttached.lines,
                count: selectionAttached.lines,
                path: displaySelectionPath(selectionAttached.path, sessionCwd),
              })}
            </Text>
          )}
          {text !== '' && sender !== undefined && (
            <TeamMessageBubble
              sender={sender}
              text={displayText}
              marginTopOnTurn={marginTopOnTurn}
              isSelected={isSelected}
            />
          )}
          {text !== '' && sender === undefined && (
            <UserPromptMessage
              text={displayText}
              marginTopOnTurn={marginTopOnTurn}
              isSelected={isSelected}
            />
          )}
          {images !== undefined && (
            <Box marginTop={text === '' && marginTopOnTurn ? 1 : 0}>
              <TranscriptImages images={images} onPreview={onPreviewImage} suppressGraphics={suppressImageGraphics} />
            </Box>
          )}
        </Box>
      )
    case 'assistant':
      return streaming ? (
        <Box
          alignItems="flex-start"
          flexDirection="row"
          marginTop={marginTopOnTurn ? 1 : 0}
          width="100%"
          backgroundColor={background}
          ref={ref}
          preferHyperlinks onClick={foldClickable ? foldOnClick : undefined}
        >
          <Box minWidth={2}>
            <Text color="text">●</Text>
          </Box>
          <Box flexDirection="column">
            {/* Narration was handled before reveal and measurement. */}
            <StreamingMarkdown>{displayText}</StreamingMarkdown>
            {images !== undefined && <TranscriptImages images={images} indent={0} onPreview={onPreviewImage} suppressGraphics={suppressImageGraphics} />}
          </Box>
        </Box>
      ) : (
        <Box
          width="100%"
          flexDirection="column"
          backgroundColor={background}
          ref={ref}
          preferHyperlinks onClick={foldClickable ? foldOnClick : undefined}
        >
          {expanded && (
            <Box
              flexDirection="row"
              justifyContent="flex-end"
              gap={1}
              marginTop={1}
            >
              <MessageMetadata timestamp={time} model={model} />
            </Box>
          )}
          <AssistantTextLeafRow
            text={displayText}
            marginTopOnTurn={marginTopOnTurn}
            isSelected={isSelected}
            isExpanded={isExpanded}
          />
          {images !== undefined && <TranscriptImages images={images} onPreview={onPreviewImage} suppressGraphics={suppressImageGraphics} />}
        </Box>
      )
    case 'reasoning': {
      // The setting chooses the live default; a row click reverses it. Global
      // or per-row transcript expansion always wins and shows the full text.
      const turnOpen = streaming || thinkingOpen
      const streamPreview = turnOpen && !expanded && !isExpanded &&
        (streamViewToggled ? thinkingFold === 'full' : thinkingFold === 'preview')
      return (
        <Box flexDirection="column" ref={ref}>
          <ThinkingLeafRow
            thinking={text}
            textFull={textFull}
            marginTopOnTurn={marginTopOnTurn}
            streaming={streaming}
            preview={streamPreview}
            // Settled rows keep the fold-on-settle default and expand via
            // expandedRows/Ctrl+O; a current-turn row is preview or full.
            verbose={isExpanded || expanded || (turnOpen && !streamPreview)}
            durationMs={durationMs}
            reasoningTokens={reasoningTokens}
            isSelected={isSelected}
            onClick={turnOpen ? streamViewOnClick : foldOnClick}
          />
        </Box>
      )
    }
    case 'tool': {
      if (
        toolCallId === undefined ||
        toolName === undefined ||
        toolArgsText === undefined ||
        toolStatus === undefined ||
        toolStartedAt === undefined
      ) {
        return null
      }
      // Rebuilt per render from the flattened props — cheap object literal,
      // and AssistantToolUseMessage is only reached when memo let us through.
      const tool: ToolRow = {
        callId: toolCallId,
        name: toolName,
        argsText: toolArgsText,
        argsFull: toolArgsFull,
        status: toolStatus,
        resultText: toolResultText,
        resultFull: toolResultFull,
        errorText: toolErrorText,
        callView: toolCallView,
        resultView: toolResultView,
        startedAt: toolStartedAt,
        durationMs: toolDurationMs,
        ...(toolLiveOutput === undefined ? {} : { liveOutput: toolLiveOutput }),
        ...(toolLiveOutputDropped === undefined ? {} : { liveOutputDropped: toolLiveOutputDropped }),
      }
      return (
        <Box flexDirection="column" ref={ref}>
          <ToolLeafRow
            tool={tool}
            marginTopOnTurn={marginTopOnTurn}
            verbose={isExpanded || expanded}
            isSelected={isSelected}
            isExpanded={isExpanded}
            footnote={toolFootnote}
            diffLayout={diffLayout}
            toolBackground={toolBackground}
            smoothReveal={smoothStreaming}
            revealOwner={toolRevealOwner}
            fresh={fresh}
            revealVersion={revealVersion}
            foldTerminalCommand={foldTerminalCommand}
            onClick={foldOnClick}
            onOpenFile={onOpenFile}
            onPreviewFile={onPreviewFile}
            images={images}
            onPreviewImage={onPreviewImage}
            suppressImageGraphics={suppressImageGraphics}
            sourceFolded={toolSourceFolded}
            fullscreen={fullscreen}
          />
        </Box>
      )
    }
    case 'notice':
      return (
        <Box marginTop={1} ref={ref} preferHyperlinks onClick={foldClickable ? foldOnClick : undefined}>
          <Divider title={` ${displayText} `} />
        </Box>
      )
    case 'interrupt':
      return (
        <Box marginTop={1} ref={ref}>
          <TurnInterruptedRow backendLabel={interruptBackend} />
        </Box>
      )
    case 'turn-summary':
      // The turn's closing ledger: a quiet RIGHT-aligned
      // emblem — metadata does not lead the reading flow. No top margin, it
      // belongs to the block above. width="100%" is what makes flex-end mean
      // the transcript's right margin (an auto-width row has nothing to push
      // against).
      if (turnUsage === undefined) return null
      return (
        <Box paddingLeft={2} width="100%" flexDirection="row" justifyContent="flex-end" ref={ref}>
          <TurnUsageRow usage={turnUsage} />
        </Box>
      )
    case 'local':
      // `!` mode command echo.
      return (
        <Box marginTop={1} backgroundColor={background} ref={ref} preferHyperlinks onClick={foldClickable ? foldOnClick : undefined}>
          <Text color="bashBorder">!{executionTarget ? ` [${executionTarget}]` : ''} {displayText}</Text>
        </Box>
      )
    case 'local-output':
      return (
        <Box paddingLeft={2} backgroundColor={background} ref={ref} preferHyperlinks onClick={foldClickable ? foldOnClick : undefined}>
          <Text dimColor>{displayText}</Text>
        </Box>
      )
    case 'compact':
      // The post-compaction summary defaults to a folded one-liner with a
      // text preview; Ctrl+O (global), message-selection Enter, or a click
      // reveals the full summary.
      return (
        <Box
          marginTop={marginTopOnTurn ? 1 : 0}
          paddingLeft={2}
          backgroundColor={background}
          ref={ref}
          preferHyperlinks onClick={foldOnClick}
          onMouseEnter={() => setCompactHovered(true)}
          onMouseLeave={() => setCompactHovered(false)}
        >
          {expanded || isExpanded ? (
            <Text dimColor>{text}</Text>
          ) : (
            <Text dimColor italic color={compactHovered ? 'text' : undefined}>
              <Text color={compactHovered ? 'text' : undefined}>∴</Text>
              {' '}{t('compact-summary-folded')} · {compactPreview(compactSummaryPreview ?? displayText)}{' '}
              {t('hint-expand-ctrl-o', { key: primaryComboString('transcript') })}
            </Text>
          )}
        </Box>
      )
    case 'subagent':
      if (!subagent) return null
      return (
        <Box flexDirection="column" ref={ref}>
          <SubagentMessage
            subagent={subagent}
            marginTopOnTurn={marginTopOnTurn}
            activityFrames={activityFrames}
            isExpanded={isExpanded}
            onClick={openSubagent}
            onOpenView={onOpenSubagentView === undefined ? undefined : () => onOpenSubagentView(subagent.agentId, rowId)}
          />
        </Box>
      )
    case 'job': {
      if (!job) return null
      // A grouped run renders as ONE block: the head row carries the summary
      // line, members hang off the shared rail, and a FOLDED run keeps only
      // that summary (its members were dropped from the window upstream).
      const groupHead = jobGroup !== undefined && jobGroup.head
      return (
        <Box
          flexDirection="column"
          // The head's block margin moves UP to the group (the summary line
          // is what separates the run from what precedes it); the card under
          // it must not add a second blank line.
          marginTop={groupHead && marginTopOnTurn ? 1 : 0}
          ref={ref}
        >
          {groupHead && <JobGroupHeader group={jobGroup} onToggle={toggleJobGroup} />}
          {groupHead && jobGroup.folded ? null : (
            <JobCard
              job={job}
              expanded={isExpanded !== expanded}
              onToggle={toggleJobGroup}
              marginTopOnTurn={groupHead ? false : marginTopOnTurn}
              // Clicking a card opens the panel focused on THAT job, not the roster head.
              onClick={onOpenJobs === undefined ? undefined : () => onOpenJobs(job.id)}
              onWatchOutput={onWatchJobOutput}
            />
          )}
        </Box>
      )
    }
  }
}

/** Folded compact-summary preview: whitespace flattened, capped with an
 *  ellipsis so the fold line never wraps. `limit` is terminal cells, so
 *  CJK wide chars count double and never split mid-glyph. */
function compactPreview(text: string, limit = 60): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return stringWidth(flat) <= limit ? flat : `${truncateToWidth(flat, limit - 1)}…`
}

const MemoRow = React.memo(TranscriptRow)

/**
 * The header block pinned above the transcript: the DeepSeek pixel whale
 * with the wordmark, tagline, model/effort and cwd (`LogoV2`), plus the
 * welcome line. It scrolls away with the transcript once the conversation
 * fills the viewport.
 */
export function LogoHeader({
  dshHostAvailable = true,
  model,
  effort,
  cwd,
  fontId,
  egg,
  whale = true,
  whaleIdle = true,
  whaleGirl = false,
  brand,
  starred = false,
  onStarClick,
  working = false,
  skipIntro = false,
}: {
  dshHostAvailable?: boolean
  model: string
  effort?: string | undefined
  cwd: string
  /** Big-text face pin (settings `dsh-tui.splashFont`; `undefined` leaves
   *  `LogoV2` on its date rotation). Passed through to LogoV2. */
  fontId?: string | undefined
  /** Splash holiday word swap (passed through to `LogoV2`); `null` disables
   *  the date-based egg while `undefined` keeps the production default. */
  egg?: SplashEgg | null | undefined
  whale?: boolean
  /** Idle whale behaviors + working signal (passed through to LogoV2). */
  whaleIdle?: boolean
  /** Maid portrait swap (passed through to LogoV2; settings `dsh-tui.whaleGirl`). */
  whaleGirl?: boolean
  /** 品牌档（当前后端 → `resolveBrand`；见 `branding.ts`）。 */
  brand?: Brand
  /** 求 star 标语行被点击（一键 star；host 不传则不可点）。 */
  onStarClick?: () => void
  /** 本次会话已 star（彩蛋换「捡到星星」版）。 */
  starred?: boolean
  working?: boolean
  /** Jump straight to the settled header (long-session resume: the ~3.4s
   *  opening animation competes with transcript mount batches). */
  skipIntro?: boolean
}): React.ReactNode {
  // The minimal UI drops the whole splash (whale art AND wordmark) — only the
  // transcript and a bare status bar remain.
  if (isMinimalUiMode()) return null
  return (
    <Box flexDirection="column" marginBottom={1}>
      <LogoV2 drift={dshHostAvailable ? undefined : null} model={model} effort={effort} cwd={cwd} fontId={fontId} egg={egg} whale={whale} whaleIdle={whaleIdle} whaleGirl={whaleGirl} brand={brand} starred={starred} onStarClick={onStarClick} working={working} skipIntro={skipIntro} />
    </Box>
  )
}
