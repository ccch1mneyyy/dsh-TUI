import React from 'react'
import { basename, dirname, extname } from 'node:path'
import * as JsDiff from 'diff'
import { Box, Text, useTerminalSize } from '../../ui.js'
import { stringWidth } from '../../ink/stringWidth.js'
import { truncateToWidth } from '../../ink/truncateToWidth.js'
import { useAnimationFrame } from '../../ink/hooks/use-animation-frame.js'
import type { ToolCallView, ToolFileDiff, ToolPresentedFile, ToolResultView, ToolRow } from '../../dsh-adapter/channel.js'
import { ToolUseLoader } from '../ToolUseLoader.js'
import { SplitDiffView } from '../SplitDiffView.js'
import { SyntaxText } from '../SyntaxText.js'
import { useTooltip } from '../Tooltip.js'
import { formatDuration } from '../../terminal-utils/format.js'
import { formatClock } from '../../trajectory/format.js'
import { foldLongLines } from '../../utils/fold-long-lines.js'
import { truncateMiddle } from '../../utils/truncateMiddle.js'
import { imagePathMediaType } from '../../utils/pastedImagePath.js'
import { cleanRenderText } from '../../channel/sanitize.js'
import { getLang, t, tOr, type I18nKey } from '../../i18n.js'
import type { ToolBackground } from '../../tuiDisplayPrefs.js'
import { getNerdFontIcons, subscribeNerdFontIcons } from '../../tuiDisplayPrefs.js'
import { getTheme, type Theme } from '../../theme.js'
import type { ClickEvent } from '../../ink/events/click-event.js'
import type { Color } from '../../ink/styles.js'
import { transcriptRowIdentity } from '../../adapter/channel/read-view.js'
import { findRevealKey, revealLinesOf, scopeRevealKey, snapReveal } from '../smoothReveal.js'
import { useRevealScope } from '../revealScope.js'
import { useRevealVersion } from '../../hooks/useRevealVersion.js'
import { primaryComboString } from '../../utils/keymap.js'
import { agentMessageStateColor, agentMessageStateText } from './TranscriptLeaves.js'
import type { AgentMessageState } from './agentTeam.js'
import { liveOutputMaxLines, liveOutputView } from './liveOutputLines.js'
import { isPatchDiff, parseFilePatch, patchHeader, type ToolPatchDiff } from '../diffPatch.js'
import { useTheme } from '../design-system/ThemeProvider.js'
import { isMinimalUiMode } from '../../minimalUiMode.js'
import { presentCardSurface } from './presentCardBackground.js'
import { PresentedImageStrip, PresentedImageThumb } from './PresentedImageThumb.js'
import { previewableImages } from './presentedImage.js'

type Props = {
  tool: ToolRow
  /** Adds the top margin between messages. */
  marginTopOnTurn: boolean
  /** Ctrl+O verbose: show full args/result instead of previews. */
  verbose: boolean
  /** Message-selection mode highlight. */
  isSelected?: boolean
  /** Row expanded on its own (click / Enter); the card keeps the background
   *  configured for tool cards. */
  isExpanded?: boolean
  /**
   * Mouse click (fullscreen): toggles the row's expansion — same action as
   * clicking other transcript rows. Also makes the localized ctrl+o expand
   * hint (lines-folded-expand) actionable with the mouse.
   */
  onClick?(event: ClickEvent): void
  /**
   * Trajectory pointer, rendered as one more `⎿` line under a failed call.
   *
   * It appears on the NEWEST unseen failure only, so a session with a dozen
   * failed calls still shows exactly one pointer — the moment of failure is
   * where the trajectory is worth mentioning, and mentioning it twelve times
   * is worth less than mentioning it once.
   */
  footnote?: string
  /** Diff presentation preference; `auto` picks by terminal width. */
  diffLayout?: 'auto' | 'split' | 'unified'
  /** Background treatment for the ordinary, unselected tool card surface. */
  toolBackground?: ToolBackground
  /**
   * Click-to-act (fullscreen): opens the file-action menu for the tool's
   * file path. When provided, the path in the card header (and diff path
   * rows) renders underlined and clickable; the click stops propagation so
   * the row's own fold-toggle does not fire.
   */
  onOpenFile?: (path: string) => void
  /**
   * Click-to-act (fullscreen): opens the shared image preview for a
   * `present` card's image row. An image row is recognised by its extension
   * (`imagePathMediaType`), so it previews instead of opening the
   * file-action menu; without this prop the row keeps `onOpenFile`.
   */
  onPreviewFile?: (path: string) => void
  /**
   * A modal image preview owns the terminal-image budget: the delivery card's
   * inline thumbnail keeps its cell box (no reflow) but paints no pixels.
   */
  suppressImageGraphics?: boolean
  /**
   * Terminal-card header folding (settings `dsh-tui.foldTerminalCommand`):
   * collapsed cards keep the command title's first source line plus a
   * `+N lines` hint; verbose/expanded cards render the full title.
   */
  foldTerminalCommand?: boolean
  /**
   * Smooth streaming reveal (settings `dsh-tui.smoothStreaming`): the card
   * BODY (diff hunks / write content — model-authored prose, not tool
   * output) paints through an even ~30fps line reveal when it first appears,
   * instead of one jarring block. Only the pending CALL view animates; the
   * settled result view paints complete (real output is progress, not
   * prose), and so do replayed cards.
   */
  smoothReveal?: boolean
  /** Live-arrived row (channel `fresh`): gates reveal participation —
   *  replayed cards must paint complete. */
  fresh?: boolean
  /** Reveal version supplied by MessageList to avoid one store subscriber per card. */
  revealVersion?: number
  revealOwner?: object
  /** The transcript window cap folded this row's source: full args/result
   *  payloads were dropped (the session log retains them) and only previews
   *  remain — the expanded card says so instead of passing the preview off
   *  as the full text. */
  sourceFolded?: boolean
  /** Fullscreen layout: a running card shows more live output lines
   *  (`tool.liveOutput`: 8 instead of 5; the whole retained tail when
   *  verbose/expanded). */
  fullscreen?: boolean
}

/** Tool display names localize through the `tool-name-*` dictionary family
 *  (i18n.ts): DSH emits lowercase tool ids (`bash`), display names resolve
 *  per language — proper nouns (Bash, PowerShell) stay identical in zh.
 *  Unmapped ids (plugins, new upstream tools) fall back to the id with its
 *  first letter uppercased: that is a name, not copy — there is nothing to
 *  translate. Keys appear as literals here, so verify-i18n's dead-key scan
 *  sees them without a DYNAMIC_PREFIXES entry. */
const TOOL_NAME_KEYS: Record<string, I18nKey> = {
  bash: 'tool-name-bash',
  powershell: 'tool-name-powershell',
  read: 'tool-name-read',
  glob: 'tool-name-glob',
  grep: 'tool-name-grep',
  write: 'tool-name-write',
  edit: 'tool-name-edit',
  apply_patch: 'tool-name-apply_patch',
  todo_write: 'tool-name-todo_write',
  present: 'tool-name-present',
  subagent: 'tool-name-subagent',
  web_search: 'tool-name-web_search',
}

function displayName(name: string, displayKey?: string): string {
  // A backend that names its tools its own way (Claude `Read`, `Bash`)
  // supplies the key with the card view; the raw name is the fallback.
  if (displayKey !== undefined) return tOr(displayKey, name)
  const key = TOOL_NAME_KEYS[name]
  if (key !== undefined) return t(key)
  if (name.length === 0) return name
  return name[0]!.toUpperCase() + name.slice(1)
}

function parseJsonArgs(args: string): unknown {
  try { return JSON.parse(args) } catch { return undefined }
}

function jsonArgsLanguage(args: string): 'json' | undefined {
  return parseJsonArgs(args) === undefined ? undefined : 'json'
}

// --- SendMessage card (the parent relaying a message to a subagent) --------

/** The CC relay tool as the card claims it. Task* delegations already have
 *  a first-class surface (the subagent card + waterfall), so the raw-JSON
 *  dump this card replaces is SendMessage's alone — a second message-style
 *  card for Task would duplicate that surface. */
const SEND_MESSAGE_TOOL = 'SendMessage'

/** What the SendMessage card needs from the call's args: the addressed
 *  target (pin.name, else the `to` short id), the body, the summary and
 *  the resume mark. Redundant transport fields (to/type/recipient/content)
 *  never render — they live in the raw layer only. */
interface SendMessageCard {
  readonly target: string
  readonly resuming: boolean
  readonly text: string
  readonly summary?: string
}

const recOf = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
const strOf = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined

/** Parse one SendMessage call; undefined when the args are not the
 *  recognizable relay shape (then the generic card stands). */
function sendMessageCardOf(tool: ToolRow): SendMessageCard | undefined {
  if (tool.name !== SEND_MESSAGE_TOOL) return undefined
  const args = recOf(parseJsonArgs(tool.argsFull ?? tool.argsText))
  if (args === undefined) return undefined
  const to = strOf(args.to) ?? strOf(args.recipient)
  const text = strOf(args.message) ?? strOf(args.text)
  if (to === undefined || text === undefined) return undefined
  const pin = recOf(args.pin)
  const pinName = strOf(pin?.name)
  const target = pinName ?? (to.length > 8 ? `${to.slice(0, 8)}…` : to)
  return {
    target,
    resuming: args.resuming === true || args.resume === true,
    text,
    ...(strOf(args.summary) === undefined ? {} : { summary: strOf(args.summary) }),
  }
}

/** The delivery states a structured result may name explicitly. */
const SEND_MESSAGE_EXPLICIT: Readonly<Record<string, AgentMessageState>> = Object.freeze({
  delivered: 'delivered',
  held: 'held',
  refused: 'refused',
  expired: 'expired',
})

