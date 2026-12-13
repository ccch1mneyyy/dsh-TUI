/**
 * The DSH task timeline (`@deepseek-ai/dsh-timeline`, an optional bundle):
 * the read side of its `timeline` session projection, its `timeline_tasks`
 * receipt, and the user edits the web client makes through `ctx.timeline`.
 *
 * The producer package is never imported. Every wire value is narrowed here
 * against a local copy of the shape (`records.ts` `viewSchema` /
 * `taskReceiptSchema`, `protocol.ts` `editRequestSchema` in
 * `packages/experimental/timeline`), and the service is shape-probed per call:
 * it is absent whenever the bundle is off.
 *
 * Edits follow the web client (`src/client/actions.ts`): a priority or a tree
 * removal is one service edit; a pause/continue request or a discussion note
 * is saved first and then posted to the conversation as a visible user
 * message (steered into a running turn, queued otherwise), because the agent
 * owns every task change. A request's delivery is recorded afterwards.
 *
 * @module
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type {
  TimelineAnnotation,
  TimelineEditOutcome,
  TimelineEditRequest,
  TimelinePriority,
  TimelineReceipt,
  TimelineReport,
  TimelineTarget,
  TimelineTask,
  TimelineTaskStatus,
  TimelineTree,
  TimelineView,
} from '../adapter/ports/channel-view.js'
import { timelineStatusLabel } from '../channel/timeline.js'
import { WORKING_GATE_NOTICES } from '../commands.js'
import { t } from '../i18n.js'
import { attachSessionProjection, createSessionProjectionStore, type SessionProjectionStore } from './session-projection-store.js'

/** The projection key the timeline plugin publishes. */
export const TIMELINE_PROJECTION_KEY = 'timeline'

/** The tool whose result carries a progress receipt in `meta.timeline`. */
export const TIMELINE_TASKS_TOOL = 'timeline_tasks'

const STATUSES: ReadonlySet<string> = new Set(['pending', 'active', 'paused', 'blocked', 'done', 'retired'])
const PRIORITIES: ReadonlySet<string> = new Set(['P0', 'P1', 'P2', 'P3'])
const CONTROL_OUTCOMES: ReadonlySet<string> = new Set(['applied', 'completed', 'unavailable', 'answered', 'superseded'])
const DELIVERIES: ReadonlySet<string> = new Set(['sending', 'accepted', 'unknown'])

type Data = Readonly<Record<string, unknown>>

function isRecord(value: unknown): value is Data {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function textOr(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback
}

function strings(value: unknown): readonly string[] | undefined {
  return Array.isArray(value) && value.every(item => typeof item === 'string') ? value as string[] : undefined
}

function asTask(value: unknown): TimelineTask | undefined {
  if (!isRecord(value)) return undefined
  const { id, parent, title, status, done } = value
  if (typeof id !== 'string' || typeof title !== 'string' || typeof status !== 'string' || !STATUSES.has(status)) return undefined
  if (parent !== null && typeof parent !== 'string') return undefined
  if (!Array.isArray(done) || done.length !== 2 || !isNumber(done[0]) || !isNumber(done[1]) || done[1] <= 0 || done[0] < 0) return undefined
  const priority = value.priority
  return {
    id,
    parent,
    title,
    description: textOr(value.description, ''),
    status: status as TimelineTaskStatus,
    done: [Math.min(done[0], done[1]), done[1]],
    weight: isNumber(value.timeShare) && value.timeShare > 0 ? value.timeShare : 1,
    remaining: isNumber(value.remaining) ? value.remaining : null,
    mode: value.mode === 'parallel' ? 'parallel' : 'serial',
    note: textOr(value.note, ''),
    details: textOr(value.details, ''),
    priority: typeof priority === 'string' && PRIORITIES.has(priority) ? priority as TimelinePriority : null,
    updatedAt: isNumber(value.updatedAt) ? value.updatedAt : 0,
  }
}

/** A tree with one unreadable task is dropped whole: a half tree would misweigh. */
function asTree(value: unknown): TimelineTree | undefined {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.title !== 'string' || !Array.isArray(value.tasks)) return undefined
  const tasks: TimelineTask[] = []
  for (const raw of value.tasks) {
    const task = asTask(raw)
    if (task === undefined) return undefined
    tasks.push(task)
  }
  return {
    id: value.id,
    title: value.title,
    description: textOr(value.description, ''),
    tasks,
    createdAt: isNumber(value.createdAt) ? value.createdAt : 0,
  }
}

function asTarget(value: unknown): TimelineTarget | undefined {
  if (!isRecord(value)) return undefined
  if (value.kind === 'report') return typeof value.report === 'string' ? { kind: 'report', report: value.report } : undefined
  if (typeof value.tree !== 'string') return undefined
  if (value.kind === 'tree') return { kind: 'tree', tree: value.tree }
  if (value.kind === 'task' && typeof value.task === 'string') return { kind: 'task', tree: value.tree, task: value.task }
  return undefined
}

