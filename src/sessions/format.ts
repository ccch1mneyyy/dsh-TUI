/**
 * Session browser formatting.
 *
 * Presentation only, and deliberately outside the adapter: these are choices
 * about a terminal's width and a reader's eye, not about what a session log
 * means.
 *
 * @module @deepseek-harness-tui/dsh-tui/sessions/format
 */
import { isAbsolute, relative as pathRelative } from 'node:path'
import { sessionWorkingDirectory } from '../channel/working-directory.js'
import { sanitizeHighlightedSnippet } from '../channel/sanitize.js'
import { t } from '../i18n.js'
import { stringWidth } from '../ink/stringWidth.js'
import { getGraphemeSegmenter } from '../utils/intl.js'
import type { SessionKind, TitleSource } from '../dsh-adapter/sessions/index.js'
import type { Theme } from '../theme.js'

/**
 * Truncate to a terminal DISPLAY width, CJK-aware (a wide character costs two
 * columns).
 *
 * Used wherever the cut has to be exact: Ink's own `wrap="truncate"` appends
 * its ellipsis as soon as content is as wide as its box rather than wider,
 * which silently eats the last character of a row laid out at its natural
 * width — and a row that then reflows pushes every row below it down.
 *
 * @param text - Plain text, no ANSI.
 * @param maxWidth - Column budget, ellipsis included.
 * @returns `text` when it fits, otherwise a cut ending in `…`.
 */
export function truncateWidth(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return ''
  if (stringWidth(text) <= maxWidth) return text
  let width = 0
  let out = ''
  for (const char of text) {
    const charWidth = stringWidth(char)
    if (width + charWidth > maxWidth - 1) break
    width += charWidth
    out += char
  }
  return `${out}…`
}

/** One same-style run of a highlighted search snippet. */
export interface HighlightedSnippetSegment {
  readonly text: string
  readonly highlighted: boolean
}

/** A render-safe, display-width-clipped snippet around its first highlight. */
export interface ClippedHighlightedSnippet {
  readonly segments: readonly HighlightedSnippetSegment[]
  /** Display cells occupied by `segments`; never exceeds the requested budget. */
  readonly width: number
}

interface SnippetSpan {
  readonly text: string
  readonly start: number
  readonly end: number
  readonly cells: number
  readonly cellStart: number
  readonly cellEnd: number
}

const SNIPPET_ELLIPSIS = '…'

function joinSnippetSegments(
  highlighted: readonly boolean[],
  spans: readonly SnippetSpan[],
  from: number,
  to: number,
): HighlightedSnippetSegment[] {
  const segments: HighlightedSnippetSegment[] = []
  for (let index = from; index < to; index++) {
    const span = spans[index]!
    const flag = highlighted[index] ?? false
    const last = segments[segments.length - 1]
    if (last !== undefined && last.highlighted === flag) {
      segments[segments.length - 1] = { text: last.text + span.text, highlighted: flag }
    } else {
      segments.push({ text: span.text, highlighted: flag })
    }
  }
  return segments
}

/**
 * Clip a search snippet to a display-cell budget around its first highlight.
 *
 * The snippet is sanitized again here (the adapter already does so) so this
 * render-path helper can never emit raw ANSI/control bytes. Slicing walks
 * grapheme clusters, so wide CJK characters, emoji sequences and surrogate
 * pairs are never cut in half; a clipped side is marked with `…` and the
 * window is centred on the first highlight. Widths are terminal cells
 * (`stringWidth`), not JS string length.
 *
 * @param snippet - Sanitized (or raw, defensively re-sanitized) snippet text.
 * @param highlights - Highlight ranges over `snippet`.
 * @param maxCells - Maximum display cells for the returned segments.
 * @returns Segments and their exact display width (always `<= maxCells`).
 */