/** The settled state of one SendMessage card — the UI-side mirror of
 *  backends/claude/send-message.ts's rules (UI layers must not import
 *  backends, verify:boundary): a call alone is `issued`; an error result is
 *  a refusal fact; a structured `delivery`/`status` field naming a state
 *  marks exactly that; any other shape — including bare success — is
 *  `unknown`, never a guessed delivery. */
function sendMessageCardState(tool: ToolRow): AgentMessageState {
  if (tool.status === 'running') return 'issued'
  if (tool.status === 'error') return 'refused'
  const structured = recOf(parseJsonArgs(tool.resultFull ?? tool.resultText ?? ''))
  if (structured !== undefined) {
    for (const key of ['delivery', 'status'] as const) {
      const named = SEND_MESSAGE_EXPLICIT[strOf(structured[key]) ?? '']
      if (named !== undefined) return named
    }
  }
  return 'unknown'
}

/** The resumed fact of a structured result: resumedAgentId, or the pin's
 *  agent id — displayed as「已唤醒 <短id>」. */
function sendMessageResumedOf(tool: ToolRow): string | undefined {
  if (tool.status === 'running') return undefined
  const structured = recOf(parseJsonArgs(tool.resultFull ?? tool.resultText ?? ''))
  if (structured === undefined) return undefined
  const resumed = strOf(structured.resumedAgentId) ?? strOf(recOf(structured.pin)?.agentId) ?? strOf(recOf(structured.pin)?.id)
  return resumed === undefined ? undefined : resumed.length > 8 ? `${resumed.slice(0, 8)}…` : resumed
}

function filePathFromTool(tool: ToolRow, view: ToolCallView | ToolResultView | undefined): string | undefined {
  if (view !== undefined && typeof view.filePath === 'string') return view.filePath
  if (view !== undefined && 'path' in view && typeof view.path === 'string') return view.path
  const parsed = parseJsonArgs(tool.argsFull ?? tool.argsText)
  if (parsed !== null && typeof parsed === 'object') {
    const record = parsed as Record<string, unknown>
    for (const key of ['file_path', 'path']) if (typeof record[key] === 'string') return record[key]
  }
  return undefined
}

function languageFromPath(path: string | undefined): string | undefined {
  const language = path === undefined ? undefined : extname(path).slice(1).toLowerCase()
  return language === '' ? undefined : language
}

// --- structured body lines --------------------------------------------------
// The tool's presentation view (dsh-tools presentCall/presentResult, captured
// by the channel) becomes per-line render intents here. The convention is:
// body hangs under a `  ⎿  ` gutter (first line) / blank continuation, so
// tool output is visually nested under its header instead of flush-left.

/** `hint` is the trajectory pointer: recessive, never competing with output.
 *  `live` is a running call's live output line: dim, one row (truncated). */
type BodyTone = 'add' | 'del' | 'dim' | 'plain' | 'error' | 'hint' | 'path' | 'live'
type BodyLine = {
  readonly text: string
  readonly tone: BodyTone
  /** Render the text in bold (the delivered file's name). */
  readonly bold?: boolean
  /** Explicit theme colour; wins over the tone mapping. */
  readonly color?: keyof Theme
  /** Coloured prefix rendered before the text (the files card's type badge). */
  readonly lead?: { readonly text: string; readonly color?: keyof Theme; readonly bold?: boolean }
  /** The row's collapse hint: dim at rest, steps to text while hovered so the
   *  toggle reads before the click (the compaction row's pattern). */
  readonly revealOnHover?: boolean
  /** `path` rows: the file a click opens when the text is not the path
   *  itself (a moved file's `old → new`). */
  readonly target?: string
  /** `path` rows: dim text after the path (a patch file's `(+N -M)`). */
  readonly suffix?: string
  /** A deliverable image row: clicking the name opens the shared image
   *  preview instead of the file-action menu. The path is absolute when the
   *  producing tool reported one; the opener resolves it against the session
   *  cwd otherwise. */
  readonly previewPath?: string
}

/** The collapsed text body keeps three lines. */
const TEXT_BODY_MAX_LINES = 3
/** Diff bodies cap at the upstream chat row's 8 (dsh-client-ui-tool's
 *  CHAT_DIFF_MAX_LINES) — denser information than log output. */
const DIFF_BODY_MAX_LINES = 8
/** Minimum terminal width for the two-pane diff: below this the panes
 *  would squeeze under ~50 columns each and the unified view reads better. */
const SPLIT_DIFF_MIN_COLS = 110
/** Verbose (Ctrl+O / expanded) bodies render through a bounded line window:
 *  a full result can be tens of thousands of lines, and laying that out in
 *  one render builds a Yoga tree the frame budget cannot pay. The window
 *  keeps the head readable and says exactly how much of the retained source
 *  it is showing — the source itself keeps every line. */
const VERBOSE_BODY_WINDOW = 400

const GUTTER_FIRST = ' ⎿ '
const GUTTER_REST = '   '

const add = (text: string): BodyLine => ({ text, tone: 'add' })
const del = (text: string): BodyLine => ({ text, tone: 'del' })
const dim = (text: string): BodyLine => ({ text, tone: 'dim' })
const plain = (text: string): BodyLine => ({ text, tone: 'plain' })

/** Tool-name color by category (mist-blue accents): read/search tools keep
 *  the brand blue, file-mutating tools get the warm gold accent, exec /
 *  terminal tools get mist cyan. Exported for the subagent card, which
 *  mirrors the transcript tool-card name styling. */
const TOOL_NAME_MUTATE = new Set(['edit', 'write', 'apply_patch', 'multiedit', 'notebookedit'])
const TOOL_NAME_EXEC = new Set(['bash', 'bashpersistent', 'sh', 'shell', 'terminal', 'pwsh'])
export function toolNameColor(raw: string, category?: 'mutate' | 'exec' | 'other'): keyof Theme {
  // A backend-declared colour family wins over the id heuristics below.
  if (category === 'mutate') return 'toolNameMutate'
  if (category === 'exec') return 'toolNameExec'
  if (category === 'other') return 'accent'
  const n = raw.toLowerCase()
  if (TOOL_NAME_MUTATE.has(n)) return 'toolNameMutate'
  if (TOOL_NAME_EXEC.has(n)) return 'toolNameExec'
  return 'accent'
}

/** Context lines a unified diff keeps around each change block (git's
 *  default). The card locates a change instead of replaying the whole file
 *  (issue #1777). */
const DIFF_CONTEXT_LINES = 3

/** Budget for the structured re-diff. A whole-file before/after image (the
 *  Claude backend) can be arbitrarily large, and jsdiff's Myers pass runs
 *  synchronously during render — a full rewrite of a big file took seconds.
 *  Past this budget jsdiff aborts (returns undefined) and the card falls back
 *  to the bounded whole-text listing; the ordinary line caps bound the rows
 *  either way. */
const DIFF_MAX_EDIT_LENGTH = 4000
const DIFF_TIMEOUT_MS = 100

/** `start,count` as a unified-diff range: git drops `,1` for a one-line
 *  range. */
function diffRange(start: number, count: number): string {
  return count === 1 ? String(start) : `${start},${count}`
}

/** One side's range in a unified hunk header: `start,count` in file lines, or
 *  undefined when the side's file position is unknown. A zero-line side names
 *  the line BEFORE the range (git's convention), so a known start S maps to
 *  `S + hunkStart - 2` — a whole-file image at 1 keeps the `0,0` spelling.
 *  Without a start the side is a whole empty image (a new file's before-image
 *  or a deleted file's after-image), which is also `0,0`. */
function hunkRange(start: number | undefined, hunkStart: number, lines: number): string | undefined {
  if (lines === 0) return start === undefined ? '0,0' : diffRange(Math.max(0, start + hunkStart - 2), 0)
  return start === undefined ? undefined : diffRange(start + hunkStart - 1, lines)
}

/** One hunk's `@@ -a,b +c,d @@` header, or undefined when the texts' file
 *  positions are unknown. `oldStart`/`newStart` are the 1-based file lines of
 *  the diff's first text lines; only a producer that knows the texts are a
 *  whole-file image (or a known slice) may set them, so a missing offset stays
 *  unnumbered instead of guessed (#250 P2-3). */
function hunkHeader(hunk: JsDiff.StructuredPatchHunk, oldStart: number | undefined, newStart: number | undefined): string | undefined {
  const oldRange = hunkRange(oldStart, hunk.oldStart, hunk.oldLines)
  const newRange = hunkRange(newStart, hunk.newStart, hunk.newLines)
  return oldRange === undefined || newRange === undefined ? undefined : `@@ -${oldRange} +${newRange} @@`
}

/** One hunk body in git's unified layout: context lines keep their leading
 *  space, removals get `-`, additions `+`. A `\ No newline` marker carries no
 *  readable content and is dropped (the patch parser does the same). */
function hunkBodyLines(hunk: JsDiff.StructuredPatchHunk): BodyLine[] {
  const out: BodyLine[] = []
  for (const raw of hunk.lines) {
    if (raw.startsWith('\\')) continue
    const marker = raw[0] ?? ' '
    const text = raw.slice(1)
    out.push(marker === '-' ? del(`-${text}`) : marker === '+' ? add(`+${text}`) : plain(` ${text}`))
  }
  return out
}

/** A patch file → its header and numbered hunk rows: each line carries
 *  its real line number (old for a removed line, new otherwise) in a gutter
 *  as wide as the file's largest number; `⋯` separates hunks. A patch with
 *  no readable hunk shows its own lines, coloured by their marker. */
