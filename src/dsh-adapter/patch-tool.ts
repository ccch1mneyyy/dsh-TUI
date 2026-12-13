/**
 * Card header for the `apply_patch` tool.
 *
 * `dsh-tool-fs` presents a patch as one diff card whose title is a constant:
 * `Apply patch (N file[s])` while the call runs, `Apply patch` once settled
 * (or `Apply patch (stopped)` when the commit stopped partway). The card's
 * single-file diff body deliberately omits the path — the header is expected
 * to carry it — so a patch on one file named no file at all.
 *
 * This adapter is the layer allowed to decide presentation (`agent/
 * presentation.ts`), so it rewrites the title into the same `Name(args)`
 * shape as the session-search and worktree cards: the tool stays one
 * emphasized word and the targets sit in parentheses.
 *
 * `Patch(src/a.ts)`, `Patch(old/a.ts → new/a.ts)`, `Patch(4 files)`.
 * A stopped commit keeps its state: `Patch(stopped) · src/a.ts`.
 *
 * The target list is parsed from the patch input's own file headers rather
 * than from the presentation's `diffs`. A call preview drops deletions (they
 * have no before/after text) and settled metadata drops creations (and a
 * move's new destination) or emits source removal separately, so `diffs`
 * cannot name or count the requested files.
 *
 * The rewrite is self-expiring: it fires only while the upstream title is
 * still one of the pinned `Apply patch` strings. A wording change upstream
 * wins silently instead of fighting a second source of truth.
 *
 * @module
 */
import type { ToolCallView, ToolResultView } from './channel/types.js'
import { capCells, flattenPasteInline } from './sanitize.js'

/** The model-facing tool id. */
export const APPLY_PATCH_TOOL = 'apply_patch'

/** One file the patch names, in patch order. */
export interface PatchTarget {
  readonly path: string
  readonly kind: 'add' | 'update' | 'delete'
  /** The `*** Move to:` destination of an update. */
  readonly moveTo?: string
}

/** The mutable draft the line scan fills before dedupe. */
interface TargetDraft {
  path: string
  kind: PatchTarget['kind']
  moveTo?: string
}

const ADD_PREFIX = '*** Add File: '
const UPDATE_PREFIX = '*** Update File: '
const DELETE_PREFIX = '*** Delete File: '
const MOVE_PREFIX = '*** Move to: '
const END_PATCH = '*** End Patch'

/** Upstream titles this module owns; anything else is left untouched. */
const UPSTREAM_TITLE = 'Apply patch'
const UPSTREAM_STOPPED = 'Apply patch (stopped)'
const UPSTREAM_CALL = /^Apply patch \(\d+ files?\)$/u

/** Bidi overrides/isolates and invisible separators that could spoof a path. */
const BIDI_AND_INVISIBLE = /[\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/gu

/** Display-cell cap per path segment in the one-line card header. */
const PATH_DISPLAY_MAX_CELLS = 200

function isUpstreamTitle(title: string | undefined): boolean {
  return title === UPSTREAM_TITLE || title === UPSTREAM_STOPPED
    || (title !== undefined && UPSTREAM_CALL.test(title))
}

/** The call's patch text, or undefined when the args are not that shape. */
function patchInput(rawArgs: string): string | undefined {
  try {
    const args: unknown = JSON.parse(rawArgs)
    if (typeof args !== 'object' || args === null) return undefined
    const input = (args as { input?: unknown }).input
    return typeof input === 'string' ? input : undefined
  } catch {
    return undefined
  }
}

/**
 * Sanitize one untrusted model-authored path segment for the one-line header:
 * strip OSC/CSI escape sequences, C0/C1 control bytes and bidi/invisible marks
 * while preserving ordinary spaces (including leading spaces in filenames),
 * then bound its width in terminal cells.
 */
function displayPathOf(raw: string): string {
  // Strip ST- or BEL-terminated OSC sequences non-greedily before handing off
  // to flattenPasteInline (whose OSC regex stops only at BEL).
  const withoutOsc = raw.replace(/\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)/gu, '')
  const plain = flattenPasteInline(withoutOsc).replace(BIDI_AND_INVISIBLE, '')
  const capped = capCells(plain, PATH_DISPLAY_MAX_CELLS)
  return capped === plain ? plain : `${capCells(plain, PATH_DISPLAY_MAX_CELLS - 1)}…`
}

/** One target's raw identity label for dedupe. */
function rawLabelOf(target: PatchTarget): string {
  return target.moveTo === undefined ? target.path : `${target.path} → ${target.moveTo}`
}

/** One target's sanitized display label: a path, or a move's `source → destination`. */
function labelOf(target: PatchTarget): string {
  const path = displayPathOf(target.path)
  return target.moveTo === undefined ? path : `${path} → ${displayPathOf(target.moveTo)}`
}

/**
 * Parse one file-header line (`*** Add|Update|Delete File: <path>`), keeping
 * any leading spaces in `<path>` to match `@deepseek-ai/dsh-fs-patch`.
 */
function parseFileHeader(header: string): TargetDraft | undefined {
  let kind: PatchTarget['kind']
  let rawPath: string
  if (header.startsWith(ADD_PREFIX)) {
    kind = 'add'
    rawPath = header.slice(ADD_PREFIX.length)
  } else if (header.startsWith(UPDATE_PREFIX)) {
    kind = 'update'
    rawPath = header.slice(UPDATE_PREFIX.length)
  } else if (header.startsWith(DELETE_PREFIX)) {
    kind = 'delete'
    rawPath = header.slice(DELETE_PREFIX.length)
  } else {
    return undefined
  }
  if (rawPath.trim() === '' || displayPathOf(rawPath).trim() === '') return undefined
  return { path: rawPath, kind }
}