function asAnnotation(value: unknown): TimelineAnnotation | undefined {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.text !== 'string' || !isNumber(value.createdAt)) return undefined
  const target = asTarget(value.target)
  if (target === undefined) return undefined
  const reply = value.reply
  if (reply !== null && !(isRecord(reply) && typeof reply.text === 'string' && isNumber(reply.createdAt))) return undefined
  const base = {
    id: value.id,
    target,
    text: value.text,
    createdAt: value.createdAt,
    reply: reply === null ? null : { text: reply.text as string, createdAt: reply.createdAt as number },
  }
  const control = value.control
  if (control === undefined) return base
  if (!isRecord(control) || (control.action !== 'pause' && control.action !== 'resume')) return undefined
  if (typeof control.delivery !== 'string' || !DELIVERIES.has(control.delivery)) return undefined
  const outcome = control.outcome
  if (outcome !== null && !(isRecord(outcome) && typeof outcome.status === 'string' && CONTROL_OUTCOMES.has(outcome.status) && isNumber(outcome.at))) return undefined
  return {
    ...base,
    control: {
      action: control.action,
      delivery: control.delivery as 'sending' | 'accepted' | 'unknown',
      outcome: outcome === null
        ? null
        : { status: outcome.status as NonNullable<NonNullable<TimelineAnnotation['control']>['outcome']>['status'], at: outcome.at as number },
    },
  }
}

function asReport(value: unknown): TimelineReport | undefined {
  if (!isRecord(value) || typeof value.id !== 'string' || !isNumber(value.level) || !isNumber(value.start) || !isNumber(value.end)) return undefined
  const summary = value.summary
  if (!isRecord(summary)) return undefined
  const progress = strings(summary.progress)
  const uncertainties = strings(summary.uncertainties)
  const userActions = strings(summary.userActions)
  if (progress === undefined || uncertainties === undefined || userActions === undefined) return undefined
  return {
    id: value.id,
    level: value.level,
    start: value.start,
    end: value.end,
    source: value.source === 'no-activity' ? 'no-activity' : 'model',
    summary: { progress, uncertainties, userActions },
  }
}

/**
 * Narrow one `timeline` projection value. A value without a tree list is not
 * a timeline and is dropped; within one, unreadable trees, reports and notes
 * are dropped individually. Task history is not carried (nothing renders it).
 * @param value - the raw wire value.
 * @returns the narrowed timeline, or `undefined`.
 */
export function asTimelineView(value: unknown): TimelineView | undefined {
  if (!isRecord(value) || !Array.isArray(value.trees)) return undefined
  const pick = <T>(items: unknown, narrow: (item: unknown) => T | undefined): T[] =>
    Array.isArray(items) ? items.flatMap(item => { const narrowed = narrow(item); return narrowed === undefined ? [] : [narrowed] }) : []
  const trees = pick(value.trees, asTree)
  const activeTreeId = typeof value.activeTreeId === 'string' && trees.some(tree => tree.id === value.activeTreeId) ? value.activeTreeId : null
  return {
    trees,
    annotations: pick(value.annotations, asAnnotation),
    activeTreeId,
    reports: pick(value.reports, asReport),
    error: typeof value.error === 'string' ? value.error : null,
  }
}

/**
 * Narrow a `timeline_tasks` result's `meta.timeline` receipt. A no-op update
 * (`null`) or an unreadable value has no receipt.
 * @param meta - the tool result's presentation meta.
 * @returns the receipt, or `undefined`.
 */
export function asTimelineReceipt(meta: unknown): TimelineReceipt | undefined {
  if (!isRecord(meta)) return undefined
  const value = meta.timeline
  if (!isRecord(value) || typeof value.tree !== 'string' || typeof value.title !== 'string') return undefined
  if (value.branch !== null && typeof value.branch !== 'string') return undefined
  if (!isNumber(value.before) || !isNumber(value.after) || !isNumber(value.total) || !Array.isArray(value.tasks)) return undefined
  const tasks: TimelineReceipt['tasks'][number][] = []
  for (const raw of value.tasks) {
    if (!isRecord(raw) || typeof raw.id !== 'string' || typeof raw.title !== 'string') return undefined
    if (typeof raw.status !== 'string' || !STATUSES.has(raw.status) || !isNumber(raw.before) || !isNumber(raw.after)) return undefined
    tasks.push({ id: raw.id, title: raw.title, note: textOr(raw.note, ''), status: raw.status as TimelineTaskStatus, before: raw.before, after: raw.after })
  }
  if (tasks.length === 0) return undefined
  return { tree: value.tree, title: value.title, branch: value.branch, before: value.before, after: value.after, total: Math.max(value.total, tasks.length), tasks }
}