function patchLines(diff: ToolPatchDiff, multiFile: boolean): BodyLine[] {
  const parsed = parseFilePatch(diff)
  const header = patchHeader(diff, parsed, multiFile)
  const out: BodyLine[] = [header.kind === 'path'
    ? { text: header.path, tone: 'path', target: header.target, suffix: header.suffix }
    : dim(header.text)]
  if (parsed.raw !== undefined) {
    for (const line of parsed.raw) out.push(line.startsWith('+') ? add(line) : line.startsWith('-') ? del(line) : plain(line))
    return out
  }
  const width = String(parsed.maxLineNo).length
  parsed.hunks.forEach((hunk, index) => {
    if (index > 0) out.push(dim('⋯'))
    for (const line of hunk.lines) {
      const no = String((line.kind === 'del' ? line.oldNo : line.newNo) ?? '').padStart(width)
      if (line.kind === 'del') out.push(del(`${no} - ${line.text}`))
      else if (line.kind === 'add') out.push(add(`${no} + ${line.text}`))
      else out.push(plain(`${no}   ${line.text}`))
    }
  })
  return out
}

/** The old/new-text member of the diff union (patch diffs render through
 *  {@link patchLines}). */
type ToolTextDiff = Exclude<ToolFileDiff, ToolPatchDiff>

/** One side's text → display lines (upstream contentLines rule: empty text
 *  is zero lines; a single trailing newline is a terminator, not a line;
 *  interior blanks survive). The hunk path gets the same rule from jsdiff;
 *  this listing is only the over-budget fallback. */
function sideLines(text: string): string[] {
  if (text === '') return []
  const lines = text.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

/** Whole-text fallback for a diff too large to hunk within the render budget:
 *  removed lines then added lines, with no hunk header (the position is not
 *  known here). The ordinary line caps bound the rows like any other body. */
function wholeTextDiffLines(diff: ToolTextDiff): BodyLine[] {
  const out: BodyLine[] = []
  if (diff.oldText !== null) for (const line of sideLines(diff.oldText)) out.push(del(`-${line}`))
  for (const line of sideLines(diff.newText)) out.push(add(`+${line}`))
  return out
}

/** One old/new file diff → git-style hunks: each hunk shows its change plus
 *  {@link DIFF_CONTEXT_LINES} context lines, removed and added lines adjacent,
 *  and — when the backend told us where the texts start — the hunk header
 *  with real file line numbers. Without offsets a hunk prints no numbers and
 *  `⋯` separates the hunks instead (#250 P2-3, #1777). */
function oldNewDiffLines(diff: ToolTextDiff): BodyLine[] {
  const patch = JsDiff.structuredPatch('', '', diff.oldText ?? '', diff.newText, undefined, undefined, {
    context: DIFF_CONTEXT_LINES,
    maxEditLength: DIFF_MAX_EDIT_LENGTH,
    timeout: DIFF_TIMEOUT_MS,
  })
  // Over budget: keep the frame responsive with the bounded listing instead.
  if (patch === undefined) return wholeTextDiffLines(diff)
  const out: BodyLine[] = []
  patch.hunks.forEach((hunk, index) => {
    const header = hunkHeader(hunk, diff.oldStart, diff.newStart)
    if (header !== undefined) out.push(dim(header))
    else if (index > 0) out.push(dim('⋯'))
    // Append row by row: a hunk can carry one row per file line, and spreading
    // a large array into one `push` call hits the engine's argument limit.
    for (const line of hunkBodyLines(hunk)) out.push(line)
  })
  return out
}

/** Diff hunks → unified card rows. The header already carries the path for
 *  the common single-hunk case; with several hunks a path row separates files
 *  and `⋯` separates scattered hunks of one file (upstream DiffBlock). An
 *  old/new file diff is re-diffed into git-style hunks (#1777); a patch file
 *  (`ToolFileDiff.patch`) renders through {@link patchLines}. */
function diffLines(diffs: readonly ToolFileDiff[]): BodyLine[] {
  const out: BodyLine[] = []
  let prevPath: string | undefined
  for (const diff of diffs) {
    if (isPatchDiff(diff)) {
      out.push(...patchLines(diff, diffs.length > 1))
      prevPath = diff.path
      continue
    }
    if (diffs.length > 1) {
      if (diff.path !== prevPath) out.push({ text: diff.path, tone: 'path' })
      else out.push(dim('⋯'))
    }
    prevPath = diff.path
    // Same append-by-row rule: the over-budget fallback lists every source line.
    for (const line of oldNewDiffLines(diff)) out.push(line)
  }
  return out
}

/** Join the text blocks of a view's content payload (read/generic cards). */
function contentLines(content: ReadonlyArray<{ readonly type: string; readonly text?: string }> | undefined): BodyLine[] {
  const text = (content ?? []).map(block => (block.type === 'text' ? block.text ?? '' : '')).join('').trimEnd()
  if (text === '') return []
  return text.split('\n').map(plain)
}

type PresentFamily = 'doc' | 'data' | 'deck' | 'media' | 'code' | 'archive' | 'other'

/** Extension → presentation family; everything unlisted is `other`. */
const PRESENT_EXT_FAMILY: Readonly<Record<string, PresentFamily>> = {
  pdf: 'doc', doc: 'doc', docx: 'doc', md: 'doc', txt: 'doc', rtf: 'doc', odt: 'doc', pages: 'doc',
  csv: 'data', tsv: 'data', xls: 'data', xlsx: 'data', json: 'data', jsonl: 'data', yaml: 'data', yml: 'data', sql: 'data', parquet: 'data',
  ppt: 'deck', pptx: 'deck', key: 'deck', odp: 'deck',
  png: 'media', jpg: 'media', jpeg: 'media', gif: 'media', webp: 'media', svg: 'media', mp4: 'media', mov: 'media', mp3: 'media', wav: 'media',
  zip: 'archive', tar: 'archive', gz: 'archive', tgz: 'archive', rar: 'archive', '7z': 'archive',
  ts: 'code', tsx: 'code', js: 'code', jsx: 'code', py: 'code', go: 'code', rs: 'code', c: 'code', cpp: 'code', h: 'code', sh: 'code', java: 'code', rb: 'code', php: 'code', html: 'code', css: 'code',
}

/** Extension-specific badges, all exactly four cells; family badges pad the rest. */
const PRESENT_EXT_CHIP: Readonly<Record<string, string>> = {
  pdf: 'PDF', md: 'MD', csv: 'CSV', json: 'JSON', jsonl: 'JSON', yaml: 'YAML', yml: 'YAML',
  docx: 'DOC', xls: 'XLS', xlsx: 'XLS', pptx: 'PPT', jpeg: 'JPG', jpg: 'JPG', webp: 'WEBP', html: 'HTML', cpp: 'CPP', tsx: 'TSX', jsx: 'JSX',
  ts: 'TS', js: 'JS', py: 'PY', go: 'GO', rs: 'RS', sh: 'SH', c: 'C', h: 'H', txt: 'TXT', mp4: 'MP4', mov: 'MOV', mp3: 'MP3', wav: 'WAV',
}

const PRESENT_FAMILY_CHIP: Readonly<Record<PresentFamily, string>> = {
  doc: 'DOC', data: 'DAT', deck: 'PPT', media: 'IMG', code: 'COD', archive: 'ZIP', other: 'FIL',
}

/** Type colours reuse the existing theme families: no new colour ramp. */
const PRESENT_FAMILY_COLOR: Readonly<Record<PresentFamily, keyof Theme>> = {
  doc: 'ide', data: 'success', deck: 'toolNameMutate', media: 'merged', code: 'toolNameExec', archive: 'warning', other: 'subtle',
}

/** Nerd Font (Font Awesome) glyphs, one cell each; the opt-in setting picks these. */
const PRESENT_FAMILY_ICON: Readonly<Record<PresentFamily, string>> = {
  doc: '\uf15c', data: '\uf1c3', deck: '\uf1c4', media: '\uf1c5', code: '\uf121', archive: '\uf1c6', other: '\uf15b',
}

const PRESENT_EXT_ICON: Readonly<Record<string, string>> = {
  pdf: '\uf1c1', md: '\uf48a', doc: '\uf1c2', docx: '\uf1c2', xls: '\uf1c3', xlsx: '\uf1c3', csv: '\uf1c3', ppt: '\uf1c4', pptx: '\uf1c4',
}

const PRESENT_BAR = '\u258d'
/** Bar + four-cell badge/one-cell icon + padding: the name always starts here. */
const PRESENT_LEAD_WIDTH = 6
/** Separator between a file's directory and its description. */
const PRESENT_DETAIL_SEPARATOR = '  \u00b7  '
/** Preview work is bounded in code units too: zero-width text spends no cells. */
const PRESENT_PREVIEW_CODE_UNITS = 1024
const PRESENT_PREVIEW_CELLS = 512
/** Expanded fields may wrap, but arbitrary logged/model text stays bounded. */
const PRESENT_EXPANDED_CODE_UNITS = 32_768

function presentText(value: string, expanded = false): string {
  const limit = expanded ? PRESENT_EXPANDED_CODE_UNITS : PRESENT_PREVIEW_CODE_UNITS
  let bounded = value.slice(0, limit)
  if (bounded.length < value.length && /[\uD800-\uDBFF]$/u.test(bounded)) bounded = bounded.slice(0, -1)
  // No cell truncation when expanded: cleanRenderText then measures once,
  // without its per-prefix clipping loop. Preview inputs are small before
  // either that loop or the card's middle truncation can inspect them.
  const text = cleanRenderText(bounded, expanded ? Infinity : PRESENT_PREVIEW_CELLS)
  return bounded.length < value.length && !text.endsWith('…') ? `${text}…` : text
}

function presentChip(ext: string, family: PresentFamily): string {
  const chip = Object.hasOwn(PRESENT_EXT_CHIP, ext) ? PRESENT_EXT_CHIP[ext]! : PRESENT_FAMILY_CHIP[family]
  return chip.padEnd(4, ' ')
}

/** Binary units, one decimal below 10 (2.4 MB) and none above (12 MB). */
function presentSizeText(size: number): string {
  if (size < 1024) return `${size} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = size / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value.toFixed(value >= 10 ? 0 : 1).replace(/\.0$/u, '')} ${units[unit]}`
}

/** Locale-aware short timestamp: time today, "yesterday", else month/day. */
function presentTimeText(mtimeMs: number): string {
  const locale = getLang() === 'zh' ? 'zh-CN' : 'en-US'
  const then = new Date(mtimeMs)
  const now = new Date()
  if (then.toDateString() === now.toDateString()) {
    return new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', hour12: false }).format(then)
  }
  const yesterday = new Date(now)
  yesterday.setDate(now.getDate() - 1)
  if (then.toDateString() === yesterday.toDateString()) {
    return new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }).format(-1, 'day')
  }
  return new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }).format(then)
}

