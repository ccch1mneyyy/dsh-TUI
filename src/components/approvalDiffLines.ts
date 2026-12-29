/**
 * Pure diff/location formatter for `ApprovalPanel`: turns structured
 * `ToolFileDiff[]` and `PermissionLocationView[]` into bounded, typed
 * single-row lines so the approval panel renders colored file diffs without
 * ever overflowing its row budget or nesting ScrollBoxes.
 */
import * as JsDiff from 'diff'
import type { ToolFileDiff } from '../adapter/ports/channel-view.js'
import type { PermissionLocationView } from '../agent/events.js'
import { stringWidth } from '../ink/stringWidth.js'
import { truncateToWidth } from '../ink/truncateToWidth.js'
import { isPatchDiff, parseFilePatch, patchHeader, patchHeaderText } from './diffPatch.js'

export type ApprovalDiffLineKind = 'header' | 'hunk' | 'add' | 'del' | 'context' | 'omitted'

export interface ApprovalDiffLine {
  readonly kind: ApprovalDiffLineKind
  readonly text: string
}

export interface ApprovalDiffPreview {
  readonly lines: readonly ApprovalDiffLine[]
  readonly omitted: number
}

const DIFF_CONTEXT_LINES = 2
const DIFF_MAX_EDIT_LENGTH = 4_000
const DIFF_TIMEOUT_MS = 50

function normalizeSingleLine(text: string): string {
  return text.replace(/\r/gu, '').replace(/\t/gu, '  ').replace(/\n/gu, ' ')
}

function fitLine(text: string, cells: number): string {
  const clean = normalizeSingleLine(text)
  const budget = Math.max(8, Math.floor(cells))
  if (stringWidth(clean) <= budget) return clean
  return `${truncateToWidth(clean, Math.max(1, budget - 1))}…`
}

/**
 * Format structured permission locations as one compact single-line summary
 * (e.g. `src/app.ts:42, src/util.ts`), deduplicated and clipped to `cells`.
 */
export function formatApprovalLocations(
  locations: readonly PermissionLocationView[] | undefined,
  cells: number,
): string | undefined {
  if (locations === undefined || locations.length === 0) return undefined
  const seen = new Set<string>()
  const formatted: string[] = []
  for (const location of locations) {
    const path = normalizeSingleLine(location.path).trim()
    if (path === '') continue
    const label = location.line !== undefined && Number.isFinite(location.line) && location.line > 0
      ? `${path}:${Math.floor(location.line)}`
      : path
    if (seen.has(label)) continue
    seen.add(label)
    formatted.push(label)
  }
  if (formatted.length === 0) return undefined
  return fitLine(formatted.join(', '), cells)
}

function sideLines(text: string): string[] {
  if (text === '') return []
  const body = text.endsWith('\n') ? text.slice(0, -1) : text
  return body.split('\n')
}