/**
 * The files a patch names, in patch order and deduped by label (later
 * operations on the same path update its final kind). Headers follow
 * `@deepseek-ai/dsh-fs-patch`'s whitespace rules: leading whitespace is
 * trimmed only outside `update` mode so space-prefixed diff context lines
 * cannot be mistaken for file headers, and leading spaces inside paths are
 * preserved. Malformed input, a patch without headers, and non-patch args
 * all yield undefined.
 */
export function patchTargets(rawArgs: string): readonly PatchTarget[] | undefined {
  const input = patchInput(rawArgs)
  if (input === undefined) return undefined
  const drafts: TargetDraft[] = []
  let current: TargetDraft | undefined
  let sawHunk = false
  for (const rawLine of input.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    // Mirror dsh-fs-patch `parse.ts`: only non-update mode trims leading
    // whitespace; inside an update, a leading space opens a context line.
    const header = current?.kind === 'update' ? line.trimEnd() : line.trim()
    if (header === END_PATCH) break
    if (header.startsWith(ADD_PREFIX) || header.startsWith(UPDATE_PREFIX) || header.startsWith(DELETE_PREFIX)) {
      current = parseFileHeader(header)
      // Fail closed if any recognized file header cannot be safely represented:
      // dropping it would miscount a multi-file patch (and even turn a 2-file
      // patch into a clickable single-file header).
      if (current === undefined) return undefined
      sawHunk = false
      drafts.push(current)
      continue
    }
    if (current?.kind === 'update') {
      if (!sawHunk && current.moveTo === undefined && header.startsWith(MOVE_PREFIX)) {
        const destination = header.slice(MOVE_PREFIX.length)
        if (destination.trim() === '' || displayPathOf(destination).trim() === '') return undefined
        current.moveTo = destination
        continue
      }
      if (header !== '') sawHunk = true
    }
  }
  if (drafts.length === 0) return undefined
  const indexByLabel = new Map<string, number>()
  const targets: PatchTarget[] = []
  for (const draft of drafts) {
    const label = rawLabelOf(draft)
    const existing = indexByLabel.get(label)
    if (existing !== undefined) {
      // Later operations on the same path determine its final existence
      // (e.g. update then delete -> delete; delete then add -> add).
      targets[existing] = draft
      continue
    }
    indexByLabel.set(label, targets.length)
    targets.push(draft)
  }
  return targets
}

/**
 * The header title: one to three targets are named, a larger patch reports
 * its count. `stopped` leads so a state that the status dot does not show
 * survives header truncation.
 */
export function patchTitle(targets: readonly PatchTarget[], stopped: boolean): string {
  const labels = targets.map(labelOf)
  const body = labels.length <= 3 ? labels.join(', ') : `${labels.length} files`
  return stopped ? `Patch(stopped) · ${body}` : `Patch(${body})`
}

/**
 * The click target for a header that names exactly one file: the destination
 * of a move, else the updated/added path. A deletion names a path that no
 * longer exists, so it stays plain text; a path altered by display
 * sanitization (control/bidi bytes or cell clipping) also stays plain.
 */
export function patchFilePath(targets: readonly PatchTarget[]): string | undefined {
  if (targets.length !== 1) return undefined
  const only = targets[0]!
  if (only.kind === 'delete') return undefined
  const candidate = only.moveTo ?? only.path
  if (displayPathOf(candidate) !== candidate) return undefined
  if (only.moveTo === undefined) return candidate
  // Leave the move plain when the destination also spells part of the source
  // (`a.ts.bak` → `a.ts`), keeping the click target unambiguous.
  return only.path.includes(only.moveTo) || displayPathOf(only.path).includes(only.moveTo)
    ? undefined
    : candidate
}

/** The title/filePath rewrite, shared by the call and result views. */
function refinedTitle(
  view: { readonly title?: string },
  rawArgs: string,
): { title: string; filePath?: string } | undefined {
  if (!isUpstreamTitle(view.title)) return undefined
  const targets = patchTargets(rawArgs)
  if (targets === undefined) return undefined
  const filePath = patchFilePath(targets)
  return {
    title: patchTitle(targets, view.title === UPSTREAM_STOPPED),
    ...(filePath === undefined ? {} : { filePath }),
  }
}

/**
 * Rewrite an `apply_patch` call card's header.
 *
 * @param name - Tool name.
 * @param view - The upstream presentation view for this call, if any.
 * @param rawArgs - The call's JSON arguments, as persisted.
 * @returns The upstream view untouched unless the tool, the pinned title and
 *   a parseable patch all line up; else a retitled copy carrying the single
 *   file's click target.
 */
export function refineApplyPatchCallTitle(
  name: string,
  view: ToolCallView | undefined,
  rawArgs: string,
): ToolCallView | undefined {
  if (name !== APPLY_PATCH_TOOL || view === undefined || view.card !== 'diff') return view
  const refined = refinedTitle(view, rawArgs)
  return refined === undefined ? view : { ...view, ...refined }
}

/**
 * Rewrite a settled `apply_patch` card's header, preserving the upstream
 * `(stopped)` state.
 *
 * @param name - Tool name.
 * @param view - The upstream presentation view for this result, if any.
 * @param rawArgs - The call's JSON arguments, as persisted.
 * @returns The upstream view untouched unless the tool, the pinned title and
 *   a parseable patch all line up; else a retitled copy carrying the single
 *   file's click target.
 */
export function refineApplyPatchResultTitle(
  name: string,
  view: ToolResultView | undefined,
  rawArgs: string,
): ToolResultView | undefined {
  if (name !== APPLY_PATCH_TOOL || view === undefined || view.card !== 'diff') return view
  const refined = refinedTitle(view, rawArgs)
  return refined === undefined ? view : { ...view, ...refined }
}