/** A file's directory (with trailing slash) and sanitized description. */
function presentDetail(file: ToolPresentedFile): { dir: string; description: string | undefined } {
  const directory = presentText(dirname(file.path))
  const description = presentText(file.description ?? '')
  const dir = directory === '.' || directory === ''
    ? ''
    : directory.endsWith('/') || directory.endsWith('\\')
      ? directory
      : `${directory}/`
  return {
    dir,
    description: description === '' ? undefined : description,
  }
}

/** Total declared size, only when every file reported one. */
function presentedTotalSize(files: readonly ToolPresentedFile[]): number | undefined {
  if (files.length === 0 || files.some(file => file.size === undefined)) return undefined
  return files.reduce((sum, file) => sum + (file.size ?? 0), 0)
}

/**
 * The delivery card: one bold, clickable row per file (type badge/icon +
 * basename + right-aligned size/time). A single collapsed deliverable adds a
 * directory/description preview. Expanded cards show the resolved path and
 * description without the preview's cell limit, wrapping within the card.
 */
function presentedFileLines(
  files: readonly ToolPresentedFile[],
  columns: number,
  icons: boolean,
  expanded: boolean,
): BodyLine[] {
  const rowBudget = Math.max(24, columns - 6)
  const lines: BodyLine[] = []
  for (const file of files) {
    const displayName = presentText(basename(file.path))
    const ext = extname(displayName).slice(1).toLowerCase()
    const family = Object.hasOwn(PRESENT_EXT_FAMILY, ext) ? PRESENT_EXT_FAMILY[ext]! : 'other'
    const token = icons
      ? (Object.hasOwn(PRESENT_EXT_ICON, ext) ? PRESENT_EXT_ICON[ext]! : PRESENT_FAMILY_ICON[family])
      : presentChip(ext, family)
    const lead = icons ? `${PRESENT_BAR}${token}    ` : `${PRESENT_BAR}${token} `
    const metaParts: string[] = []
    if (file.size !== undefined) metaParts.push(presentSizeText(file.size))
    if (file.mtimeMs !== undefined) metaParts.push(presentTimeText(file.mtimeMs))
    // Drop the timestamp first, then the size, before squeezing the name.
    while (metaParts.length > 0
      && rowBudget - PRESENT_LEAD_WIDTH - stringWidth(metaParts.join(' \u00b7 ')) - 2 < 12) {
      metaParts.pop()
    }
    const meta = metaParts.join(' \u00b7 ')
    const nameBudget = Math.max(12, rowBudget - PRESENT_LEAD_WIDTH - (meta === '' ? 0 : stringWidth(meta) + 2))
    const shownName = truncateMiddle(displayName, nameBudget)
    const gap = meta === '' ? 0 : Math.max(2, rowBudget - PRESENT_LEAD_WIDTH - stringWidth(shownName) - stringWidth(meta))
    // Raster images the preview overlay can render (the same four formats the
    // composer stages, see imagePathMediaType) open the preview; every other
    // deliverable — and video/audio in the media family — keeps the menu.
    const target = file.target ?? file.path
    lines.push({
      text: meta === '' ? shownName : `${shownName}${' '.repeat(gap)}`,
      tone: 'plain',
      bold: true,
      target,
      ...(imagePathMediaType(target) === undefined ? {} : { previewPath: target }),
      lead: { text: lead, color: PRESENT_FAMILY_COLOR[family] },
      ...(meta === '' ? {} : { suffix: meta }),
    })
    if (expanded) {
      // Keep the wrapping path separate from the summary's size/time column.
      lines.push({ text: presentText(target, true), tone: 'path', target })
      const description = presentText(file.description ?? '', true)
      if (description !== '') lines.push({ text: `${' '.repeat(PRESENT_LEAD_WIDTH)}${description}`, tone: 'dim' })
      continue
    }
    if (files.length !== 1) continue
    const { dir, description } = presentDetail(file)
    if (dir === '' && description === undefined) continue
    const detailBudget = rowBudget - PRESENT_LEAD_WIDTH
    const dirShown = dir === '' ? '' : truncateMiddle(dir, Math.max(8, Math.floor(detailBudget * 0.55)))
    const descRoom = detailBudget - stringWidth(dirShown) - (dirShown === '' ? 0 : stringWidth(PRESENT_DETAIL_SEPARATOR))
    const desc = description !== undefined && descRoom >= 6
      ? (stringWidth(description) > descRoom ? `${truncateToWidth(description, descRoom - 1)}\u2026` : description)
      : undefined
    const detail = dirShown === ''
      ? desc ?? ''
      : `${dirShown}${desc === undefined ? '' : `${PRESENT_DETAIL_SEPARATOR}${desc}`}`
    if (detail !== '') lines.push({ text: `${' '.repeat(PRESENT_LEAD_WIDTH)}${detail}`, tone: 'dim' })
  }
  return lines
}

/** Presenter-supplied title; the `files` card owns its localized count title. */
function viewTitle(view: ToolCallView | ToolResultView | undefined): string | undefined {
  return view === undefined || view.card === 'files' ? undefined : view.title
}

/** Per-card body lines; unknown/absent shapes yield [] so the caller falls
 *  back to the raw result text. */
function viewLines(view: ToolCallView | ToolResultView, columns: number, icons: boolean, expanded: boolean): BodyLine[] {
  switch (view.card) {
    case 'diff':
      return diffLines(view.diffs)
    case 'terminal': {
      // The call-side terminal card has no output yet; only presentResult's
      // does. `in` narrows the call/result union without extra types. The
      // exit-code / signal lines are NOT body content: the component renders
      // them after the line cap (see terminalExitLines) so a long output can
      // never fold the failure verdict away.
      const out = (('output' in view ? view.output : undefined) ?? '').trimEnd()
      return out === '' ? [] : out.split('\n').map(plain)
    }
    case 'read':
      return contentLines('content' in view ? view.content : undefined)
    case 'generic':
      return contentLines('content' in view ? view.content : undefined)
    case 'files':
      // One deliverable shows its directory/description without expanding;
      // several stay one row each until the card is expanded.
      return presentedFileLines(view.files, columns, icons, expanded)
    case 'search': {
      if (view.shape === 'paths') {
        const lines = view.paths.map(plain)
        if (view.truncated) lines.push(dim(t('search-results-total', { n: view.total })))
        return lines
      }
      const lines: BodyLine[] = []
      for (const file of view.files) {
        lines.push(plain(file.path))
        for (const match of file.matches) {
          lines.push(plain(`${match.lineNumber}: ${match.line}`))
        }
      }
      if (view.truncated) lines.push(dim(`… (${view.total} total)`))
      return lines
    }
    default:
      return []
  }
}

/** Compact char counter for fold hints (1.2k / 3.4M). */
function compactChars(count: number): string {
  if (count < 10_000) return String(count)
  if (count < 10_000_000) return `${(count / 1000).toFixed(1)}k`
  return `${(count / 1_000_000).toFixed(1)}M`
}

/** Fold-hint parts: "3 行", "1.2k 字符" or "3 行 · 1.2k 字符" — one count per
 *  fold kind that actually hid something, composed in the localized unit
 *  words so the sentence grammar stays with i18n. */
function foldHintParts(hiddenLines: number, hiddenChars: number): string {
  const parts: string[] = []
  if (hiddenLines > 0) parts.push(t('tool-card-lines-unit', { n: hiddenLines }))
  if (hiddenChars > 0) parts.push(t('tool-card-chars-unit', { n: compactChars(hiddenChars) }))
  return parts.join(' · ')
}

/** Collapsed bodies fold past the card's line budget; verbose (Ctrl+O) is
 *  always uncapped. Mirrors wrapText's "one extra line is shown directly".
 *  A lines-only fold keeps the historical shared hint (lines-folded-expand)
 *  byte-identical; a fold that also (or only) clipped CHARACTERS inside long
 *  lines uses the combined indicator so the hidden volume stays honest. */
function capLines(lines: BodyLine[], max: number, verbose: boolean, hiddenChars: number): BodyLine[] {
  if (verbose || lines.length <= max) return lines
  if (lines.length - max === 1) return lines
  const hiddenLines = lines.length - max
  // Chars clipped inside the VISIBLE lines carry their own inline marker
  // (fold-long-lines); the hint aggregates what the line fold hid — the
  // clipped characters of the sliced-away rows included — so "how much is
  // hidden" answers in one place. A lines-only fold keeps the historical
  // shared hint byte-identical.
  const hint = hiddenChars > 0
    ? { ...dim(t('tool-card-lines-hidden', { parts: foldHintParts(hiddenLines, hiddenChars), key: primaryComboString('transcript') })), revealOnHover: true }
    : { ...dim(t('lines-folded-expand', { n: hiddenLines, key: primaryComboString('transcript') })), revealOnHover: true }
  return [...lines.slice(0, max), hint]
}