export function clipHighlightedSnippet(
  snippet: string,
  highlights: readonly { readonly start: number; readonly end: number }[],
  maxCells: number,
): ClippedHighlightedSnippet {
  // Keep non-finite budgets safe: NaN/negative mean "nothing fits", Infinity
  // means "no clipping" and must still yield a finite reported width.
  const budget = Number.isFinite(maxCells)
    ? Math.max(0, Math.floor(maxCells))
    : maxCells === Number.POSITIVE_INFINITY ? Number.POSITIVE_INFINITY : 0
  if (budget === 0) return { segments: [], width: 0 }
  const clean = sanitizeHighlightedSnippet(snippet, highlights)
  if (clean.text === '') return { segments: [], width: 0 }

  const spans: SnippetSpan[] = []
  let unitOffset = 0
  let cells = 0
  for (const { segment } of getGraphemeSegmenter().segment(clean.text)) {
    const width = Math.max(0, stringWidth(segment))
    spans.push({
      text: segment,
      start: unitOffset,
      end: unitOffset + segment.length,
      cells: width,
      cellStart: cells,
      cellEnd: cells + width,
    })
    unitOffset += segment.length
    cells += width
  }
  if (spans.length === 0) return { segments: [], width: 0 }

  const totalCells = cells
  const highlighted = spans.map(span =>
    clean.highlights.some(highlight => highlight.start < span.end && highlight.end > span.start))
  if (totalCells <= budget) {
    return { segments: joinSnippetSegments(highlighted, spans, 0, spans.length), width: totalCells }
  }

  /** Prefix truncation when no highlight is visible to anchor the window. */
  const leadingClip = (): ClippedHighlightedSnippet => {
    let used = 0
    let end = 0
    while (end < spans.length) {
      const width = spans[end]!.cells
      if (used + width > budget - 1) break
      used += width
      end += 1
    }
    if (end === 0) return { segments: [{ text: SNIPPET_ELLIPSIS, highlighted: false }], width: Math.min(1, budget) }
    const segments = joinSnippetSegments(highlighted, spans, 0, end)
    const clipped = end < spans.length
    if (clipped) segments.push({ text: SNIPPET_ELLIPSIS, highlighted: false })
    return { segments, width: used + (clipped ? 1 : 0) }
  }

  /** Cell span of the first highlight that actually covers a visible grapheme. */
  let firstHighlight: { readonly start: number; readonly end: number } | undefined
  for (const highlight of clean.highlights) {
    let first: SnippetSpan | undefined
    let last: SnippetSpan | undefined
    for (const span of spans) {
      if (highlight.start < span.end && highlight.end > span.start) {
        first ??= span
        last = span
      }
    }
    if (first !== undefined && last !== undefined) {
      firstHighlight = { start: first.cellStart, end: last.cellEnd }
      break
    }
  }
  if (firstHighlight === undefined) return leadingClip()

  const center = (firstHighlight.start + firstHighlight.end) / 2
  const tinyFallback = (): ClippedHighlightedSnippet => {
    const anchor = highlighted.findIndex(Boolean)
    const span = spans[anchor < 0 ? 0 : anchor]!
    if (span.cells <= budget) {
      return { segments: joinSnippetSegments(highlighted, spans, anchor < 0 ? 0 : anchor, (anchor < 0 ? 0 : anchor) + 1), width: span.cells }
    }
    return { segments: [{ text: SNIPPET_ELLIPSIS, highlighted: false }], width: Math.min(1, budget) }
  }

  // Initial window reserves one cell on each clipped side for an ellipsis.
  const windowCells = Math.max(1, budget - 2)
  const targetStart = Math.max(0, Math.min(Math.max(0, totalCells - windowCells), Math.floor(center - windowCells / 2)))
  const targetEnd = targetStart + windowCells
  let start = 0
  while (start < spans.length && spans[start]!.cellEnd <= targetStart) start += 1
  let end = start
  while (end < spans.length && spans[end]!.cellStart < targetEnd) end += 1
  if (start >= end) {
    start = Math.max(0, spans.findIndex(span => span.cellEnd > targetStart))
    end = Math.min(spans.length, start + 1)
  }

  // Shrink to fit the budget (including whichever side ellipses remain).
  for (;;) {
    const lead = start > 0
    const trail = end < spans.length
    const available = budget - (lead ? 1 : 0) - (trail ? 1 : 0)
    if (available < 1) return tinyFallback()
    const width = spans[end - 1]!.cellEnd - spans[start]!.cellStart
    if (width <= available) break
    if (end - start <= 1) return tinyFallback()
    const first = spans[start]!
    const last = spans[end - 1]!
    if (Math.abs(last.cellEnd - center) >= Math.abs(center - first.cellStart)) end -= 1
    else start += 1
  }

  // Use spare cells on whichever side is farther from the highlight centre.
  for (;;) {
    const lead = start > 0
    const trail = end < spans.length
    const available = budget - (lead ? 1 : 0) - (trail ? 1 : 0)
    const width = spans[end - 1]!.cellEnd - spans[start]!.cellStart
    const spare = available - width
    const before = start > 0 ? spans[start - 1]! : undefined
    const after = end < spans.length ? spans[end]! : undefined
    const canBefore = before !== undefined && before.cells <= spare
    const canAfter = after !== undefined && after.cells <= spare
    if (!canBefore && !canAfter) break
    const beforeDistance = before === undefined ? Number.NEGATIVE_INFINITY : Math.abs(center - before.cellStart)
    const afterDistance = after === undefined ? Number.NEGATIVE_INFINITY : Math.abs(after.cellEnd - center)
    if (canBefore && (!canAfter || beforeDistance >= afterDistance)) start -= 1
    else end += 1
  }

  const lead = start > 0
  const trail = end < spans.length
  const segments = joinSnippetSegments(highlighted, spans, start, end)
  if (lead) segments.unshift({ text: SNIPPET_ELLIPSIS, highlighted: false })
  if (trail) segments.push({ text: SNIPPET_ELLIPSIS, highlighted: false })
  const width = spans[end - 1]!.cellEnd - spans[start]!.cellStart + (lead ? 1 : 0) + (trail ? 1 : 0)
  return { segments, width }
}

