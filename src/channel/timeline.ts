/**
 * Backend-neutral read model of a task timeline (`ChannelUi.timeline`): the
 * weighted progress, inherited priorities, tree order and the receipt card
 * text shared by the side panel, its footer strip and the transcript card.
 *
 * The weighting is a port of the DSH timeline plugin's `measureAll` /
 * `prioritiesOf` (`packages/experimental/timeline/src/tasks.ts`), so the bar
 * here and the web client's agree; the plugin itself is never imported.
 *
 * @module
 */

import type { I18nKey } from '../i18n.js'
import { t } from '../i18n.js'
import type {
  TimelineAnnotation,
  TimelinePriority,
  TimelineReceipt,
  TimelineTask,
  TimelineTaskStatus,
  TimelineTree,
  TimelineView,
} from '../adapter/ports/channel-view.js'

/** The four parts a segmented progress bar shows. */
export type TimelineProgressPart = 'done' | 'active' | 'pending' | 'blocked'

/** Weighted completion of one task, group, or (at `null`) the whole tree. */
export interface TimelineMeasure {
  /** 0..1; an unfinished group is capped below 1. */
  readonly progress: number
  readonly status: TimelineTaskStatus
  /** Weighted shares by part (they sum to 1), on the measure that asked for them. */
  readonly parts?: Readonly<Record<TimelineProgressPart, number>>
}

interface MutableMeasure {
  progress: number
  status: TimelineTaskStatus
  parts?: Record<TimelineProgressPart, number>
}

const PARTS: readonly TimelineProgressPart[] = ['done', 'active', 'pending', 'blocked']

function emptyParts(): Record<TimelineProgressPart, number> {
  return { done: 0, active: 0, pending: 0, blocked: 0 }
}

/** Where an unfinished share counts: paused work reads as pending. */
function remainderPart(status: TimelineTaskStatus): 'active' | 'pending' | 'blocked' {
  return status === 'active' || status === 'blocked' ? status : 'pending'
}

/**
 * The live plan: non-retired tasks grouped under their parent, siblings in
 * the order the agent wrote them. Only what the root reaches through live
 * parents is in the plan — the producer's `measureAll` and the web client's
 * task tree both walk from the root, so a live task under a retired or
 * missing parent (which the producer's writer refuses to create) is neither
 * shown, counted nor measured anywhere here.
 * @param tasks - one tree's tasks.
 * @returns the children of each parent id (`null` = top level) and the
 *   reachable tasks in depth-first order with their depth.
 */
function livePlan(tasks: readonly TimelineTask[]): {
  readonly children: ReadonlyMap<string | null, readonly TimelineTask[]>
  readonly reachable: readonly { readonly task: TimelineTask; readonly depth: number }[]
} {
  const children = new Map<string | null, TimelineTask[]>()
  for (const task of tasks) {
    if (task.status === 'retired') continue
    const siblings = children.get(task.parent)
    if (siblings === undefined) children.set(task.parent, [task])
    else siblings.push(task)
  }
  const reachable: { task: TimelineTask; depth: number }[] = []
  // A cycle cannot come from the producer (it rejects one); a corrupt value
  // must still not hang the renderer.
  const seen = new Set<string>()
  const walk = (parent: string | null, depth: number): void => {
    for (const task of children.get(parent) ?? []) {
      if (seen.has(task.id)) continue
      seen.add(task.id)
      reachable.push({ task, depth })
      walk(task.id, depth + 1)
    }
  }
  walk(null, 0)
  return { children, reachable }
}

/**
 * Measure every task of the live plan (see {@link livePlan}) and the virtual
 * root (`null`), weighting siblings by their relative effort exactly as the
 * producer does.
 * @param tasks - one tree's tasks.
 * @param withParts - also compute the segmented-bar shares.
 * @returns the measure of each task id and of the whole tree at `null`.
 */