/** Long-line clip for the body rows (utils/fold-long-lines.ts): the line cap
 *  above bounds how MANY rows a card paints, this bounds how many rows ONE
 *  row can paint. A `read` of a minified file, a terminal result whose last
 *  line never broke, or a `write` payload is a single 100k-char line — under
 *  `wrap="wrap"` the body would lay out thousands of visual rows per frame
 *  no matter what the line budget says. Identity-preserving (same array, same
 *  line objects) when every line fits, so the ordinary card allocates
 *  nothing. */
function foldBodyLines(lines: BodyLine[]): { lines: BodyLine[]; hiddenChars: number } {
  let out: BodyLine[] | undefined
  let hiddenChars = 0
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!
    const folded = foldLongLines(line.text)
    if (folded.hiddenChars === 0) {
      out?.push(line)
      continue
    }
    out ??= lines.slice(0, index)
    out.push({ ...line, text: folded.text })
    hiddenChars += folded.hiddenChars
  }
  return out === undefined ? { lines, hiddenChars: 0 } : { lines: out, hiddenChars }
}

/** Header title from the presentation view: terminal cards keep the
 *  `Name(command)` shape; everything else renders the tool's own title
 *  (`Edit /path`, `Read /path (1 - 100)`) with the first word bold. The
 *  result view's title replaces the call view's only when present — a
 *  settled terminal card carries output but no title of its own. */
/** Header args display budget: the parenthesized summary is a pointer, not
 * the payload — full args live in the verbose/expanded body. A streaming
 * tool call's args can grow to hundreds of KB, and wrapping that in the
 * header Text every frame was the dominant long-output stall (string-width
 * via wrap-ansi, 60%+ of CPU in profiles). */
const HEADER_ARGS_BUDGET = 480

function clipHeaderArgs(args: string): string {
  if (args.length <= HEADER_ARGS_BUDGET) return args
  return `${args.slice(0, HEADER_ARGS_BUDGET)}…`
}

/** Terminal-card header folding shape: the line actually rendered, the source
 *  lines the multi-line fold hid, and the characters the long-line clip hid. */
type FoldedTitle = { first: string; hiddenLines: number; hiddenChars: number }

/** Fold a multi-line terminal command title to its first SOURCE line.
 *  Counts '\n' separators in place instead of materializing a line array —
 *  running cards re-render every second and a streamed command can reach
 *  hundreds of KB, and the exact cost the HEADER_ARGS_BUDGET comment above
 *  keeps out of the header must not sneak back in through folding. (Lone-\r
 *  titles are not a thing presentCall produces; CRLF is normalized on the
 *  first line only.)
 *
 *  Two independent folds:
 *   - `foldLines` (the `dsh-tui.foldTerminalCommand` setting): a multi-line
 *     script collapses to its first source line, reported as `+N lines`.
 *   - The long-line clip (always on — utils/fold-long-lines.ts): a command is
 *     frequently ONE enormous line (`python -c …`, a minified blob, a pasted
 *     `curl` body). This header Text WRAPS, so an unclipped 200k-char command
 *     lays out thousands of rows on the card header itself — the same stall
 *     HEADER_ARGS_BUDGET keeps out of the args half of the line.
 *
 *  Single short titles return undefined: nothing to fold, rendering stays
 *  byte-identical to the unfolded card (and the header stays tooltip-silent). */
function foldTerminalTitle(title: string, foldLines: boolean): FoldedTitle | undefined {
  const firstEnd = title.indexOf('\n')
  let hiddenLines = 0
  let body = title
  if (firstEnd !== -1 && foldLines) {
    let separators = 1
    for (let at = title.indexOf('\n', firstEnd + 1); at !== -1; at = title.indexOf('\n', at + 1)) separators++
    // A trailing newline is a terminator, not a line.
    hiddenLines = separators - (title.endsWith('\n') ? 1 : 0)
    body = title.slice(0, title.charCodeAt(firstEnd - 1) === 13 ? firstEnd - 1 : firstEnd)
  }
  const clipped = foldLongLines(body)
  if (hiddenLines <= 0 && clipped.hiddenChars === 0) return undefined
  return { first: clipped.text, hiddenLines: Math.max(0, hiddenLines), hiddenChars: clipped.hiddenChars }
}

/** Addendum line appended to the header hover tooltip when the header hides
 *  content (folded script / clipped args / width-truncated title): start or
 *  finish wall-clock and the terminal result's exit code / signal —
 *  everything the header's relative `· 2m` chip and the body's
 *  `Running… (…)` line do NOT say. Durations stay out on purpose: showing
 *  a value twice, once on the card and once in the float, is exactly the
 *  noise class this tooltip exists to avoid. A fully visible header pops
 *  NOTHING (meta included) — a float that repeats or annotates content
 *  already on screen is noise, not detail. Returns '' when the row carries
 *  no timing data. */
function toolCardMetaTooltip(tool: ToolRow, isRunning: boolean, isError: boolean): string {
  const parts: string[] = []
  const startedAt = tool.startedAt
  if (isRunning) {
    if (startedAt !== undefined) parts.push(t('tool-tip-started', { time: formatClock(startedAt) }))
  } else {
    const durationMs = tool.durationMs
    if (startedAt !== undefined && durationMs !== undefined) {
      parts.push(t(isError ? 'tool-tip-failed' : 'tool-tip-finished', { time: formatClock(startedAt + durationMs) }))
    }
  }
  const resultView = tool.resultView
  if (resultView !== undefined && resultView.card === 'terminal') {
    if ('exitCode' in resultView && resultView.exitCode !== undefined && resultView.exitCode !== 0) {
      parts.push(t('tool-tip-exit', { code: resultView.exitCode }))
    }
    if ('signal' in resultView && resultView.signal !== undefined) {
      parts.push(t('tool-tip-signal', { name: String(resultView.signal) }))
    }
  }
  return parts.join(' · ')
}

/** Boundary character immediately before a file path segment in a card header tail. */
const isHeaderPathBoundary = (ch: string | undefined): boolean => ch === undefined || ch === ' ' || ch === '('

/** Locate `filePath` inside a header's `tail` (everything after the leading
 *  tool word) without colliding with leading words or earlier path segments. */
function filePathOffset(tail: string, filePath: string): number {
  // `Edit /path` / `Read /path (1 - 100)`: path sits right after the leading space.
  if (tail.startsWith(` ${filePath}`) && (tail.length === filePath.length + 1 || tail[filePath.length + 1] === ' ')) {
    return 1
  }
  // `Patch(stopped) · path`: path sits at the end of the tail.
  const atEnd = tail.length - filePath.length
  if (atEnd >= 0 && tail.endsWith(filePath) && isHeaderPathBoundary(tail[atEnd - 1])) {
    return atEnd
  }
  // `Patch(path)` / `Patch(old → new)`: path sits right before the closing `)`.
  const beforeClose = tail.length - filePath.length - 1
  if (beforeClose >= 0 && tail.endsWith(`${filePath})`) && isHeaderPathBoundary(tail[beforeClose - 1])) {
    return beforeClose
  }
  return tail.indexOf(filePath)
}

