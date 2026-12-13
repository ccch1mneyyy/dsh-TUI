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
 * `Patch(src/a.ts)`, `Patch(old/a.ts → new/a.ts)`, `Patch(3 files)`.
 * A stopped commit keeps its state: `Patch(stopped) · src/a.ts`.
 *
 * The target list is parsed from the patch input's own file headers rather
 * than from the presentation's `diffs`. A call preview drops deletions (they
 * have no before/after text) and a settled move arrives as two diffs
 * (destination plus source removal), so `diffs` cannot name or count the
 * requested files.
 *
 * The rewrite is self-expiring: it fires only while the upstream title is
 * still one of the pinned `Apply patch` strings. A wording change upstream
 * wins silently instead of fighting a second source of truth.
 *
 * @module
 */
import type { ToolCallView, ToolResultView } from './channel/types.js'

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

const FILE_HEADER = /^\*\*\* (Add|Update|Delete) File: (.+)$/u
const MOVE_HEADER = /^\*\*\* Move to: (.+)$/u

/** Upstream titles this module owns; anything else is left untouched. */
const UPSTREAM_TITLE = 'Apply patch'
const UPSTREAM_STOPPED = 'Apply patch (stopped)'
const UPSTREAM_CALL = /^Apply patch \(\d+ files?\)$/u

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

/** One target's display label: a path, or a move's `source → destination`. */
function labelOf(target: PatchTarget): string {
  return target.moveTo === undefined ? target.path : `${target.path} → ${target.moveTo}`
}

/**
 * The files a patch names, in patch order and deduped by label. Headers are
 * read line by line so a `*** Move to:` attaches to its update; malformed
 * input, a patch without headers, and non-patch args all yield undefined.
 */
export function patchTargets(rawArgs: string): readonly PatchTarget[] | undefined {
  const input = patchInput(rawArgs)
  if (input === undefined) return undefined
  const drafts: TargetDraft[] = []
  let current: TargetDraft | undefined
  for (const rawLine of input.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    const file = FILE_HEADER.exec(line)
    if (file !== null) {
      const path = file[2]!.trim()
      current = path === ''
        ? undefined
        : { path, kind: file[1] === 'Add' ? 'add' : file[1] === 'Update' ? 'update' : 'delete' }
      if (current !== undefined) drafts.push(current)
      continue
    }
    const move = MOVE_HEADER.exec(line)
    if (move !== null && current?.kind === 'update') {
      const destination = move[1]!.trim()
      if (destination !== '') current.moveTo = destination
    }
  }
  if (drafts.length === 0) return undefined
  const seen = new Set<string>()
  const targets: PatchTarget[] = []
  for (const draft of drafts) {
    const label = labelOf(draft)
    if (seen.has(label)) continue
    seen.add(label)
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
 * longer exists, so it stays plain text.
 */
export function patchFilePath(targets: readonly PatchTarget[]): string | undefined {
  if (targets.length !== 1) return undefined
  const only = targets[0]!
  if (only.kind === 'delete') return undefined
  if (only.moveTo === undefined) return only.path
  // `HeaderTitle` underlines the FIRST occurrence of the path in the title;
  // a destination that also spells part of the source (`a.ts.bak` → `a.ts`)
  // would underline and open the wrong side, so leave that move plain.
  return only.path.includes(only.moveTo) ? undefined : only.moveTo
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