/** A row laid out as `left`, blank columns, then `right`. */
export interface SpreadRow {
  /** The left-hand segment, cut only if it alone exceeds the row. */
  readonly left: string
  /** Blank columns between the two segments; at least one. */
  readonly gap: number
  /** The right-hand segment, cut to whatever room the left one left. */
  readonly right: string
}

/**
 * Lay out one row with its two ends pushed apart.
 *
 * Measured in COLUMNS, which is the whole reason this is a function rather
 * than three expressions at the call site. Every string it receives is
 * localized, and in Chinese a character is two columns wide — arithmetic on
 * `.length` overstates the gap by the width of the text itself, so the row
 * overflows and the terminal either wraps it (shifting every region below it
 * down a line) or clips it (silently eating the right-hand segment). Both
 * failures are invisible to an English-only test.
 *
 * The invariant, which the regression checks exhaustively: the assembled row
 * is never wider than `columns`.
 *
 * @param left - Text pinned to the start of the row.
 * @param right - Text pinned to the end, truncated when it will not fit.
 * @param columns - Total width available.
 */
export function spreadRow(left: string, right: string, columns: number): SpreadRow {
  if (columns <= 0) return { left: '', gap: 0, right: '' }
  // One column of separation is always reserved, so the two segments can never
  // run together into an unreadable single word — which means the left segment
  // yields too when the row is narrower than it is.
  const fittedLeft = truncateWidth(left, Math.max(0, columns - 1))
  const leftWidth = stringWidth(fittedLeft)
  const fittedRight = truncateWidth(right, Math.max(0, columns - leftWidth - 1))
  return {
    left: fittedLeft,
    gap: Math.max(1, columns - leftWidth - stringWidth(fittedRight)),
    right: fittedRight,
  }
}

/**
 * Keep the END of a string within a display width, CJK-aware.
 *
 * What a single-line editor does: the caret lives at the end, so that is the
 * part worth showing. Used where text the user is typing has to stay on ONE
 * row — a wrapped input row steals a line from the list and can push the row
 * below it off the bottom of the screen.
 *
 * @param text - Plain text, no ANSI.
 * @param maxWidth - Column budget, leading ellipsis included.
 * @returns `text` when it fits, otherwise `…` followed by its tail.
 */
export function tailWidth(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return ''
  if (stringWidth(text) <= maxWidth) return text
  const characters = [...text]
  let width = 0
  let out = ''
  for (let at = characters.length - 1; at >= 0; at--) {
    const character = characters[at]!
    const characterWidth = stringWidth(character)
    if (width + characterWidth > maxWidth - 1) break
    width += characterWidth
    out = character + out
  }
  return `…${out}`
}

/**
 * Elapsed time as a person would say it: `just now`, `9 hours ago`, and an
 * absolute date once "ago" stops being useful.
 *
 * The cut to an absolute date is at a week rather than a month because that is
 * roughly where a relative offset stops locating anything — "23 days ago" is a
 * number to be decoded, `Mar 3` is a memory.
 *
 * @param at - Epoch ms of the moment being described.
 * @param now - Epoch ms of the present, injectable so the formatter is a pure
 *   function and its regression does not depend on a clock.
 */
export function formatWhen(at: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - at) / 1000))
  if (seconds < 45) return t('session-when-now')
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return t('session-when-minutes', { n: minutes })
  const hours = Math.round(minutes / 60)
  if (hours < 24) return t('session-when-hours', { n: hours })
  const days = Math.round(hours / 24)
  if (days <= 7) return t('session-when-days', { n: days })
  const date = new Date(at)
  return t('session-when-date', {
    month: String(date.getMonth() + 1),
    day: String(date.getDate()),
  })
}