function HeaderTitle({ name, title, isTerminal, folded, displayArgs, argsLanguage, nameColor, filePath, onOpenFile, metaTooltip, headerTextBudget }: {
  name: string
  title: string | undefined
  isTerminal: boolean
  /** Terminal-card fold result (multi-line title, folding on, not verbose). */
  folded: FoldedTitle | undefined
  displayArgs: string
  argsLanguage?: 'json'
  nameColor: keyof Theme
  /** Clickable file target: when set and present in the title, the path
   *  segment renders underlined and clickable (opens the file menu). */
  filePath?: string
  onOpenFile?: (path: string) => void
  /** Addendum line for the header hover tooltip when the header HIDES
   *  content (folded script / clipped args / width-truncated title):
   *  start/finish wall-clock, terminal exit code/signal — everything the
   *  relative chip and the body's Running… line do NOT say. Lazy getter,
   *  resolved at show time so a running card's start stays fresh. '' =
   *  nothing. A fully visible header pops no tooltip at all. */
  metaTooltip: () => string
  /**
   * Column budget for the NON-terminal one-line title on the header line —
   * `useTerminalSize().columns` (already margin-adjusted) minus the fixed
   * chrome of the row: loader dot 2 + hover ▾ indicator 2 (present while
   * the pointer dwells) + the settled elapsed chip + slack for the
   * transcript gutter. Only this title renders in a truncate-end Text, so
   * only it can be cut by layout width (terminal titles wrap; args are
   * clipped by the 480-char budget) — this budget gates just that cut.
   */
  headerTextBudget: number
}): React.ReactNode {
  // Hover tooltip rule: pop ONLY when the header genuinely hides content —
  // a folded terminal script, args clipped past the 480-char budget, or a
  // non-terminal one-line title cut by layout width (truncate-end). A header
  // that fully fits its row stays silent: a float that repeats or annotates
  // text already visible next to the pointer is noise, not detail. Empty
  // content is a no-op inside the hook.
  const headerTooltip = useTooltip(() => {
    const meta = metaTooltip()
    const withMeta = (full: string): string => (meta === '' ? full : `${full}\n${meta}`)
    if (folded !== undefined) return withMeta(title ?? '')
    if (title === undefined && clipHeaderArgs(displayArgs) !== displayArgs) return withMeta(displayArgs)
    // Width truncation: only the non-terminal title Text is truncate-end —
    // a long one-line title is really cut by layout when it overflows the
    // row. Terminal titles WRAP instead (default Text wrap, nothing hidden)
    // and args within the 480 budget wrap too; they never reach this gate.
    if (title !== undefined && !isTerminal && stringWidth(title.trim()) > headerTextBudget) {
      return withMeta(title.trim())
    }
    // Header fully visible: nothing hidden, nothing to add — stay silent.
    return ''
  })
  if (title === undefined) {
    return (
      <>
        <Box flexShrink={0}>
          <Text bold color={nameColor} wrap="truncate-end">{name}</Text>
        </Box>
        {displayArgs !== '' && (
          <Box flexWrap="nowrap" {...headerTooltip}>
            <Text>(</Text>
            <SyntaxText text={clipHeaderArgs(displayArgs)} sourceText={displayArgs} language={argsLanguage} />
            <Text>)</Text>
          </Box>
        )}
      </>
    )
  }
  if (isTerminal) {
    return (
      <>
        <Box flexShrink={0}>
          <Text bold color={nameColor} wrap="truncate-end">{name}</Text>
        </Box>
        <Box flexWrap="nowrap" {...headerTooltip}>
          {folded === undefined ? (
            <Text>({title})</Text>
          ) : (
            <>
              <Text>({folded.first})</Text>
              {folded.hiddenLines > 0 && (
                <Text dimColor>{` ${t('lines-folded-expand', { n: folded.hiddenLines, key: primaryComboString('transcript') })}`}</Text>
              )}
            </>
          )}
        </Box>
      </>
    )
  }
  const trimmed = title.trim()
  if (trimmed === '') {
    return (
      <Box flexShrink={0}>
        <Text bold color={nameColor} wrap="truncate-end">{name}</Text>
      </Box>
    )
  }
  // The accent covers the leading word only. A title written as `Name(args)`
  // (the session-search cards, `Patch(...)`, or any presenter that echoes its
  // input the way the terminal card does) has no space to split on, so the
  // opening paren is a delimiter too — otherwise the whole header would carry
  // the tool tone. Split BEFORE locating the clickable path so `(` / `(stopped)
  // · ` / `old → ` never inherit the tool accent and short paths (`a`, `stop`)
  // cannot match inside the leading word.
  const cuts = [trimmed.indexOf(' '), trimmed.indexOf('(')].filter(at => at > 0)
  const cut = cuts.length === 0 ? -1 : Math.min(...cuts)
  const head = cut === -1 ? trimmed : trimmed.slice(0, cut)
  const tail = cut === -1 ? '' : trimmed.slice(cut)
  // Clickable path: when the caller resolved a file path that appears in
  // the title (`Edit /path (1 - 100)`, `Patch(path)`, `Patch(old → new)`),
  // render that segment underlined and clickable. The click stops propagation
  // so the row's fold toggle does not fire.
  if (onOpenFile !== undefined && filePath !== undefined && filePath !== '') {
    const matchInTail = cut !== -1 ? filePathOffset(tail, filePath) : -1
    if (matchInTail >= 0) {
      const beforePath = tail.slice(0, matchInTail)
      const afterPath = tail.slice(matchInTail + filePath.length)
      return (
        <Box flexWrap="nowrap" {...headerTooltip}>
          <Box flexShrink={0}>
            <Text bold color={nameColor} wrap="truncate-end">{head}</Text>
          </Box>
          {beforePath !== '' && (
            <Box flexShrink={stringWidth(beforePath) <= 14 ? 0 : 1}>
              <Text bold={false} color="text" wrap="truncate-end">{beforePath}</Text>
            </Box>
          )}
          <Box
            onClick={(event: ClickEvent) => {
              event.stopImmediatePropagation()
              onOpenFile(filePath)
            }}
          >
            <Text underline wrap="truncate-end">{filePath}</Text>
          </Box>
          {afterPath !== '' && (
            <Box flexShrink={stringWidth(afterPath) <= 2 ? 0 : 1}>
              <Text bold={false} color="text" wrap="truncate-end">{afterPath}</Text>
            </Box>
          )}
        </Box>
      )
    }
    if (cut === -1 && trimmed === filePath) {
      return (
        <Box flexWrap="nowrap" {...headerTooltip}>
          <Box
            onClick={(event: ClickEvent) => {
              event.stopImmediatePropagation()
              onOpenFile(filePath)
            }}
          >
            <Text underline wrap="truncate-end">{filePath}</Text>
          </Box>
        </Box>
      )
    }
  }
  return (
    <Box flexWrap="nowrap" {...headerTooltip}>
      <Text bold color={nameColor} wrap="truncate-end">
        {head}
        <Text bold={false} color="text">{tail}</Text>
      </Text>
    </Box>
  )
}

/**
 * Tool-call card: `● Edit /path` header with a blinking status dot, then the
 * structured body under a `  ⎿  ` gutter — diff hunks in red/green, terminal
 * output, read content — instead of the raw result dump. The channel captures
 * the structured views per call.
 */