export function measureTimeline(
  tasks: readonly TimelineTask[],
  withParts = false,
): ReadonlyMap<string | null, TimelineMeasure> {
  // Visiting from the root measures exactly the live plan's reachable tasks.
  const { children } = livePlan(tasks)
  const result = new Map<string | null, TimelineMeasure>()
  const visiting = new Set<string | null>()
  const visit = (id: string | null): MutableMeasure | undefined => {
    const rows = children.get(id)
    // A cycle cannot come from the producer (it rejects one); a corrupt
    // value must still not hang the renderer.
    if (rows === undefined || visiting.has(id)) return undefined
    visiting.add(id)
    const values = rows.map(task => {
      const value: MutableMeasure = visit(task.id) ?? {
        progress: task.status === 'done' ? 1 : task.done[0] / task.done[1],
        status: task.status,
      }
      if (withParts && value.parts === undefined) {
        value.parts = emptyParts()
        value.parts.done = value.progress
        value.parts[remainderPart(value.status)] += 1 - value.progress
      }
      result.set(task.id, value)
      return { task, value }
    })
    visiting.delete(id)
    const largest = Math.max(...rows.map(task => task.weight))
    const total = values.reduce((sum, { task }) => sum + task.weight / largest, 0)
    const states = values.map(({ value }) => value.status)
    const status: TimelineTaskStatus = states.every(state => state === 'done')
      ? 'done'
      : states.includes('active')
        ? 'active'
        : states.includes('blocked')
          ? 'blocked'
          : states.includes('paused') ? 'paused' : 'pending'
    const value: MutableMeasure = {
      progress: status === 'done'
        ? 1
        : Math.min(0.9999, values.reduce((sum, { task, value: item }) => sum + (task.weight / largest) * item.progress, 0) / total),
      status,
    }
    if (withParts) {
      const parts = emptyParts()
      for (const { task, value: item } of values) {
        for (const part of PARTS) parts[part] += (task.weight / largest / total) * (item.parts?.[part] ?? 0)
      }
      // Keep the completion cap without losing the remaining work's proportions.
      parts.done = value.progress
      const rest = parts.active + parts.pending + parts.blocked
      for (const part of ['active', 'pending', 'blocked'] as const) {
        parts[part] = rest === 0 ? 0 : (parts[part] / rest) * (1 - value.progress)
      }
      if (rest === 0) parts[remainderPart(status)] = 1 - value.progress
      value.parts = parts
    }
    result.set(id, value)
    return value
  }
  visit(null)
  return result
}

/**
 * Effective priorities: a task without its own inherits its nearest ancestor's.
 * @param tasks - one tree's tasks.
 * @returns each task's effective priority (`null` = none).
 */
export function effectivePriorities(tasks: readonly TimelineTask[]): ReadonlyMap<string, TimelinePriority | null> {
  const byId = new Map(tasks.map(task => [task.id, task]))
  const result = new Map<string, TimelinePriority | null>()
  const visit = (task: TimelineTask, seen: Set<string>): TimelinePriority | null => {
    const known = result.get(task.id)
    if (known !== undefined || result.has(task.id)) return known ?? null
    seen.add(task.id)
    const parent = task.parent === null || seen.has(task.parent) ? undefined : byId.get(task.parent)
    const priority = task.priority ?? (parent === undefined ? null : visit(parent, seen))
    result.set(task.id, priority)
    return priority
  }
  for (const task of tasks) visit(task, new Set())
  return result
}

/** Leaf counts of a tree's plan (retired work excluded). */
export interface TimelineCounts {
  readonly leaves: number
  readonly done: number
  readonly active: number
  readonly blocked: number
  readonly paused: number
}

/**
 * Count the live plan's leaves by status (a task with live children is a
 * group; see {@link livePlan} for what is in the plan).
 * @param tasks - one tree's tasks.
 * @returns the leaf counts.
 */
export function timelineCounts(tasks: readonly TimelineTask[]): TimelineCounts {
  const { children, reachable } = livePlan(tasks)
  const leaves = reachable.map(row => row.task).filter(task => (children.get(task.id)?.length ?? 0) === 0)
  const count = (status: TimelineTaskStatus): number => leaves.filter(task => task.status === status).length
  return { leaves: leaves.length, done: count('done'), active: count('active'), blocked: count('blocked'), paused: count('paused') }
}

/** One visible row of a flattened task tree. */
export interface TimelineTaskRow {
  readonly task: TimelineTask
  readonly depth: number
  /** Whether the task has live children (a group). */
  readonly group: boolean
}

/**
 * Depth-first rows of the live plan, siblings in the order the agent wrote
 * them. Retired tasks are out of the plan, and so is anything only reachable
 * through a retired or missing parent — the same rule as the measure and the
 * counts (see {@link livePlan}), so every row the panel draws is part of the
 * progress it shows.
 * @param tasks - one tree's tasks.
 * @returns the rows to render.
 */
export function flattenTimeline(tasks: readonly TimelineTask[]): readonly TimelineTaskRow[] {
  const { children, reachable } = livePlan(tasks)
  return reachable.map(({ task, depth }) => ({ task, depth, group: (children.get(task.id)?.length ?? 0) > 0 }))
}

/**
 * Trees in reading order: the agent's active tree first, the rest as created.
 * @param view - the timeline.
 * @returns the ordered trees.
 */
export function orderedTrees(view: TimelineView): readonly TimelineTree[] {
  const active = view.trees.find(tree => tree.id === view.activeTreeId)
  return active === undefined ? view.trees : [active, ...view.trees.filter(tree => tree !== active)]
}

/**
 * Whether a timeline has anything to show (a tree, a report, or a failure).
 * @param view - the timeline, when the backend publishes one.
 * @returns whether the panel has content.
 */