function textDiffLines(diff: Exclude<ToolFileDiff, { readonly patch: string }>): ApprovalDiffLine[] {
  const out: ApprovalDiffLine[] = []
  const oldText = diff.oldText ?? ''
  const newText = diff.newText
  const patch = JsDiff.structuredPatch('', '', oldText, newText, undefined, undefined, {
    context: DIFF_CONTEXT_LINES,
    maxEditLength: DIFF_MAX_EDIT_LENGTH,
    timeout: DIFF_TIMEOUT_MS,
  })
  if (patch !== undefined && patch.hunks.length > 0) {
    let added = 0
    let removed = 0
    for (const hunk of patch.hunks) {
      for (const raw of hunk.lines) {
        if (raw.startsWith('+')) added += 1
        else if (raw.startsWith('-')) removed += 1
      }
    }
    const tag = diff.oldText === null ? ' (new)' : ''
    out.push({ kind: 'header', text: `${diff.path}${tag} (+${added} -${removed})` })
    for (const hunk of patch.hunks) {
      const oldStart = (diff.oldStart ?? 1) + Math.max(0, hunk.oldStart - 1)
      const newStart = (diff.newStart ?? 1) + Math.max(0, hunk.newStart - 1)
      out.push({ kind: 'hunk', text: `@@ -${oldStart},${hunk.oldLines} +${newStart},${hunk.newLines} @@` })
      for (const raw of hunk.lines) {
        if (raw.startsWith('+')) out.push({ kind: 'add', text: raw })
        else if (raw.startsWith('-')) out.push({ kind: 'del', text: raw })
        else if (raw.startsWith(' ')) out.push({ kind: 'context', text: raw })
      }
    }
    return out
  }
  // Fallback when structuredPatch hits its edit-length/time budget or old/new are equal.
  if (diff.oldText === diff.newText) {
    out.push({ kind: 'header', text: `${diff.path} (+0 -0)` })
    return out
  }
  const removedLines = diff.oldText === null ? [] : sideLines(diff.oldText)
  const addedLines = sideLines(diff.newText)
  const tag = diff.oldText === null ? ' (new)' : ''
  out.push({ kind: 'header', text: `${diff.path}${tag} (+${addedLines.length} -${removedLines.length})` })
  for (const line of removedLines) out.push({ kind: 'del', text: `-${line}` })
  for (const line of addedLines) out.push({ kind: 'add', text: `+${line}` })
  return out
}

/** Convert structured file diffs into typed lines (unbounded). */
export function buildApprovalDiffLines(diffs: readonly ToolFileDiff[]): ApprovalDiffLine[] {
  const out: ApprovalDiffLine[] = []
  for (const diff of diffs) {
    if (isPatchDiff(diff)) {
      const parsed = parseFilePatch(diff)
      out.push({ kind: 'header', text: patchHeaderText(patchHeader(diff, parsed, true)) })
      if (parsed.hunks.length > 0) {
        for (const hunk of parsed.hunks) {
          out.push({ kind: 'hunk', text: `@@ -${hunk.oldStart} +${hunk.newStart} @@` })
          for (const line of hunk.lines) {
            if (line.kind === 'add') out.push({ kind: 'add', text: `+${line.text}` })
            else if (line.kind === 'del') out.push({ kind: 'del', text: `-${line.text}` })
            else out.push({ kind: 'context', text: ` ${line.text}` })
          }
        }
      } else if (parsed.raw !== undefined) {
        for (const raw of parsed.raw) out.push({ kind: 'context', text: raw })
      }
    } else {
      for (const line of textDiffLines(diff)) out.push(line)
    }
  }
  return out
}

/**
 * Slice typed diff lines to fit strictly within `maxRows` (omitted marker
 * included) and clip each line to `cells` display columns.
 */
export function clipApprovalDiffLines(
  allLines: readonly ApprovalDiffLine[],
  cells: number,
  maxRows: number,
  formatOmitted: (count: number) => string,
): ApprovalDiffPreview {
  if (allLines.length === 0) return { lines: [], omitted: 0 }
  const budget = Math.max(1, Math.floor(maxRows))
  if (allLines.length <= budget) {
    return {
      lines: allLines.map(line => ({ kind: line.kind, text: fitLine(line.text, cells) })),
      omitted: 0,
    }
  }
  const kept = budget >= 2 ? allLines.slice(0, budget - 1) : []
  const omitted = allLines.length - kept.length
  return {
    lines: [
      ...kept.map(line => ({ kind: line.kind, text: fitLine(line.text, cells) })),
      { kind: 'omitted', text: fitLine(formatOmitted(omitted), cells) },
    ],
    omitted,
  }
}

/** Build a width-clipped, row-bounded colored diff preview for `ApprovalPanel`. */
export function buildApprovalDiffPreview(
  diffs: readonly ToolFileDiff[] | undefined,
  cells: number,
  maxRows: number,
  formatOmitted: (count: number) => string,
): ApprovalDiffPreview | undefined {
  if (diffs === undefined || diffs.length === 0) return undefined
  return clipApprovalDiffLines(buildApprovalDiffLines(diffs), cells, maxRows, formatOmitted)
}