/**
 * Absolute local wall-clock: `2026-09-01 14:30:22`. Companion to
 * formatWhen's relative phrasing — the precise answer for telling three
 * similar-looking sessions apart in a hover tooltip.
 */
export function formatAbsolute(at: number): string {
  const date = new Date(at)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/**
 * Byte size at the precision the number is worth: `812 B`, `142.9 KB`,
 * `4.2 MB`. One decimal from kilobytes up, because the digit distinguishes a
 * short exchange from a long one and a second would not.
 */
export function formatBytes(bytes: number | undefined): string | undefined {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return undefined
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/**
 * Marker for a row's kind, or undefined for an ordinary conversation.
 *
 * Only the exceptional kinds are marked. A badge on every row would cost a
 * column of width and teach nothing — what a reader needs to see at a glance
 * is which rows are *not* the thing they came for.
 */
export function kindMark(kind: SessionKind): { glyph: string; color: keyof Theme } | undefined {
  if (kind.kind === 'subagent') return { glyph: '⑂', color: 'autoAccept' }
  if (kind.kind === 'fork') return { glyph: '⑃', color: 'planMode' }
  return undefined
}

/**
 * Wrap to a display width, CJK-aware.
 *
 * Greedy, breaking on a space when one is available in the line just filled
 * and mid-character when it is not — which is the correct behaviour for CJK,
 * where there are no spaces to break on and a word-only wrapper would emit one
 * enormous unbreakable line. Newlines in the input are honoured.
 *
 * @param text - Plain text, no ANSI.
 * @param width - Column budget per line.
 * @returns The wrapped lines, never empty for non-empty input.
 */
export function wrapWidth(text: string, width: number): string[] {
  if (width <= 0) return []
  const lines: string[] = []
  for (const paragraph of text.split('\n')) {
    let line = ''
    let used = 0
    for (const char of paragraph) {
      const charWidth = stringWidth(char)
      if (used + charWidth > width) {
        // Prefer a word boundary, but only when it does not throw away most
        // of the line — a single long token must still make progress.
        const breakAt = line.lastIndexOf(' ')
        if (breakAt > width / 2) {
          lines.push(line.slice(0, breakAt))
          line = line.slice(breakAt + 1)
          used = stringWidth(line)
        } else {
          lines.push(line)
          line = ''
          used = 0
        }
      }
      line += char
      used += charWidth
    }
    lines.push(line)
  }
  return lines
}

/** Wrap a directory without dropping its spaces or splitting Unicode graphemes. */
export function wrapPathWidth(path: string, width: number): string[] {
  if (width <= 0 || path === '') return []
  const lines: string[] = []
  let line = ''
  let used = 0
  for (const { segment } of getGraphemeSegmenter().segment(path)) {
    const cells = stringWidth(segment)
    if (used + cells > width && line !== '') {
      lines.push(line)
      line = ''
      used = 0
    }
    line += segment
    used += cells
  }
  if (line !== '') lines.push(line)
  return lines
}

/** Human name of a session kind, for the preview pane's header. */
export function kindLabel(kind: SessionKind): string {
  if (kind.kind === 'subagent') return t('session-kind-subagent')
  if (kind.kind === 'fork') return t('session-kind-fork')
  return t('session-kind-root')
}

/**
 * Colour for a title, by how much is actually known about it.
 *
 * A title the user chose is stated plainly; one a model generated reads the
 * same, because it is a real title; a first-prompt excerpt is dimmer, because
 * it is the session speaking rather than a name; a directory basename is
 * dimmest of all, because it says only "nothing here was readable".
 */
export function titleColor(source: TitleSource, focused: boolean): keyof Theme {
  // Selection is green (see SessionListRow): blue is reserved for the pointer
  // hover prompt, so the row under the cursor cannot look like the row the
  // pointer is merely passing over.
  if (focused) return 'success'
  if (source === 'fallback') return 'subtle'
  if (source === 'prompt') return 'inactive'
  return 'text'
}

/**
 * Project label for a group header: the working directory, with `$HOME`
 * collapsed to `~` so the eye lands on the part that differs.
 */
export function formatProject(cwd: string, home: string): string {
  if (cwd.length === 0) return t('session-project-unknown')
  const normalize = (value: string): string => {
    const normalized = value.replace(/\\/g, '/')
    return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized
  }
  const normalized = normalize(cwd)
  const base = normalize(home)
  const comparableCwd = process.platform === 'win32' ? normalized.toLowerCase() : normalized
  const comparableBase = process.platform === 'win32' ? base.toLowerCase() : base
  const isBelowHome = comparableBase === '/'
    ? comparableCwd.startsWith('/')
    : comparableCwd.startsWith(`${comparableBase}/`)
  if (base.length > 0 && (comparableCwd === comparableBase || isBelowHome)) {
    const suffix = normalized.slice(base.length)
    return suffix.length === 0 ? '~' : `~${suffix.startsWith('/') ? suffix : `/${suffix}`}`
  }
  return normalized
}

/** The session's current directory for display: the host's `displayCwd`
 *  until the session moves away from its project (DSH
 *  `working-directory/change`), then the directory it moved to. */
export function displayWorkingDirectory(channel: { readonly cwd: string; readonly displayCwd: string; readonly workingDirectory: string | undefined }): string {
  const current = sessionWorkingDirectory(channel)
  return current === channel.cwd ? channel.displayCwd : current
}

/** Compact final path segment for the working-directory menu. */
export function projectName(cwd: string): string {
  if (cwd.length === 0) return t('session-project-unknown')
  const slashed = cwd.replace(/\\/g, '/')
  const normalized = /^\/+$/u.test(slashed) ? '/' : slashed.replace(/\/+$/, '')
  const name = normalized.split('/').filter(Boolean).at(-1)
  return name ?? normalized
}

/** The compact footer's cwd as a breadcrumb: the project the session belongs
 *  to, plus where it moved. `undefined` until the session actually moves, so
 *  an unmoved session keeps the bare project name it always showed. */
export interface CompactWorkingDirectory {
  /** The project's final path segment — the anchor that must not scroll away:
   *  the leaf alone (`ink`, `try`) loses which project the session belongs to,
   *  and two worktrees can share one. */
  readonly anchor: string
  /** `›` for a move inside the project, `→` for a move out of it. */
  readonly separator: '›' | '→'
  /** Project-relative path inside (left-truncated when deep), the home-folded
   *  absolute path outside. */
  readonly target: string
}

/** Cell budget for the relative half of the compact breadcrumb. The anchor
 *  stays whole, so a deep path gives up its leading segments rather than let
 *  the row's right edge eat the leaf. */
const COMPACT_RELATIVE_MAX_CELLS = 32

/** `target` relative to `base` when it is genuinely below it, else undefined.
 *  `path.relative` is the authority: a string prefix would call `/a/bc` a child
 *  of `/a/b`. Non-path identities (a remote workspace's display URI against
 *  its host alias) cannot be compared and fall back to the absolute form. */
function relativeInside(base: string, target: string): string | undefined {
  if (base === '' || target === '' || !isAbsolute(base) || !isAbsolute(target)) return undefined
  const relative = pathRelative(base, target).replace(/\\/g, '/')
  if (relative === '' || relative === '..' || relative.startsWith('../') || isAbsolute(relative)) return undefined
  return relative
}

/** Keep the deepest whole segments that fit the budget under a leading `…/`.
 *  A single component wider than the budget keeps its own tail: the leaf names
 *  the directory, its head is the predictable part to lose. */
function truncateRelative(relative: string, maxCells: number): string {
  if (stringWidth(relative) <= maxCells) return relative
  const segments = relative.split('/').filter(segment => segment !== '')
  let tail = ''
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    const next = tail === '' ? segments[index]! : `${segments[index]}/${tail}`
    if (stringWidth(`…/${next}`) > maxCells) break
    tail = next
  }
  return tail === '' ? tailWidth(relative, maxCells) : `…/${tail}`
}

/**
 * The compact footer's cwd breadcrumb. A move inside the project reads
 * `project›relative`, a move outside it reads `project→path`; the `project`
 * anchor is kept in both so the session's home stays visible after a `cd`.
 * Returns undefined when the session never moved (or moved back to its
 * project), where the caller shows the plain project name.
 *
 * Presentation only: project identity, session ownership and `/export` keep
 * using `cwd`.
 */
export function compactWorkingDirectory(
  channel: { readonly cwd: string; readonly displayCwd: string; readonly workingDirectory: string | undefined },
  home: string,
): CompactWorkingDirectory | undefined {
  const current = channel.workingDirectory
  if (current === undefined || current === channel.cwd) return undefined
  const anchor = projectName(channel.displayCwd === '' ? channel.cwd : channel.displayCwd)
  const inside = relativeInside(channel.cwd, current)
  return inside === undefined
    ? { anchor, separator: '→', target: formatProject(current, home) }
    : { anchor, separator: '›', target: truncateRelative(inside, COMPACT_RELATIVE_MAX_CELLS) }
}