export function AssistantToolUseMessage({
  tool,
  marginTopOnTurn,
  verbose,
  isSelected = false,
  isExpanded = false,
  onClick,
  footnote,
  diffLayout = 'auto',
  toolBackground = 'none',
  onOpenFile,
  onPreviewFile,
  suppressImageGraphics = false,
  foldTerminalCommand = false,
  smoothReveal = false,
  fresh = false,
  revealVersion,
  revealOwner,
  sourceFolded = false,
  fullscreen = false,
}: Props): React.ReactNode {
  // MessageList owns the single production subscription and passes a version
  // prop only to active reveal rows. Standalone consumers keep the fallback
  // subscription so the component contract remains self-contained.
  // DefaultLane on purpose (useRevealVersion): a useSyncExternalStore wakeup
  // forces a SyncLane render per tick, and repeated sync commits ending with
  // streaming work pending feed React's nested-update counter (error #185).
  useRevealVersion(revealVersion === undefined)
  // Per-root keyspace: a recompose can render this card under a new root.
  const revealScope = useRevealScope()
  // Direct renders reuse the first tool object's token across updates. Keep
  // only its token so folded args/results can be collected while mounted.
  const owner = React.useMemo(() => revealOwner ?? transcriptRowIdentity(tool), [revealOwner, tool.callId])
  const isRunning = tool.status === 'running'
  const isError = tool.status === 'error'
  const sendMessage = sendMessageCardOf(tool)
  // The send-message card's raw layer (args/result JSON) shows on verbose OR
  // a row click — the click is the mouse user's only「看全量」path.
  const sendMessageRawOpen = sendMessage !== undefined && (verbose || isExpanded)
  const displayArgs = verbose ? tool.argsFull ?? tool.argsText : tool.argsText
  const result = tool.resultFull ?? tool.resultText
  // The settled view carries the applied diff / actual output; while running,
  // the call view already shows the pending change.
  const view = tool.resultView ?? tool.callView
  const [themeName] = useTheme()
  const theme = getTheme(themeName)
  // Deliverables keep their own face even when ordinary tool backgrounds are
  // off; the minimal UI drops it with the other decorative colours.
  const presentSurface = view?.card === 'files' && !isMinimalUiMode()
    ? presentCardSurface(toolBackground, theme)
    : undefined
  const name = displayName(tool.name, view?.displayKey ?? tool.callView?.displayKey)
  const minWidth = stringWidth(name) + 2
  const filePath = filePathFromTool(tool, view)
  const nerdFontIcons = React.useSyncExternalStore(subscribeNerdFontIcons, getNerdFontIcons)
  const presentedSize = view?.card === 'files' ? presentedTotalSize(view.files) : undefined
  const syntaxLanguage = view?.card === 'read' || view?.card === 'generic' || view === undefined
    ? languageFromPath(filePath)
    : undefined
  // presentResult may omit a title (terminal results carry output, not a
  // command) — then the call view's title stands. The SendMessage card owns
  // its header outright: `SendMessage → <target>` (+ the resume mark), the
  // raw args parens stay out of the header.
  const headerTitle = sendMessage !== undefined
    ? `${displayName(tool.name)} → ${sendMessage.target}${sendMessage.resuming ? ` · ${t('send-message-card-resuming')}` : ''}`
    : view?.card === 'files'
      ? `${name}(${t('tool-present-files', { count: view.files.length })}${presentedSize === undefined ? '' : ` · ${presentSizeText(presentedSize)}`})`
      : viewTitle(tool.resultView) ?? viewTitle(tool.callView)
  const headerIsTerminal = view?.card === 'terminal'
  // Fold the terminal header: multi-line command script (setting-gated) plus
  // the always-on long-line clip, both off once the card is verbose/expanded
  // (Ctrl+O and the row click both land in `verbose`, so expansion reuses the
  // existing state machine). Memoized on the title reference: settled titles
  // never change, so the 1s useAnimationFrame tick of a running card
  // re-renders without rescanning. `lang` joins the deps because the inline
  // marker is localized.
  const lang = getLang()
  const foldedHeader = React.useMemo(
    () => headerIsTerminal && !verbose && headerTitle !== undefined
      ? foldTerminalTitle(headerTitle, foldTerminalCommand)
      : undefined,
    [headerIsTerminal, foldTerminalCommand, verbose, headerTitle, lang],
  )

  // Live elapsed clock while the call runs: the
  // 1s tick re-renders the card; elapsed derives from wall-clock refs.
  const [viewportRef] = useAnimationFrame(isRunning ? 1000 : null)
  const elapsedMs = isRunning
    ? tool.startedAt !== undefined
      ? Date.now() - tool.startedAt
      : undefined
    : tool.durationMs
  const elapsedText = elapsedMs !== undefined ? ` · ${formatDuration(elapsedMs)}` : ''

  // Body lines: the structured view first, raw result text as the fallback
  // (tools without a presenter, or a folded row awaiting loadOlder).
  // Wide terminals render diffs as a two-pane side-by-side instead: the
  // collapsed preview keeps one source line per terminal row (truncate) so the
  // card keeps a fixed height, while the expanded view wraps each pane and pads
  // the shorter side so the two stay row-aligned. Neither fits the flat
  // add/del line model.
  const { columns } = useTerminalSize()
  // Delivered images: one hangs under its own row, several become the contact
  // strip below the rows — a card never grows one large thumbnail per file.
  // Narrow terminals and the minimal UI keep the plain receipt: the card must
  // not grow a picture it cannot show well.
  const deliveredImages = view?.card === 'files' && !isError && !isMinimalUiMode() && columns >= 48
    ? previewableImages(view.files)
    : []
  const inlineThumbPath = deliveredImages.length === 1 ? deliveredImages[0] : undefined
  const stripPaths = deliveredImages.length > 1 ? deliveredImages : undefined
  // Interactive rows grow a ▾/▴ disclose column while the pointer dwells
  // (fixed, no layout shift elsewhere). The tooltip resolves at show time —
  // i.e. exactly while that column is present — so the budget must reserve
  // it for clickable cards only; non-interactive rows never render it.
  const interactive = onClick !== undefined
  // Header-row budget for the title Text. useTerminalSize() already reports
  // the margin-adjusted content width, so this is the fixed chrome of the
  // line only: loader dot 2 + hover ▾ indicator 2 (interactive rows, present
  // while the pointer dwells) + the settled elapsed chip. Calibrated against
  // the renderer (probe-tooltip-truncation): a truncate-end title whose
  // width exceeds columns − loader − ▾ − chip is really cut on screen at
  // tooltip time; anything at or under the budget fits fully and must NOT
  // pop a tooltip. No extra slack, and the tool name is NOT deducted — a
  // non-terminal title carries its own first word, so double-counting name
  // pushed the gate ~10 cols too tight and floated fully visible titles.
  const headerTextBudget = Math.max(0, columns - 2 - (interactive ? 2 : 0)
    - (!isRunning && elapsedText !== '' ? stringWidth(elapsedText) : 0))
  const useSplitDiff = !isError && view?.card === 'diff' &&
    (diffLayout === 'split' || (diffLayout !== 'unified' && columns >= SPLIT_DIFF_MIN_COLS))
  // Live output of the running call: the newest lines of the bounded tail,
  // sanitized and cut to the body width in cells (liveOutputLines.ts).
  // Memoized on the tail itself, so the 1 s elapsed tick re-renders without
  // rescanning; only a new chunk (a new string) recomputes.
  const liveText = isRunning && !isError && sendMessage === undefined && !useSplitDiff ? tool.liveOutput ?? '' : ''
  const liveDropped = tool.liveOutputDropped ?? 0
  const liveMaxLines = liveOutputMaxLines(verbose, fullscreen)
  const liveWidth = Math.max(1, columns - 4)
  const liveView = React.useMemo(
    () => liveText === '' ? undefined : liveOutputView(liveText, liveDropped, liveMaxLines, liveWidth),
    [liveText, liveDropped, liveMaxLines, liveWidth],
  )
  // Structured body (diff hunks / tool output / read content) memoized on the
  // view identity: a running card re-renders on the 1 s elapsed tick and on
  // every reveal step, and the unified diff layout re-diffs its old/new texts
  // into git hunks — a Claude card carries the whole file. `lang` joins the
  // deps for the localized rows (patch stats, search totals).
  const viewBody = React.useMemo(
    () => (useSplitDiff || view === undefined ? undefined : viewLines(view, columns, nerdFontIcons, verbose)),
    [useSplitDiff, view, lang, columns, nerdFontIcons, verbose],
  )
  let body: BodyLine[] = []
  if (sendMessage !== undefined) {
    // 正文 = message 文本预览（长文走既有的三行折叠），summary 作副行；
    // to/type/recipient/content 等原始字段只在 raw 层出现。
    body = sendMessage.text.split('\n').map(plain)
    if (sendMessage.summary !== undefined) {
      body.push(dim(`${t('send-message-card-summary-label')}: ${sendMessage.summary}`))
    }
    // 失败文案不属于 raw 层：折叠态也要看得见拒绝原因。
    if (isError && tool.errorText !== undefined && tool.errorText !== '') {
      body.push(...tool.errorText.split('\n').map(line => ({ text: line, tone: 'error' as const })))
    }
    if (sendMessageRawOpen) {
      const rawArgs = (verbose ? tool.argsFull : undefined) ?? tool.argsText
      body.push(dim(t('send-message-card-args')))
      body.push(...rawArgs.split('\n').map(dim))
      const rawResult = tool.resultFull ?? tool.resultText
      if (rawResult !== undefined && rawResult !== '') {
        body.push(dim(t('send-message-card-result')))
        body.push(...rawResult.split('\n').map(dim))
      }
    }
  } else if (isError) {
    // Line-aware like every other body: a multi-line error (a stack trace)
    // goes through the SAME line budget and fold hint as tool output — the
    // verdict visibility problem the exit lines solve does not excuse an
    // unbounded error body in a collapsed card.
    if (tool.errorText) body = tool.errorText.split('\n').map((text): BodyLine => ({ text, tone: 'error' }))
  } else if (!useSplitDiff) {
    if (viewBody !== undefined) body = viewBody
    if (body.length === 0 && result) {
      body = result.trimEnd().split('\n').map(plain)
    }
    if (isRunning && body.length === 0) {
      body = [dim(t('tool-running-elapsed', { duration: formatDuration(Math.max(0, Date.now() - (tool.startedAt ?? Date.now()))) }))]
    }
  }
  const cap = view?.card === 'diff' ? DIFF_BODY_MAX_LINES : TEXT_BODY_MAX_LINES
  // 展开态（点击/verbose）的 SendMessage 卡不截断——raw 层就是「全量」。
  const bodyUncapped = verbose || sendMessageRawOpen
  // Long-line clip before anything downstream reads the body: the syntax
  // highlighter walks `bodySource` by line index, so the folded text must be
  // the single source of truth for both.
  const foldedBody = bodyUncapped ? { lines: body, hiddenChars: 0 } : foldBodyLines(body)
  const bodyLines = foldedBody.lines
  const bodySource = bodyLines.map(line => line.text).join('\n')
  const argsLanguage = jsonArgsLanguage(displayArgs)
  const capped = capLines(bodyLines, cap, bodyUncapped, foldedBody.hiddenChars)
  // Verbose bodies walk a bounded window (see VERBOSE_BODY_WINDOW): the tail
  // stays in the retained source, and the card says what it is showing.
  const lines = verbose && capped.length > VERBOSE_BODY_WINDOW
    ? [
        ...capped.slice(0, VERBOSE_BODY_WINDOW),
        { ...dim(t('tool-card-window-shown', { shown: VERBOSE_BODY_WINDOW, total: capped.length })), revealOnHover: false },
      ]
    : capped
  // The terminal verdict rides OUTSIDE every cap (the footnote's rule): a
  // long output must never fold the non-zero exit code or kill signal away —
  // the settled card keeps the failure readable without the hover tooltip.
  const terminalExitLines: BodyLine[] = []
  if (!isError && tool.resultView !== undefined && tool.resultView.card === 'terminal') {
    const rv = tool.resultView
    if (rv.exitCode !== undefined && rv.exitCode !== 0) {
      terminalExitLines.push({ text: t('tool-exit-code', { code: rv.exitCode }), tone: 'error' })
    }
    if (rv.signal !== undefined) {
      terminalExitLines.push({ text: t('tool-killed-signal', { name: String(rv.signal) }), tone: 'error' })
    }
  }
  // Full-vs-preview disclosure (expanded cards only — the collapsed card is
  // a preview by design and its fold indicator already says so): a folded
  // SOURCE cannot expand past its preview, and a structured-only result has
  // no raw full text to expand into. Both say so instead of passing the
  // visible slice off as everything.
  const disclosure: BodyLine[] = verbose
    ? sourceFolded
      ? [dim(t('tool-card-source-truncated'))]
      : tool.resultFull === undefined && tool.resultView !== undefined && !isRunning && view?.card !== 'files'
        ? [dim(t('tool-card-full-unavailable'))]
        : []
    : []
  // The footnote rides OUTSIDE the cap: it is a pointer, not content, and a
  // long error body must not be the reason it disappears.
  const rendered: BodyLine[] = [
    ...lines,
    ...disclosure,
    ...terminalExitLines,
    ...(footnote === undefined ? [] : [{ text: footnote, tone: 'hint' as const }]),
  ]
  // Smooth reveal (line-unit, pending CALL body only): model-authored prose
  // (diff hunks, write content) flows in at ~30fps; the settled RESULT view,
  // error bodies, verbose/expanded cards, and replayed (non-fresh) cards all
  // paint complete. `snapReveal` on every non-revealable render retires a
  // cursor the moment its card stops qualifying (result arrived, user
  // expanded) — idempotent, safe during render.
  const revealable = smoothReveal && !isError && isRunning && view !== undefined &&
    tool.resultView === undefined && !verbose && !isExpanded && fresh
  let revealedLineCount = rendered.length
  if (revealable) {
    revealedLineCount = revealLinesOf(scopeRevealKey(revealScope, owner), rendered.length, { enabled: true, active: true })
  } else {
    const key = findRevealKey(revealScope, owner)
    if (key !== undefined) snapReveal(key)
  }
  const revealedLines: BodyLine[] =
    revealedLineCount >= rendered.length ? rendered : rendered.slice(0, revealedLineCount)
  // Live output rides OUTSIDE the line cap and the smooth reveal: it is the
  // tool's real progress (never prose), so it paints complete, right under
  // the body (the running line), once the body itself is fully shown. The
  // omitted header counts every older line, dropped or above the window.
  const liveLines: BodyLine[] = liveView === undefined
    ? []
    : [
        ...(liveView.omitted > 0 ? [dim(t('tool-live-omitted', { count: liveView.omitted }))] : []),
        ...liveView.lines.map((text): BodyLine => ({ text, tone: 'live' })),
      ]
  const shownLines: BodyLine[] = liveLines.length === 0 || revealedLines.length < rendered.length
    ? revealedLines
    : [...lines, ...liveLines, ...rendered.slice(lines.length)]
  // A card may list the same file twice; the inline thumbnail belongs to the
  // first row that carries it, never to both.
  const inlineThumbRow = inlineThumbPath === undefined
    ? -1
    : shownLines.findIndex(line => line.previewPath === inlineThumbPath)
  // The configured treatment is the ordinary card's own face, so it stays on
  // while the row is expanded — growing the body must not make the card lose
  // the surface the user chose. Selection is the exception: it owns the row.
  const cardToolBackground = isSelected ? 'none' : toolBackground
  // ThemedBox resolves raw `rgb(...)`/`ansi:` strings at render time; the
  // branded Color type is the boundary it expects.
  const ordinaryBackground: Color | keyof Theme | undefined = presentSurface !== undefined
    ? presentSurface.background as Color
    : cardToolBackground === 'subtle'
      ? 'toolCardBackgroundDim'
      : cardToolBackground === 'strong'
        ? 'toolCardBackground'
        : undefined
  // Nested split-diff context panes must yield to whatever paints the card:
  // `none` keeps them transparent so the selection highlight, or the root
  // card's configured face while expanded, shows through instead of stacking
  // a second fill on top of it.
  const ordinaryToolBackground = isSelected || isExpanded ? 'none' : toolBackground
  // Hover affordance for the click-to-toggle row: the theme's tool-card blue
  // face marks the call's content area while the pointer dwells (the
  // toolBackground treatment steps up one level to the strong card face), the
  // collapsed fold hint (lines-folded-expand) steps from dim to text, the
  // elapsed clock stops dimming, and a ▾/▴ discloses the row is a toggle.
  // No layout change: the indicator is a fixed column on the header line, the
  // body never moves.
  const [hovered, setHovered] = React.useState(false)
  const hoverTint = interactive && hovered && !isSelected
  // SendMessage 结果行：状态只取结果里明确给出的值；resumedAgentId/pin
  // 显示为「已唤醒 <短id>」；没有明确状态时注明送达状态未知。
  const sendMessageState = sendMessage === undefined ? undefined : sendMessageCardState(tool)
  const sendMessageResumed = sendMessage === undefined ? undefined : sendMessageResumedOf(tool)

  return (
    <Box
      ref={viewportRef}
      flexDirection="row"
      justifyContent="space-between"
      marginTop={marginTopOnTurn ? 1 : 0}
      width="100%"
      onClick={onClick}
      // Only selection paints a highlight; the configured treatment applies
      // to an ordinary card. Diff line tints stay - they are content, not chrome.
      backgroundColor={isSelected ? 'messageActionsBackground' : hoverTint ? (presentSurface?.hover as Color | undefined) ?? 'toolCardBackground' : ordinaryBackground}
      onMouseEnter={interactive ? () => setHovered(true) : undefined}
      onMouseLeave={interactive ? () => setHovered(false) : undefined}
    >
      <Box flexDirection="column" flexGrow={1}>
        <Box flexDirection="row" flexWrap="nowrap" minWidth={minWidth}>
          <ToolUseLoader
            shouldAnimate={isRunning}
            isUnresolved={isRunning}
            isError={isError}
            toolName={tool.name}
          />
          <HeaderTitle name={name} title={headerTitle} isTerminal={headerIsTerminal} folded={foldedHeader} displayArgs={displayArgs} argsLanguage={argsLanguage} nameColor={toolNameColor(tool.name, view?.category ?? tool.callView?.category)} filePath={filePath} onOpenFile={onOpenFile} metaTooltip={() => toolCardMetaTooltip(tool, isRunning, isError)} headerTextBudget={headerTextBudget} />
          {!isRunning && (
            <Box flexWrap="nowrap">
              <Text dimColor={!hovered}>{elapsedText}</Text>
            </Box>
          )}
          {hovered && (
            <Box flexShrink={0}>
              <Text dimColor>{isExpanded ? '▴' : '▾'}</Text>
            </Box>
          )}
        </Box>
        {useSplitDiff && view?.card === 'diff' ? (
          <Box flexDirection="row">
            <Box width={3} flexShrink={0}>
              <Text dimColor>{GUTTER_FIRST}</Text>
            </Box>
            <SplitDiffView
              diffs={view.diffs}
              width={columns - 4}
              maxRows={DIFF_BODY_MAX_LINES}
              verbose={verbose}
              toolBackground={ordinaryToolBackground}
              reveal={revealable ? { key: scopeRevealKey(revealScope, owner, 'split') } : undefined}
            />
          </Box>
        ) : (
          shownLines.map((line, index) => {
            // Image deliverables open the shared preview; every other
            // clickable row keeps the file-action menu.
            const previewPath = line.previewPath !== undefined && onPreviewFile !== undefined
              ? line.previewPath
              : undefined
            const openPath = previewPath === undefined && onOpenFile !== undefined
              && (line.tone === 'path' || line.target !== undefined)
              ? line.target ?? line.text
              : undefined
            const thumbPath = line.previewPath !== undefined && index === inlineThumbRow
              ? line.previewPath
              : undefined
            return (
              <React.Fragment key={index}>
                <Box flexDirection="row">
                  <Box width={3} flexShrink={0}>
                    <Text
                      color={
                        line.tone === 'add'
                          ? 'diffAddedWord'
                          : line.tone === 'del'
                            ? 'diffRemovedWord'
                            : line.tone === 'path'
                              ? 'ide'
                              : undefined
                      }
                      dimColor={line.tone !== 'add' && line.tone !== 'del' && line.tone !== 'path'}
                    >
                      {index === 0 ? GUTTER_FIRST : GUTTER_REST}
                    </Text>
                  </Box>
                  <Box flexGrow={1}>
                    {line.lead !== undefined && (
                      <Text color={line.lead.color} bold={line.lead.bold}>{line.lead.text}</Text>
                    )}
                    {previewPath !== undefined || openPath !== undefined ? (
                      <Box
                        onClick={(event: ClickEvent) => {
                          // Stop propagation so the row's fold toggle does not
                          // fire when clicking the path.
                          event.stopImmediatePropagation()
                          if (previewPath !== undefined) onPreviewFile?.(previewPath)
                          else if (openPath !== undefined) onOpenFile?.(openPath)
                        }}
                      >
                        <Text
                          color={line.tone === 'path' ? 'ide' : line.color}
                          underline={line.tone === 'path'}
                          bold={line.bold}
                        >{line.text}</Text>
                        {line.suffix !== undefined && <Text dimColor>{line.suffix}</Text>}
                      </Box>
                    ) : (
                      <Text
                        bold={line.bold}
                        color={
                          line.color ?? (
                            line.tone === 'add'
                              ? 'diffAddedWord'
                              : line.tone === 'del'
                                ? 'diffRemovedWord'
                                : line.tone === 'error'
                                  ? 'error'
                                  : line.tone === 'hint'
                                    ? 'subtle'
                                    : line.tone === 'path'
                                      ? 'ide'
                                      : undefined
                          )
                        }
                        dimColor={(line.tone === 'dim' && !(line.revealOnHover === true && hovered)) || line.tone === 'live'}
                        wrap={line.tone === 'live' ? 'truncate-end' : 'wrap'}
                      >
                        {line.tone === 'plain' && syntaxLanguage !== undefined ? (
                          <SyntaxText text={line.text} sourceText={bodySource} lineIndex={index} language={syntaxLanguage} />
                        ) : (
                          line.text === '' ? ' ' : line.text
                        )}
                        {line.suffix !== undefined && <Text dimColor>{line.suffix}</Text>}
                      </Text>
                    )}
                  </Box>
                </Box>
                {thumbPath !== undefined && (
                  <Box flexDirection="column" paddingLeft={3}>
                    <PresentedImageThumb path={thumbPath} availableColumns={columns - 6}
                      onPreview={onPreviewFile ?? onOpenFile} suppressGraphics={suppressImageGraphics}
                      spacer={index < shownLines.length - 1} />
                  </Box>
                )}
              </React.Fragment>
            )
          })
        )}
        {stripPaths !== undefined && (
          <Box flexDirection="column" paddingLeft={3}>
            <PresentedImageStrip paths={stripPaths} onPreview={onPreviewFile ?? onOpenFile}
              suppressGraphics={suppressImageGraphics} spacer />
          </Box>
        )}
        {sendMessage !== undefined && sendMessageState !== undefined && (
          <Box flexDirection="row">
            <Box width={3} flexShrink={0}>
              <Text dimColor>{GUTTER_REST}</Text>
            </Box>
            <Text color={agentMessageStateColor(sendMessageState)}>{agentMessageStateText(sendMessageState)}</Text>
            {sendMessageResumed !== undefined && (
              <Text dimColor>{` · ${t('send-message-card-resumed', { id: sendMessageResumed })}`}</Text>
            )}
            {sendMessageState === 'unknown' && (
              <Text dimColor italic>{` · ${t('agent-message-no-delivery-fact')}`}</Text>
            )}
          </Box>
        )}
        {useSplitDiff && disclosure.length > 0 && disclosure.map((line, index) => (
          <Box key={`disclosure-${index}`} flexDirection="row">
            <Box width={3} flexShrink={0}>
              <Text dimColor>{GUTTER_REST}</Text>
            </Box>
            <Text dimColor>{line.text}</Text>
          </Box>
        ))}
        {useSplitDiff && footnote !== undefined && (
          <Box flexDirection="row">
            <Box width={3} flexShrink={0}>
              <Text dimColor>{GUTTER_REST}</Text>
            </Box>
            <Text color="subtle">{footnote}</Text>
          </Box>
        )}
      </Box>
    </Box>
  )
}