/** What the channel reads and drives: the timeline of one session. */
export interface TimelineSource {
  /** The timeline of `sessionId`, when it is the session last seeded. */
  timelineOf(sessionId: string): TimelineView | undefined
  subscribe(listener: () => void): () => void
  /** Point the source at the bound session and read its baseline. */
  seed(session: unknown): void
  /** Apply one user edit to `sessionId`'s timeline. Never throws. */
  edit(sessionId: string, request: TimelineEditRequest, host: TimelineEditHost): Promise<TimelineEditOutcome>
}

/** What an edit needs from the channel that runs it. */
export interface TimelineEditHost {
  /** Whether a turn is running (a tree removal waits for an idle session). */
  working(): boolean
  /**
   * Post a visible user message to the session. Resolves whether the session
   * admitted it: false when an input plugin cancelled it, the backend refused
   * it, or the session changed meanwhile.
   */
  post(text: string): Promise<boolean>
}

/** The slice of `ctx.timeline` this adapter calls (shape-probed, never imported). */
export interface TimelineServiceLike {
  edit(input: unknown): Promise<unknown>
}

/**
 * The live timeline service, when the bundle is on.
 * @param ctx - Host context of the composition root.
 * @returns the service, or `undefined`.
 */
export function timelineServiceOf(ctx: Context): TimelineServiceLike | undefined {
  const service = ctx.get('timeline', false) as Partial<TimelineServiceLike> | undefined
  return typeof service?.edit === 'function' ? service as TimelineServiceLike : undefined
}

/** A note id the producer accepts (`note-` + 16 hex). */
function noteId(): string {
  return `note-${randomUUID().replaceAll('-', '').slice(0, 16)}`
}

