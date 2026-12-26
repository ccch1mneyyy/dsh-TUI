/**
 * The render-path sanitization contract for plugin-supplied text — the
 * single implementation behind every managed-UI seam (dialogs, status line,
 * entry renderers, rewind modes, decision notices). TUI-PROP-009 Track A
 * makes these rules normative, so they live in exactly one place:
 *
 * - C0/C1 control chars are stripped (replaced by a space) — plugin text
 *   must never smuggle escape sequences onto the screen;
 * - whitespace collapses to single spaces (render paths are single-line);
 * - width is capped in terminal CELLS (never string.length) with an
 *   ellipsis.
 *
 * Non-scalar input is DROPPED, never `String()`-coerced — `String({})`
 * would put "[object Object]" on the render path. Scalars
 * (string/number/boolean) coerce through String() first.
 */

import { stringWidth } from '../ink/stringWidth.js'
import { getGraphemeSegmenter } from '../utils/intl.js'

/**
 * Complete ANSI OSC and CSI control sequences. The OSC branch stops at BEL or
 * ST (`ESC \`) and excludes ESC from its body so an ST-terminated OSC (such as
 * OSC 8) cannot greedily swallow visible text up to a later BEL.
 */
const ANSI_SEQUENCE_RE = /\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)|\u001B\[[0-?]*[ -/]*[@-~]/gu

function stripAnsiSequences(value: string): string {
  return value.replace(ANSI_SEQUENCE_RE, '')
}

/** Sanitize an already-string value for the render path. */
export function cleanRenderText(value: string, maxCells: number): string {
  // Remove complete ANSI control sequences before stripping control bytes.
  // Otherwise an SGR such as ESC[31m becomes the visible garbage "[31m".
  const withoutAnsi = stripAnsiSequences(value)
  // eslint-disable-next-line no-control-regex -- deliberate: sanitize untrusted render-path text
  const flat = withoutAnsi.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').replace(/\s+/g, ' ').trim()
  if (stringWidth(flat) <= maxCells) return flat
  let out = ''
  for (const ch of flat) {
    if (stringWidth(out + ch) > maxCells - 1) break
    out += ch
  }
  return `${out}…`
}

/**
 * Sanitize untrusted plugin text destined for a MULTI-LINE block (a
 * `pushLocal` report): the same per-line strip as {@link cleanRenderText},
 * but newlines are structure here, not whitespace to fold. Blank rows are
 * dropped so one reported line stays one transcript row.
 */
export function cleanBlockLines(value: string, maxCells: number): string[] {
  return value.split(/\r?\n/u).map(line => cleanRenderText(line, maxCells)).filter(line => line !== '')
}

/** Bounded, local-only registry output. Explicit command blocks keep the
 * existing cleanBlockLines contract; reports retain indentation and empty rows. */
export function cleanCommandReport(value: string): { lines: string[]; truncated: boolean } {
  const maxCodeUnits = 65_536
  const maxLines = 200
  const maxCells = 4000
  // A trailing line terminator (`\n`, `\r\n` or a lone `\r`) is not an empty
  // reported row; leaving the `\r` behind would charge a cell/unit to the last
  // line (clipping a 4000-cell line or faking a 64K truncation).
  const raw = value.replace(/\r\n$|[\r\n]$/u, '')
  let bounded = raw.slice(0, maxCodeUnits)
  // Do not split a Unicode scalar at the allocation boundary.
  if (bounded.length < raw.length && /[\uD800-\uDBFF]$/u.test(bounded)) bounded = bounded.slice(0, -1)
  let truncated = bounded.length < raw.length
  const rows = bounded.split(/\r?\n/u)
  if (rows.length > maxLines) truncated = true
  const lines = rows.slice(0, maxLines).map(row => {
    const plain = flattenPasteInline(row)
    if (stringWidth(plain) <= maxCells) return plain
    truncated = true
    let clipped = ''
    let cells = 0
    for (const { segment } of getGraphemeSegmenter().segment(plain)) {
      const width = stringWidth(segment)
      if (cells + width > maxCells - 1) break
      clipped += segment
      cells += width
    }
    return `${clipped}…`
  })
  return { lines: raw === '' ? [] : lines, truncated }
}

/**
 * Sanitize an untrusted (possibly non-string) value. Non-scalars — objects,
 * arrays, functions, symbols, null/undefined — yield '' so the caller takes
 * its drop/refuse path; scalars coerce then sanitize.
 */
export function cleanScalarText(value: unknown, maxCells: number): string {
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') return ''
  return cleanRenderText(String(value), maxCells)
}

/**
 * Truncate to a cell budget WITHOUT ellipsis, whitespace folding, or any
 * other mutation — the editing-path counterpart of {@link cleanRenderText}.
 * An input panel caps what the user types/pastes; inserting '…' or
 * collapsing their spaces would corrupt text they can still edit.
 */
export function capCells(value: string, maxCells: number): string {
  if (stringWidth(value) <= maxCells) return value
  let out = ''
  for (const ch of value) {
    if (stringWidth(out + ch) > maxCells) break
    out += ch
  }
  return out
}

/** C0/C1 control chars → space, nothing else touched. The single-line
 *  input panel flattens pasted chunks with this (newlines become spaces —
 *  the panel has no second row for them). */
export function flattenInline(value: string): string {
  // eslint-disable-next-line no-control-regex -- deliberate: sanitize untrusted render-path text
  return value.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')
}

/**
 * Single-line field ingress for terminal/clipboard paste: strip COMPLETE
 * ANSI/OSC sequences first (paste content is user-controlled bytes — a
 * smuggled ESC[… would otherwise break out of the render path), then flatten
 * every remaining C0/C1 control char to a space. Unlike {@link flattenInline},
 * this never leaves `[31m`-style residue behind; the shared sequence strip
 * mirrors {@link cleanRenderText}, and the final pass covers the rest.
 */
export function flattenPasteInline(value: string): string {
  return flattenInline(stripAnsiSequences(value))
}

/** Bidi overrides/isolates and invisible separators: invisible, and a single
 *  U+202E next to a host field (`#sessionId`, cwd) can flip the displayed
 *  direction of the text that follows it. Footer fields sit immediately
 *  beside those provenance tags, so they strip this class first.
 *
 *  Includes ALM (U+061C), MVS (U+180E), SHY (U+00AD), deprecated format
 *  controls (U+206A–U+206F), and Unicode tag characters (U+E0000–U+E007F).
 *
 *  The joiners U+200C (ZWNJ) and U+200D (ZWJ) are deliberately NOT in it:
 *  they are orthographic (Persian, Indic) and compose emoji sequences, so
 *  stripping them would rewrite the plugin's text and inflate its cell
 *  width (a ZWJ family emoji measures 2 cells, 6 without the joiners). */
const BIDI_AND_INVISIBLE_MARKS = /[\u00AD\u061C\u180E\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF\u{E0000}-\u{E007F}]/gu

/**
 * Remove bidi overrides/isolates and invisible formatting characters (the
 * shared class documented above) while leaving ordinary spaces untouched.
 * @param value - String to clean.
 * @returns The string without invisible marks.
 */
export function stripBidiAndInvisibleMarks(value: string): string {
  return value.replace(BIDI_AND_INVISIBLE_MARKS, '')
}

/**
 * Footer-field ingress: the common render cleanup PLUS bidi controls and
 * invisible separators. Kept separate from {@link cleanRenderText} so the
 * existing managed-UI callers keep their exact behaviour. Non-scalars yield
 * '' (the caller decides between refuse and clear); scalars coerce then
 * sanitize.
 */
export function cleanStatusFieldText(value: unknown, maxCells: number): string {
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') return ''
  return cleanRenderText(stripBidiAndInvisibleMarks(String(value)), maxCells)
}

/** Toast-bound plugin text (veto reasons, handled notices, rewind summaries)
 *  and single-line transcript notices are render-path data too: same
 *  sanitization, toast-width cap. */
export const NOTICE_CELLS = 200

/** One highlight interval over a sanitized snippet. */
export interface SanitizedSnippetHighlight {
  readonly start: number
  readonly end: number
}

/** Terminal-safe single-line snippet with highlight offsets remapped onto it. */
export interface SanitizedSnippet {
  readonly text: string
  readonly highlights: readonly SanitizedSnippetHighlight[]
}

/**
 * Complete ANSI OSC / CSI sequences and invisible bidi controls that a search
 * snippet must never paint: they are removed (not replaced by spaces) so a
 * highlight spanning one keeps pointing at the visible text beside it.
 */
const SNIPPET_REMOVED_RE = new RegExp(`${ANSI_SEQUENCE_RE.source}|${BIDI_AND_INVISIBLE_MARKS.source}`, 'gu')
// eslint-disable-next-line no-control-regex -- deliberate: sanitize untrusted render-path text
const SNIPPET_SPACE_RE = /[\s\x00-\x1f\x7f-\x9f]/u

/**
 * Sanitize an untrusted search snippet for single-line terminal rendering and
 * remap its highlight ranges onto the sanitized output.
 *
 * Mirrors {@link cleanRenderText}: complete ANSI/OSC sequences are stripped,
 * C0/C1 controls and any whitespace collapse to single spaces, leading and
 * trailing spaces are trimmed, and bidi/invisible controls are removed. The
 * returned intervals are non-overlapping ascending UTF-16 offsets into the
 * returned text, so a renderer can colour the matched span without ever
 * slicing the raw log text. Ranges that lose all visible text drop out.
 *
 * @param raw - Untrusted snippet from a session search provider.
 * @param highlights - Provider highlight ranges over `raw`.
 * @returns Sanitized single-line text plus remapped highlight ranges.
 */
export function sanitizeHighlightedSnippet(
  raw: string,
  highlights: readonly { readonly start: number; readonly end: number }[],
): SanitizedSnippet {
  const source = typeof raw === 'string' ? raw : ''
  const skipRanges: { readonly start: number; readonly end: number }[] = []
  for (const match of source.matchAll(SNIPPET_REMOVED_RE)) {
    const start = match.index
    if (start === undefined || match[0].length === 0) continue
    skipRanges.push({ start, end: start + match[0].length })
  }

  // boundary[i] is the UTF-16 offset in the sanitized output that raw offset
  // `i` maps to. Boundaries inside a removed sequence collapse to one spot;
  // a surrogate pair is copied whole and both of its boundaries land after it,
  // so a raw interval can never split a scalar value or grapheme boundary.
  const boundary = new Array<number>(source.length + 1)
  boundary[0] = 0
  let out = ''
  let i = 0
  let skipIndex = 0
  while (i < source.length) {
    const skip = skipRanges[skipIndex]
    if (skip !== undefined && skip.start === i) {
      for (let at = i; at < skip.end; at++) boundary[at] = out.length
      boundary[skip.end] = out.length
      i = skip.end
      skipIndex += 1
      continue
    }
    if (skip !== undefined && skip.end <= i) {
      skipIndex += 1
      continue
    }
    const unit = source.charCodeAt(i)
    let step = 1
    if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < source.length) {
      const next = source.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) step = 2
    }
    const chunk = source.slice(i, i + step)
    boundary[i] = out.length
    if (SNIPPET_SPACE_RE.test(chunk)) {
      if (out.length > 0 && out.charCodeAt(out.length - 1) !== 0x20) out += ' '
    } else {
      out += chunk
    }
    for (let at = i; at < i + step; at++) boundary[at + 1] = out.length
    i += step
  }

  const trimmed = out.trim()
  const maxOffset = trimmed.length
  const mapped = (offset: number | undefined): number => {
    if (offset === undefined) return 0
    if (offset <= 0) return 0
    if (offset >= maxOffset) return maxOffset
    return offset
  }

  const ranges: SanitizedSnippetHighlight[] = []
  for (const highlight of highlights ?? []) {
    if (highlight === null || typeof highlight !== 'object') continue
    const rawStart = Number(highlight.start)
    const rawEnd = Number(highlight.end)
    if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd)) continue
    const startUnit = Math.max(0, Math.min(source.length, Math.trunc(rawStart)))
    const endUnit = Math.max(startUnit, Math.min(source.length, Math.trunc(rawEnd)))
    if (endUnit <= startUnit) continue
    const start = mapped(boundary[startUnit])
    const end = mapped(boundary[endUnit])
    if (end > start && trimmed.slice(start, end).trim() !== '') ranges.push({ start, end })
  }
  ranges.sort((left, right) => left.start - right.start || left.end - right.end)
  const merged: SanitizedSnippetHighlight[] = []
  for (const range of ranges) {
    const last = merged[merged.length - 1]
    if (last !== undefined && range.start <= last.end) {
      if (range.end > last.end) merged[merged.length - 1] = { start: last.start, end: range.end }
    } else {
      merged.push(range)
    }
  }
  return { text: trimmed, highlights: merged }
}