export function timelineHasContent(view: TimelineView | undefined): view is TimelineView {
  return view !== undefined && (view.trees.length > 0 || view.reports.length > 0 || view.error !== null)
}

/**
 * The newest pause/continue request on exactly this tree or task.
 * @param annotations - the session's notes and requests.
 * @param tree - the tree id.
 * @param task - the task id; absent = the tree itself.
 * @returns the request, when there is one.
 */
export function latestTimelineControl(
  annotations: readonly TimelineAnnotation[],
  tree: string,
  task?: string,
): TimelineAnnotation | undefined {
  for (let index = annotations.length - 1; index >= 0; index -= 1) {
    const item = annotations[index]!
    if (item.control === undefined || item.target.kind === 'report' || item.target.tree !== tree) continue
    if (task === undefined ? item.target.kind === 'tree' : item.target.kind === 'task' && item.target.task === task) return item
  }
  return undefined
}

/** One-cell status glyphs (the minimal-UI-safe set). */
/**
 * The longest note the producer saves (`annotationText` in
 * `packages/experimental/timeline/src/records.ts`: trimmed, 1..4000 UTF-16
 * units). Checked before sending so a long draft is not refused remotely.
 */
export const TIMELINE_NOTE_MAX_CHARS = 4000

export const TIMELINE_STATUS_GLYPH: Readonly<Record<TimelineTaskStatus, string>> = {
  pending: '○',
  active: '●',
  paused: '‖',
  blocked: '⊘',
  done: '✓',
  retired: '–',
}

const STATUS_LABEL: Readonly<Record<TimelineTaskStatus, I18nKey>> = {
  pending: 'task-timeline-status-pending',
  active: 'task-timeline-status-active',
  paused: 'task-timeline-status-paused',
  blocked: 'task-timeline-status-blocked',
  done: 'task-timeline-status-done',
  retired: 'task-timeline-status-retired',
}

/**
 * The status in the reader's language.
 * @param status - a task status.
 * @returns its label.
 */
export function timelineStatusLabel(status: TimelineTaskStatus): string {
  return t(STATUS_LABEL[status])
}

/**
 * Progress as a whole percent; unfinished work never rounds up to 100%.
 * @param progress - 0..1.
 * @returns e.g. `58%`.
 */
export function formatTimelinePercent(progress: number): string {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(progress) ? progress : 0))
  return `${clamped >= 1 ? 100 : Math.min(99, Math.floor(clamped * 100))}%`
}

/**
 * Split a bar of `width` cells into whole-cell segments by part shares.
 * Largest remainders take the leftover cells, so the cells always sum to
 * `width` and an unfinished plan never paints as fully done.
 * @param parts - weighted shares (sum 1).
 * @param width - bar width in cells.
 * @returns cells per part, in bar order.
 */
export function timelineBarCells(
  parts: Readonly<Record<TimelineProgressPart, number>>,
  width: number,
): readonly { readonly part: TimelineProgressPart; readonly cells: number }[] {
  const cells = Math.max(0, Math.floor(width))
  const exact = PARTS.map(part => ({ part, value: Math.max(0, parts[part]) * cells }))
  const result = exact.map(({ part, value }) => ({ part, cells: Math.floor(value), rest: value - Math.floor(value) }))
  let left = cells - result.reduce((sum, item) => sum + item.cells, 0)
  for (const item of [...result].sort((a, b) => b.rest - a.rest)) {
    if (left <= 0) break
    if (item.part === 'done' && parts.done < 1 && item.cells + 1 >= cells) continue
    item.cells += 1
    left -= 1
  }
  return result.map(({ part, cells: count }) => ({ part, cells: count }))
}

/**
 * The transcript card body of a `timeline_tasks` receipt: the tree's move and
 * one line per changed task (at most six, then a count of the rest).
 * @param receipt - the narrowed receipt.
 * @returns card lines.
 */
export function timelineReceiptLines(receipt: TimelineReceipt): string[] {
  const where = receipt.branch === null ? receipt.title : `${receipt.title} › ${receipt.branch}`
  const lines = [`◆ ${where} · ${formatTimelinePercent(receipt.before)} → ${formatTimelinePercent(receipt.after)}`]
  for (const task of receipt.tasks) {
    const move = task.before === task.after
      ? formatTimelinePercent(task.after)
      : `${formatTimelinePercent(task.before)} → ${formatTimelinePercent(task.after)}`
    const note = task.note.trim() === '' ? '' : ` · ${task.note.trim().replace(/\s+/g, ' ')}`
    lines.push(`${TIMELINE_STATUS_GLYPH[task.status]} ${task.title} · ${move}${note}`)
  }
  const more = receipt.total - receipt.tasks.length
  if (more > 0) lines.push(t('task-timeline-receipt-more', { n: String(more) }))
  return lines
}