function clip(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

/**
 * The context block the web client puts before a request or note: what it
 * addresses, the latest state, and the reference the agent replies with.
 * @param annotation - the saved note.
 * @param context - the service's context for it.
 * @returns the block's lines, joined.
 */
function messageContext(annotation: TimelineAnnotation, context: unknown): string {
  const data: Data = isRecord(context) ? context : {}
  const target = annotation.target
  const lines: string[] = []
  if (target.kind === 'report') {
    const period = typeof data.start === 'string' && typeof data.end === 'string'
      ? `${data.start} – ${data.end} (${target.report})`
      : target.report
    lines.push(`${t('task-timeline-msg-report')}: ${period}`)
    const summary = isRecord(data.summary) ? data.summary : undefined
    const progress = strings(summary?.progress)
    const uncertainties = strings(summary?.uncertainties)
    const userActions = strings(summary?.userActions)
    if (progress !== undefined) lines.push(`${t('task-timeline-msg-progress')}: ${progress.join(' ')}`)
    if (uncertainties !== undefined && uncertainties.length > 0) lines.push(`${t('task-timeline-msg-uncertainties')}: ${uncertainties.join(' ')}`)
    if (userActions !== undefined && userActions.length > 0) lines.push(`${t('task-timeline-msg-user-actions')}: ${userActions.join(' ')}`)
  } else {
    if (target.kind === 'task') {
      const title = typeof data.taskTitle === 'string' && data.taskTitle !== '' ? `${data.taskTitle} (${target.task})` : target.task
      const status = typeof data.status === 'string' && STATUSES.has(data.status)
        ? ` · ${timelineStatusLabel(data.status as TimelineTaskStatus)}`
        : ''
      lines.push(`${t('task-timeline-msg-task')}: ${title}${status}`)
    }
    const tree = typeof data.treeTitle === 'string' && data.treeTitle !== '' ? `${data.treeTitle} (${target.tree})` : target.tree
    lines.push(`${t('task-timeline-msg-plan')}: ${tree}`)
    const note = typeof data.note === 'string' ? data.note : ''
    const description = typeof data.description === 'string' ? data.description : ''
    if (note !== '') lines.push(`${t('task-timeline-msg-latest')}: ${clip(note, 200)}`)
    else if (description !== '') lines.push(`${t('task-timeline-msg-details')}: ${clip(description, 200)}`)
  }
  lines.push(`${t('task-timeline-msg-ref')}: ${annotation.id}`)
  return lines.join('\n')
}

function targetOf(tree: string, task: string | undefined): TimelineTarget {
  return task === undefined ? { kind: 'tree', tree } : { kind: 'task', tree, task }
}

/**
 * Apply one edit through the service. Every failure resolves to `{ ok: false }`.
 * @param service - the live service (`undefined` when the bundle is off).
 * @param sessionId - the session whose timeline is edited.
 * @param request - the edit.
 * @param host - the channel's working state and message path.
 * @returns the outcome.
 */
export async function runTimelineEdit(
  service: TimelineServiceLike | undefined,
  sessionId: string,
  request: TimelineEditRequest,
  host: TimelineEditHost,
): Promise<TimelineEditOutcome> {
  if (service === undefined) return { ok: false, reason: 'unavailable' }
  try {
    switch (request.kind) {
      case 'priority':
        await service.edit({ action: 'priority', sessionId, tree: request.tree, task: request.task, priority: request.priority })
        return { ok: true, posted: false }
      case 'remove': {
        // The service runs a removal as agent maintenance and tells the agent
        // itself; the web client only offers it while the turn is idle (the
        // same rule as importing a plan with /timeline, hence one notice).
        if (host.working()) return { ok: false, reason: 'busy', message: t(WORKING_GATE_NOTICES.timeline) }
        const result = await service.edit({ action: 'remove', sessionId, tree: request.tree })
        return { ok: true, posted: isRecord(result) && result.notified === true }
      }
      case 'control': {
        const result = await service.edit({
          action: 'control',
          sessionId,
          id: noteId(),
          intent: request.action,
          text: t(request.action === 'pause' ? 'task-timeline-msg-pause' : 'task-timeline-msg-resume'),
          target: targetOf(request.tree, request.task),
        })
        const annotation = isRecord(result) ? asAnnotation(result.annotation) : undefined
        if (!isRecord(result) || annotation === undefined) throw new Error('Invalid Timeline request response')
        // An overlapping request is still awaiting the plan: nothing new to send.
        if (result.dispatch !== true) return { ok: true, posted: false }
        // Saving and admission are separate outcomes: the request stays saved
        // either way, and only an admitted message counts as delivered.
        let delivery: 'accepted' | 'unknown' = 'unknown'
        try {
          const admitted = await host.post([
            `${t('task-timeline-msg-title')} · ${t('task-timeline-msg-controls')}`,
            messageContext(annotation, result.context),
            `${annotation.text}\n${t('task-timeline-msg-control-reply')}`,
          ].join('\n\n'))
          if (admitted) delivery = 'accepted'
        } catch {
          // Not admitted: the request stays saved as undelivered.
        }
        try {
          await service.edit({ action: 'delivery', sessionId, id: annotation.id, delivery })
        } catch {
          // An unrecorded delivery leaves the request "sending"; the producer
          // lets a later explicit retry through once its wait elapses.
        }
        return { ok: true, posted: delivery === 'accepted' }
      }
      case 'annotate': {
        const result = await service.edit({ action: 'annotate', sessionId, id: noteId(), target: request.target, text: request.text })
        const annotation = isRecord(result) ? asAnnotation(result.annotation) : undefined
        if (!isRecord(result) || annotation === undefined) throw new Error('Invalid Timeline annotation response')
        if (annotation.reply !== null) return { ok: true, posted: false }
        // The note is saved either way; it is posted only when admitted.
        try {
          const admitted = await host.post([
            `${t('task-timeline-msg-title')} · ${t('task-timeline-msg-discussion')}`,
            messageContext(annotation, result.context),
            t('task-timeline-msg-annotation-request'),
            `${t('task-timeline-msg-user')}:\n${annotation.text}`,
          ].join('\n\n'))
          return { ok: true, posted: admitted }
        } catch {
          return { ok: true, posted: false }
        }
      }
    }
  } catch (error) {
    return { ok: false, reason: 'failed', message: error instanceof Error ? error.message : String(error) }
  }
}

export type TimelineStore = SessionProjectionStore<TimelineView> & TimelineSource

/**
 * Create the composition root's timeline source and wire it to the host.
 * @param ctx - Host context of the composition root.
 * @returns the source the channel reads and edits through.
 */
export function createTimelineStore(ctx: Context): TimelineStore {
  const store = createSessionProjectionStore<TimelineView>({
    key: TIMELINE_PROJECTION_KEY,
    narrow: asTimelineView,
    warn: message => { ctx.logger.warn(message) },
  })
  attachSessionProjection(ctx, TIMELINE_PROJECTION_KEY, store as SessionProjectionStore<unknown>)
  // Switching the bundle off unregisters the projection without a change
  // event: read the bound session again on every applied profile write, and
  // when the service itself comes or goes.
  ctx.on('plugin-manager/changed', () => { store.reseed() })
  ctx.on('internal/service' as never, ((name: unknown) => {
    if (name === 'timeline') store.reseed()
  }) as never)
  return Object.assign(store, {
    timelineOf: (sessionId: string) => (store.boundId === sessionId ? store.read() : undefined),
    edit: (sessionId: string, request: TimelineEditRequest, host: TimelineEditHost) =>
      runTimelineEdit(timelineServiceOf(ctx), sessionId, request, host),
  })
}
