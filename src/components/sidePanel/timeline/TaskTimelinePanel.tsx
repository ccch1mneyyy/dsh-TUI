/**
 * 任务时间线侧栏面板（DSH 可选 timeline bundle 的 `timeline` 投影）：
 * 树选择 → 任务树（状态符号、加权进度、优先级、焦点任务的进展/详情/讨论），
 * 与按层分组的报告页（进展 / 待定事项 / 你可以做的事）。
 *
 * 行模型自己开窗（与 GoalTodoPanel 的面板形态同款）：每一项都是预先折好的
 * 单行，焦点项整块滚入视口；滚轮只挪窗口。键位经 usePanelInput（v2.1 分发）：
 * Esc / Ctrl / Meta 在浏览层一律让出给宿主；留言层声明 editsText 拿组合键。
 *
 * 动作（优先级 / 暂停·继续请求 / 留言 / 删树）经 `channel.editTimeline` 落到
 * 后端自己的 timeline 服务，结果只以通知呈现——面板永远不因动作失败而崩。
 */
import React from 'react'
import { Box, Text, InputCaret } from '../../../ui.js'
import { t } from '../../../i18n.js'
import { WORKING_GATE_NOTICES } from '../../../commands.js'
import type { ChannelUi } from '../../../adapter/channel/ui-policy.js'
import type {
  TimelineAnnotation,
  TimelineEditOutcome,
  TimelineEditRequest,
  TimelinePriority,
  TimelineReport,
  TimelineTarget,
  TimelineTask,
  TimelineTaskStatus,
  TimelineTree,
  TimelineView,
} from '../../../adapter/ports/channel-view.js'
import {
  effectivePriorities,
  flattenTimeline,
  formatTimelinePercent,
  latestTimelineControl,
  measureTimeline,
  orderedTrees,
  timelineBarCells,
  timelineCounts,
  timelineStatusLabel,
  TIMELINE_NOTE_MAX_CHARS,
  TIMELINE_STATUS_GLYPH,
  type TimelineMeasure,
  type TimelineProgressPart,
} from '../../../channel/timeline.js'
import { cleanRenderText } from '../../../channel/sanitize.js'
import { wrapTextLines } from '../../../ink/wrap-text.js'
import { stringWidth } from '../../../ink/stringWidth.js'
import type { WheelEvent } from '../../../ink/events/wheel-event.js'
import type { Theme } from '../../../theme.js'
import { btwComposerKey, composerWindow, type BtwComposerState } from '../btw/BtwComposer.js'
import { insertBtwPaste, readInlinePaste } from '../btw/useBtwComposerPaste.js'
import { panelStore } from '../PanelStore.js'
import { useSidePanelChannel } from '../SidePanelRuntimeContext.js'
import { usePanelInput } from '../usePanelInput.js'
import type { PanelProps, SidePanelKeyFlags } from '../types.js'

/** 面板 id：刻意不用裸 `timeline`（轨迹面板的「时序」页签、scrollGutter 的 timeline 档）。 */
export const TASK_TIMELINE_PANEL_ID = 'task-timeline'

/** 任务页里代表「整个计划」的焦点行（树级动作的落点）。 */
const TREE_KEY = '#tree'
/** 树选择行 + 进度条行 + 页签行。 */
const HEADER_ROWS = 3
/** 确认窗：第二下 `d` 必须在此时间内（与 jobs 的两次 k 同款）。 */
const CONFIRM_MS = 4000

type KeyFlags = SidePanelKeyFlags & { readonly tab?: boolean }

type PanelView = 'tasks' | 'reports'

/** Every layer above browsing belongs to the session it was opened in. */
type Mode =
  | { readonly kind: 'browse' }
  | { readonly kind: 'priority'; readonly sessionId: string; readonly tree: string; readonly task: string; readonly title: string }
  | { readonly kind: 'confirm'; readonly sessionId: string; readonly tree: string; readonly title: string }
  | { readonly kind: 'note'; readonly sessionId: string; readonly target: TimelineTarget; readonly label: string }

const BROWSE: Mode = { kind: 'browse' }
const EMPTY_DRAFT: BtwComposerState = { text: '', caret: 0 }

const STATUS_COLOR: Readonly<Record<TimelineTaskStatus, keyof Theme | undefined>> = {
  pending: undefined,
  active: 'accent',
  paused: 'warning',
  blocked: 'error',
  done: 'success',
  retired: undefined,
}

const PRIORITY_COLOR: Readonly<Record<TimelinePriority, keyof Theme | undefined>> = {
  P0: 'error',
  P1: 'warning',
  P2: undefined,
  P3: undefined,
}

const PART_STYLE: Readonly<Record<TimelineProgressPart, { readonly char: string; readonly color?: keyof Theme; readonly dim?: boolean }>> = {
  done: { char: '█', color: 'success' },
  active: { char: '█', color: 'accent' },
  blocked: { char: '█', color: 'error' },
  pending: { char: '░', dim: true },
}

/** 模型写的文本可能带控制字符与换行：单行位一律压平。 */
function oneLine(text: string): string {
  return cleanRenderText(text, Number.MAX_SAFE_INTEGER)
}

/** 多行位：保留换行结构，逐段清洗后按显示宽度折行。 */
function wrapPlain(text: string, width: number): string[] {
  const cleaned = text.split(/\r?\n/u).map(line => cleanRenderText(line, Number.MAX_SAFE_INTEGER)).join('\n').trim()
  if (cleaned === '') return []
  return wrapTextLines(cleaned, Math.max(1, width)).map(line => line.text)
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

/** 报告时间段：今天的只写时分，其他日子带月-日。 */
export function formatReportRange(start: number, end: number, now = Date.now()): string {
  const day = (ms: number) => new Date(ms).toDateString()
  const clock = (ms: number) => { const d = new Date(ms); return `${pad2(d.getHours())}:${pad2(d.getMinutes())}` }
  const date = (ms: number) => { const d = new Date(ms); return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}` }
  const prefix = day(start) === day(now) ? '' : `${date(start)} `
  const endText = day(end) === day(start) ? clock(end) : `${date(end)} ${clock(end)}`
  return `${prefix}${clock(start)}–${endText}`
}

/** 分段进度条（完成 / 进行中 / 阻塞 / 待开始），整格分配、总宽恒定。 */
export function TimelineProgressBar({ parts, width }: {
  readonly parts: Readonly<Record<TimelineProgressPart, number>>
  readonly width: number
}): React.ReactNode {
  const order: readonly TimelineProgressPart[] = ['done', 'active', 'blocked', 'pending']
  const cells = new Map(timelineBarCells(parts, width).map(item => [item.part, item.cells]))
  return (
    <Text>
      {order.map(part => {
        const count = cells.get(part) ?? 0
        if (count <= 0) return null
        const style = PART_STYLE[part]
        return <Text key={part} color={style.color} dimColor={style.dim === true}>{style.char.repeat(count)}</Text>
      })}
    </Text>
  )
}

/** 根的分段：没有任务的树算全部待开始。 */
export function rootParts(measure: TimelineMeasure | undefined): Readonly<Record<TimelineProgressPart, number>> {
  return measure?.parts ?? { done: 0, active: 0, pending: 1, blocked: 0 }
}

interface Line {
  /** 所属焦点项（不可聚焦的装饰行为 undefined）。 */
  readonly owner: string | undefined
  readonly node: React.ReactNode
}

function controlLine(annotation: TimelineAnnotation | undefined): string | undefined {
  const control = annotation?.control
  if (control === undefined) return undefined
  const head = t(control.action === 'pause' ? 'task-timeline-control-pause' : 'task-timeline-control-resume')
  const state = control.outcome === null
    ? t('task-timeline-control-waiting')
    : t(({
      applied: 'task-timeline-control-applied',
      completed: 'task-timeline-control-completed',
      unavailable: 'task-timeline-control-unavailable',
      answered: 'task-timeline-control-answered',
      superseded: 'task-timeline-control-superseded',
    } as const)[control.outcome.status])
  const delivery = control.delivery === 'unknown' ? ` · ${t('task-timeline-control-undelivered')}` : ''
  return `${head} · ${state}${delivery}`
}

function sameTarget(target: TimelineTarget, other: TimelineTarget): boolean {
  if (target.kind === 'report' || other.kind === 'report') {
    return target.kind === 'report' && other.kind === 'report' && target.report === other.report
  }
  if (target.tree !== other.tree || target.kind !== other.kind) return false
  return target.kind === 'tree' || (other.kind === 'task' && target.task === other.task)
}

/** 讨论（不含暂停/继续请求）：最近三条，各带智能体回复或「待回复」。 */
function discussionItems(annotations: readonly TimelineAnnotation[], target: TimelineTarget): { text: string; dim?: boolean; color?: keyof Theme }[] {
  const notes = annotations.filter(note => note.control === undefined && sameTarget(note.target, target)).slice(-3)
  return notes.flatMap(note => [
    { text: `${t('task-timeline-note-you')}: ${note.text}` },
    note.reply === null
      ? { text: `  ↳ ${t('task-timeline-note-awaiting')}`, dim: true }
      : { text: `  ↳ ${t('task-timeline-note-agent')}: ${note.reply.text}`, color: 'suggestion' as const },
  ])
}

/** Pause/resume, the way the web client picks it: a pending (or answered) request repeats its own action. */
function controlActionFor(annotations: readonly TimelineAnnotation[], tree: string, task: string | undefined, status: TimelineTaskStatus): 'pause' | 'resume' {
  const control = latestTimelineControl(annotations, tree, task)?.control
  if (control !== undefined && (control.outcome === null || control.outcome.status === 'answered')) return control.action
  return status === 'active' ? 'pause' : 'resume'
}

function failureText(outcome: Extract<TimelineEditOutcome, { ok: false }>): string {
  if (outcome.reason === 'unavailable') return t('task-timeline-edit-unavailable')
  if (outcome.reason === 'busy') return outcome.message ?? t(WORKING_GATE_NOTICES.timeline)
  return t('task-timeline-edit-failed', { err: oneLine(outcome.message ?? '') })
}

function Row({ children, onClick }: { children: React.ReactNode; onClick?: () => void }): React.ReactNode {
  return (
    <Box flexDirection="row" height={1} flexShrink={0} overflow="hidden" onClick={onClick}>
      {children}
    </Box>
  )
}

export function TaskTimelinePanel({ width, height, focused, visible }: PanelProps): React.ReactNode {
  const channel = useSidePanelChannel()
  return <TaskTimelineView channel={channel} timeline={channel.timeline} sessionId={channel.sessionId} width={width} height={height} focused={focused} visible={visible} />
}

/** 面板本体（与 channel 读取分开，便于无头夹具直接喂视图）。 */
export function TaskTimelineView({ channel, timeline, sessionId, width, height, focused, visible }: {
  readonly channel: Pick<ChannelUi, 'editTimeline' | 'notify' | 'sessionId'>
  readonly timeline: TimelineView | undefined
  /** The bound session: an open note or choice never outlives it. */
  readonly sessionId: string
  readonly width: number
  readonly height: number
  readonly focused: boolean
  readonly visible: boolean
}): React.ReactNode {
  const contentWidth = Math.max(10, width - 2)
  const [view, setView] = React.useState<PanelView>('tasks')
  const [selectedTreeId, setSelectedTreeId] = React.useState<string | undefined>(undefined)
  const [focusByView, setFocusByView] = React.useState<Readonly<Partial<Record<PanelView, string>>>>({})
  const [expandedKey, setExpandedKey] = React.useState<string | undefined>(undefined)
  const [scrollTop, setScrollTop] = React.useState(0)
  const [mode, setModeState] = React.useState<Mode>(BROWSE)
  const [draft, setDraftState] = React.useState<BtwComposerState>(EMPTY_DRAFT)
  const [busy, setBusy] = React.useState(false)
  const busyRef = React.useRef(false)
  // Identifies the edit that owns `busy`: a session switch retires it, so a
  // late settle from the previous session neither blocks nor closes this one's.
  const editTokenRef = React.useRef(0)
  const lastIndexRef = React.useRef<Record<PanelView, number>>({ tasks: 0, reports: 0 })
  // Keys of one stdin chunk arrive before the next render: the layer and the
  // draft are read from refs written in the same step, never from the closure.
  const modeRef = React.useRef<Mode>(mode)
  const draftRef = React.useRef<BtwComposerState>(draft)
  const setMode = (next: Mode): void => {
    modeRef.current = next
    setModeState(next)
  }
  const setDraft = (next: BtwComposerState): void => {
    draftRef.current = next
    setDraftState(next)
  }
  const sessionRef = React.useRef(sessionId)
  sessionRef.current = sessionId
  const mountedRef = React.useRef(true)
  React.useEffect(() => () => { mountedRef.current = false }, [])
  const pasteBusyRef = React.useRef(false)
  // A switch (/new, /continue, a resume) rebinds the panel to another
  // session's timeline: a note or a choice opened on the previous one must
  // not land on this one, so it is discarded with the selection state.
  const boundSessionRef = React.useRef(sessionId)
  React.useEffect(() => {
    if (boundSessionRef.current === sessionId) return
    boundSessionRef.current = sessionId
    editTokenRef.current += 1
    busyRef.current = false
    setBusy(false)
    setMode(BROWSE)
    setDraft(EMPTY_DRAFT)
    setSelectedTreeId(undefined)
    setFocusByView({})
    setExpandedKey(undefined)
    setScrollTop(0)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the session only
  }, [sessionId])

  // --- 数据派生 -----------------------------------------------------------
  const trees = timeline === undefined ? [] : orderedTrees(timeline)
  const tree: TimelineTree | undefined = trees.find(item => item.id === selectedTreeId) ?? trees[0]
  const treeIndex = tree === undefined ? -1 : trees.indexOf(tree)
  const measures = tree === undefined ? undefined : measureTimeline(tree.tasks, true)
  const root = measures?.get(null)
  const priorities = tree === undefined ? undefined : effectivePriorities(tree.tasks)
  const rows = tree === undefined ? [] : flattenTimeline(tree.tasks)
  const counts = tree === undefined ? undefined : timelineCounts(tree.tasks)
  const annotations = timeline?.annotations ?? []
  const reports = React.useMemo(() => {
    const list = [...(timeline?.reports ?? [])]
    // 按层分组（第 0 层的定时报告在前），层内新的在前。
    return list.sort((a, b) => a.level - b.level || b.end - a.end)
  }, [timeline?.reports])

  const focusKeys: readonly string[] = view === 'tasks'
    ? (tree === undefined ? [] : [TREE_KEY, ...rows.map(row => row.task.id)])
    : reports.map(report => report.id)
  const wanted = focusByView[view]
  let focusIndex = wanted === undefined ? -1 : focusKeys.indexOf(wanted)
  if (focusIndex < 0) focusIndex = Math.min(lastIndexRef.current[view], focusKeys.length - 1)
  const focusKey = focusIndex >= 0 ? focusKeys[focusIndex] : undefined
  lastIndexRef.current[view] = Math.max(0, focusIndex)
  const taskOf = (key: string | undefined): TimelineTask | undefined =>
    key === undefined || key === TREE_KEY ? undefined : tree?.tasks.find(task => task.id === key)

  // --- 行模型 -------------------------------------------------------------
  const lines: Line[] = []
  const push = (owner: string | undefined, key: string, node: React.ReactNode): void => {
    lines.push({ owner, node: <Row key={key}>{node}</Row> })
  }
  const pushWrapped = (owner: string | undefined, key: string, indent: number, items: readonly { text: string; dim?: boolean; color?: keyof Theme }[]): void => {
    const room = Math.max(4, contentWidth - indent)
    items.forEach((item, itemIndex) => {
      wrapPlain(item.text, room).forEach((text, lineIndex) => {
        push(owner, `${key}:${itemIndex}:${lineIndex}`, (
          <Text wrap="truncate-end" dimColor={item.dim === true} color={item.color}>{' '.repeat(indent)}{text}</Text>
        ))
      })
    })
  }
  const focusRow = (key: string) => () => {
    setFocusByView(current => ({ ...current, [view]: key }))
  }

  if (view === 'tasks' && tree !== undefined && measures !== undefined && priorities !== undefined) {
    // 「整个计划」行：树级暂停/继续、留言与删除的落点。
    const rootStatus = root?.status ?? 'pending'
    const treeFocused = focusKey === TREE_KEY
    lines.push({
      owner: TREE_KEY,
      node: (
        <Row key={TREE_KEY} onClick={focusRow(TREE_KEY)}>
          <Text color={treeFocused ? 'accent' : undefined}>{treeFocused ? '›' : ' '}</Text>
          <Text color={STATUS_COLOR[rootStatus]}>{TIMELINE_STATUS_GLYPH[rootStatus]} </Text>
          <Box flexGrow={1} flexShrink={1} minWidth={0}>
            <Text wrap="truncate-end" bold={treeFocused} dimColor={!treeFocused}>{t('task-timeline-whole-plan')}</Text>
          </Box>
        </Row>
      ),
    })
    if (expandedKey === TREE_KEY && treeFocused) {
      const control = controlLine(latestTimelineControl(annotations, tree.id))
      pushWrapped(TREE_KEY, 'tree-detail', 3, [
        { text: tree.description, dim: true },
        ...(control === undefined ? [] : [{ text: control, color: 'warning' as const }]),
        ...discussionItems(annotations, { kind: 'tree', tree: tree.id }),
      ])
    }
    if (rows.length === 0) {
      push(undefined, 'no-tasks', <Text dimColor wrap="truncate-end">{'  '}{t('task-timeline-no-trees')}</Text>)
    }
    for (const row of rows) {
      const { task, depth, group } = row
      const measure = measures.get(task.id)
      const status = measure?.status ?? task.status
      const progress = measure?.progress ?? 0
      const focused = focusKey === task.id
      const indent = Math.min(depth * 2, Math.max(0, contentWidth - 16))
      const percent = group || (progress > 0 && progress < 1) ? formatTimelinePercent(progress) : ''
      lines.push({
        owner: task.id,
        node: (
          <Row key={`task:${task.id}`} onClick={focusRow(task.id)}>
            <Text color={focused ? 'accent' : undefined}>{focused ? '›' : ' '}</Text>
            <Text>{' '.repeat(indent)}</Text>
            <Text color={STATUS_COLOR[status]} dimColor={status === 'pending'}>{TIMELINE_STATUS_GLYPH[status]} </Text>
            <Box flexGrow={1} flexShrink={1} minWidth={0}>
              <Text wrap="truncate-end" bold={focused || group} dimColor={status === 'done' && !focused}>{oneLine(task.title)}</Text>
            </Box>
            {(task.priority !== null || percent !== '') && (
              <Box flexShrink={0} marginLeft={1}>
                <Text>
                  {task.priority !== null && <Text color={PRIORITY_COLOR[task.priority]} bold>{task.priority}</Text>}
                  {task.priority !== null && percent !== '' ? ' ' : ''}
                  {percent !== '' && <Text dimColor>{percent}</Text>}
                </Text>
              </Box>
            )}
          </Row>
        ),
      })
      if (expandedKey === task.id && focused) {
        const own = task.priority
        const effective = priorities.get(task.id) ?? null
        const facts = [
          timelineStatusLabel(status),
          group ? '' : t('task-timeline-detail-steps', { done: String(task.done[0]), total: String(task.done[1]) }),
          task.weight === 1 ? '' : t('task-timeline-detail-weight', { n: String(task.weight) }),
          task.remaining === null || status === 'done' ? '' : t('task-timeline-detail-remaining', { n: String(Math.round(task.remaining)) }),
          group && task.mode === 'parallel' ? t('task-timeline-detail-parallel') : '',
          own !== null
            ? t('task-timeline-detail-priority', { priority: own })
            : effective !== null ? t('task-timeline-detail-inherited', { priority: effective }) : '',
        ].filter(Boolean).join(' · ')
        const control = controlLine(latestTimelineControl(annotations, tree.id, task.id))
        pushWrapped(task.id, `detail:${task.id}`, indent + 3, [
          { text: facts, dim: true },
          { text: task.description, dim: true },
          ...(task.note === '' ? [] : [{ text: `${t('task-timeline-detail-note')}: ${task.note}` }]),
          { text: task.details },
          ...(control === undefined ? [] : [{ text: control, color: 'warning' as const }]),
          ...discussionItems(annotations, { kind: 'task', tree: tree.id, task: task.id }),
        ])
      }
    }
  } else if (view === 'tasks') {
    push(undefined, 'no-tree', <Text dimColor wrap="truncate-end">{'  '}{t('task-timeline-no-trees')}</Text>)
  } else {
    if (timeline?.error !== null && timeline?.error !== undefined) {
      pushWrapped(undefined, 'report-error', 0, [{ text: `⚠ ${t('task-timeline-report-failed')}: ${timeline.error}`, color: 'warning' }])
    }
    if (reports.length === 0) {
      push(undefined, 'no-reports', <Text dimColor wrap="truncate-end">{'  '}{t('task-timeline-no-reports')}</Text>)
    }
    let level: number | undefined
    for (const report of reports) {
      if (report.level !== level) {
        level = report.level
        const label = ` ${t('task-timeline-level', { n: String(report.level) })} `
        const rule = Math.max(0, contentWidth - stringWidth(label) - 2)
        push(undefined, `level:${report.level}`, <Text dimColor wrap="truncate-end">{'──'}{label}{'─'.repeat(rule)}</Text>)
      }
      const focused = focusKey === report.id
      lines.push({
        owner: report.id,
        node: (
          <Row key={`report:${report.id}`} onClick={focusRow(report.id)}>
            <Text color={focused ? 'accent' : undefined}>{focused ? '›' : ' '}</Text>
            <Text bold={focused}>{formatReportRange(report.start, report.end)}</Text>
            {report.source === 'no-activity' && <Text dimColor wrap="truncate-end"> · {t('task-timeline-report-no-activity')}</Text>}
          </Row>
        ),
      })
      pushReportBody(report)
    }
  }

  function pushReportBody(report: TimelineReport): void {
    const sections: readonly [string, readonly string[], keyof Theme | undefined][] = [
      [t('task-timeline-report-progress'), report.summary.progress, undefined],
      [t('task-timeline-report-uncertainties'), report.summary.uncertainties, 'warning'],
      [t('task-timeline-report-user-actions'), report.summary.userActions, 'suggestion'],
    ]
    for (const [title, items, color] of sections) {
      if (items.length === 0) continue
      push(report.id, `${report.id}:${title}`, <Text dimColor wrap="truncate-end">{'  '}{title}</Text>)
      pushWrapped(report.id, `${report.id}:${title}:items`, 2, items.map(item => ({ text: `• ${item}`, color })))
    }
    pushWrapped(report.id, `${report.id}:notes`, 2, discussionItems(annotations, { kind: 'report', report: report.id }))
  }

  // --- 视口与滚动 ---------------------------------------------------------
  const footerRows = mode.kind === 'note' ? 4 : mode.kind === 'browse' && !busy ? 0 : 1
  const viewport = Math.max(1, height - HEADER_ROWS - footerRows)
  const maxTop = Math.max(0, lines.length - viewport)
  const top = Math.min(scrollTop, maxTop)
  let focusFirst = -1
  let focusLast = -1
  lines.forEach((line, index) => {
    if (line.owner === undefined || line.owner !== focusKey) return
    if (focusFirst < 0) focusFirst = index
    focusLast = index
  })
  // 焦点项整块进视口（放不下时首行贴顶）。只随焦点/展开/切换移动——滚轮挪开的窗口不被拉回。
  React.useLayoutEffect(() => {
    if (focusFirst < 0) return
    let next = top
    if (focusFirst < next) next = focusFirst
    else if (focusLast >= next + viewport) next = Math.min(focusFirst, focusLast - viewport + 1)
    if (next !== scrollTop) setScrollTop(next)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- deliberately keyed on focus moves only
  }, [focusKey, expandedKey, view, tree?.id, viewport])

  // --- 动作 ---------------------------------------------------------------
  const notify = (text: string, color?: 'success' | 'warning' | 'error'): void => {
    try {
      channel.notify(text, color === undefined ? undefined : { color, timeoutMs: color === 'error' ? 8000 : 5000 })
    } catch {
      // The channel lifetime ended under an in-flight edit: nothing to tell.
    }
  }
  const runEdit = (
    request: TimelineEditRequest,
    success: (posted: boolean) => { text: string; color?: 'success' | 'warning' },
    saved?: () => void,
  ): void => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    const token = ++editTokenRef.current
    const current = (): boolean => editTokenRef.current === token
    // The outcome is still the user's, so a switch keeps it, marked as the
    // previous session's so it does not read as this session's result. The
    // channel's live session decides: an unmounted panel sees no switch.
    const startedIn = channel.sessionId
    const say = (text: string, color?: 'success' | 'warning' | 'error'): void => {
      const ours = current() && channel.sessionId === startedIn
      notify(ours ? text : t('task-timeline-previous-session', { text }), color)
    }
    let pending: Promise<TimelineEditOutcome>
    try {
      pending = channel.editTimeline(request)
    } catch (error) {
      pending = Promise.reject(error)
    }
    void pending
      .then(outcome => {
        if (outcome.ok) {
          if (mountedRef.current && current()) saved?.()
          const message = success(outcome.posted)
          say(message.text, message.color)
        } else {
          say(failureText(outcome), outcome.reason === 'failed' ? 'error' : 'warning')
        }
      }, (error: unknown) => {
        say(t('task-timeline-edit-failed', { err: oneLine(error instanceof Error ? error.message : String(error)) }), 'error')
      })
      .finally(() => {
        if (!current()) return
        busyRef.current = false
        setBusy(false)
      })
  }

  const targetOfFocus = (): { target: TimelineTarget; label: string } | undefined => {
    if (view === 'reports') {
      const report = reports.find(item => item.id === focusKey)
      return report === undefined ? undefined : { target: { kind: 'report', report: report.id }, label: formatReportRange(report.start, report.end) }
    }
    if (tree === undefined) return undefined
    const task = taskOf(focusKey)
    return task === undefined
      ? { target: { kind: 'tree', tree: tree.id }, label: oneLine(tree.title) }
      : { target: { kind: 'task', tree: tree.id, task: task.id }, label: oneLine(task.title) }
  }

  const togglePause = (): void => {
    if (tree === undefined) return
    const task = taskOf(focusKey)
    const status = task === undefined ? root?.status ?? 'pending' : measures?.get(task.id)?.status ?? task.status
    if (status === 'done') {
      notify(t('task-timeline-already-done'), 'warning')
      return
    }
    const action = controlActionFor(annotations, tree.id, task?.id, status)
    const title = oneLine(task?.title ?? tree.title)
    runEdit(
      { kind: 'control', action, tree: tree.id, ...(task === undefined ? {} : { task: task.id }) },
      posted => posted
        ? { text: t(action === 'pause' ? 'task-timeline-pause-sent' : 'task-timeline-resume-sent', { title }), color: 'success' }
        : { text: t('task-timeline-control-unconfirmed'), color: 'warning' },
    )
  }

  // The editor (target, text, caret) stays open until the service has saved
  // the note: a refusal leaves everything in place to fix and resend. A note
  // that is saved but not admitted to the conversation closes with a notice.
  const submitNote = (current: Extract<Mode, { kind: 'note' }>, text: string): void => {
    const body = text.trim()
    if (body === '') return
    if (body.length > TIMELINE_NOTE_MAX_CHARS) {
      notify(t('task-timeline-note-too-long', { n: String(body.length), max: String(TIMELINE_NOTE_MAX_CHARS) }), 'warning')
      return
    }
    runEdit({ kind: 'annotate', target: current.target, text: body }, posted => posted
      ? { text: t('task-timeline-note-sent'), color: 'success' }
      : { text: t('task-timeline-note-unconfirmed'), color: 'warning' }, () => {
      if (modeRef.current !== current) return
      setMode(BROWSE)
      setDraft(EMPTY_DRAFT)
    })
  }

  // The app paste key (Ctrl+V / Alt+V): the btw composer's clipboard read and
  // single-line flattening, written only into the edit that asked for it.
  const pasteIntoNote = (current: Extract<Mode, { kind: 'note' }>): void => {
    if (pasteBusyRef.current) return
    pasteBusyRef.current = true
    void readInlinePaste()
      .then(result => {
        if (!mountedRef.current || modeRef.current !== current || busyRef.current) return
        if (result.kind === 'notice') {
          notify(result.notice.text, result.notice.failure ? 'error' : 'warning')
          return
        }
        const draftNow = draftRef.current
        const next = insertBtwPaste(draftNow.text, draftNow.caret, result.text)
        setDraft({ text: next.text, caret: next.caret })
      })
      .catch(() => undefined)
      .finally(() => { pasteBusyRef.current = false })
  }

  /** Lines of the focused item, and whether it is taller than the viewport. */
  const focusedBlockTall = focusFirst >= 0 && focusLast - focusFirst + 1 > viewport
  /** PgDn: page through a focused item taller than the viewport, then move on. */
  const pageDown = (): void => {
    const page = Math.max(1, viewport - 1)
    if (focusFirst >= 0 && focusLast >= top + viewport) {
      setScrollTop(Math.min(maxTop, focusLast - viewport + 1, top + page))
      return
    }
    moveFocus(focusedBlockTall ? 1 : page)
  }
  /** PgUp: back to the start of a tall focused item first, then move on. */
  const pageUp = (): void => {
    const page = Math.max(1, viewport - 1)
    if (focusFirst >= 0 && focusFirst < top) {
      setScrollTop(Math.max(focusFirst, top - page))
      return
    }
    moveFocus(focusedBlockTall ? -1 : -page)
  }

  const moveFocus = (delta: number): void => {
    if (focusKeys.length === 0) return
    const next = Math.max(0, Math.min(focusKeys.length - 1, focusIndex + delta))
    setFocusByView(current => ({ ...current, [view]: focusKeys[next] }))
  }

  const switchTree = (delta: number): void => {
    if (trees.length < 2) return
    const next = trees[(treeIndex + delta + trees.length) % trees.length]!
    setSelectedTreeId(next.id)
    setFocusByView(current => ({ ...current, tasks: TREE_KEY }))
    setExpandedKey(undefined)
    setScrollTop(0)
  }

  // 确认窗自动失效：过期后任何一下 `d` 都重新起算。
  React.useEffect(() => {
    if (mode.kind !== 'confirm') return undefined
    const timer = setTimeout(() => { if (modeRef.current.kind === 'confirm') setMode(BROWSE) }, CONFIRM_MS)
    return () => clearTimeout(timer)
  }, [mode])

  const editsText = React.useCallback(() => modeRef.current.kind === 'note', [])

  usePanelInput((input, rawKey) => {
    const key = rawKey as KeyFlags
    let current = modeRef.current
    // A layer opened on another session (the switch landed between renders).
    if (current.kind !== 'browse' && current.sessionId !== sessionRef.current) {
      setMode(BROWSE)
      setDraft(EMPTY_DRAFT)
      current = BROWSE
    }
    if (current.kind === 'note') {
      if (key.escape === true) {
        setMode(BROWSE)
        setDraft(EMPTY_DRAFT)
        return true
      }
      const result = btwComposerKey(draftRef.current, input, key, 'panel')
      if (result === null) return false
      // While the note is being saved its text is what was sent: hold edits.
      if (busyRef.current) return true
      if (result.paste === true) {
        pasteIntoNote(current)
        return true
      }
      if (result.state !== undefined) setDraft(result.state)
      if (result.submit === true) submitNote(current, draftRef.current.text)
      return true
    }
    if (current.kind === 'priority') {
      if (key.ctrl === true || (key.meta === true && key.escape !== true)) return false
      if (key.escape === true) {
        setMode(BROWSE)
        return true
      }
      const chosen: TimelinePriority | null | undefined = input === '0' ? 'P0' : input === '1' ? 'P1' : input === '2' ? 'P2' : input === '3' ? 'P3'
        : input === 'x' || input === '-' ? null : undefined
      if (chosen === undefined) return true
      setMode(BROWSE)
      const label = chosen ?? t('task-timeline-priority-none')
      runEdit({ kind: 'priority', tree: current.tree, task: current.task, priority: chosen },
        () => ({ text: t('task-timeline-priority-set', { title: current.title, priority: label }), color: 'success' }))
      return true
    }
    if (current.kind === 'confirm') {
      if (key.ctrl === true || (key.meta === true && key.escape !== true)) return false
      setMode(BROWSE)
      if (input === 'd' && key.escape !== true) {
        runEdit({ kind: 'remove', tree: current.tree }, () => ({ text: t('task-timeline-removed', { title: current.title }), color: 'success' }))
        setSelectedTreeId(undefined)
      }
      return true
    }
    // 浏览层：Esc / Ctrl / Meta 让出（宿主回聊天、全局键照旧）。
    if (key.escape === true || key.ctrl === true || key.meta === true) return false
    if (key.upArrow === true) { moveFocus(-1); return true }
    if (key.downArrow === true) { moveFocus(1); return true }
    if (key.pageUp === true) { pageUp(); return true }
    if (key.pageDown === true) { pageDown(); return true }
    if (key.tab === true || input === '\t') {
      setView(previous => (previous === 'tasks' ? 'reports' : 'tasks'))
      setExpandedKey(undefined)
      setScrollTop(0)
      return true
    }
    if (input === 't' || input === 'T') { switchTree(input === 't' ? 1 : -1); return true }
    if (key.return_ === true) {
      if (view === 'tasks' && focusKey !== undefined) setExpandedKey(previous => (previous === focusKey ? undefined : focusKey))
      return true
    }
    if (input === 'a') {
      if (busyRef.current) return true
      const target = targetOfFocus()
      if (target !== undefined) {
        setDraft(EMPTY_DRAFT)
        setMode({ kind: 'note', sessionId: sessionRef.current, target: target.target, label: target.label })
      }
      return true
    }
    if (view !== 'tasks' || tree === undefined) return false
    if (input === 'p') {
      if (busyRef.current) return true
      const task = taskOf(focusKey)
      if (task === undefined) notify(t('task-timeline-pick-task'), 'warning')
      else setMode({ kind: 'priority', sessionId: sessionRef.current, tree: tree.id, task: task.id, title: oneLine(task.title) })
      return true
    }
    if (input === ' ') {
      if (!busyRef.current) togglePause()
      return true
    }
    if (input === 'd') {
      if (!busyRef.current) setMode({ kind: 'confirm', sessionId: sessionRef.current, tree: tree.id, title: oneLine(tree.title) })
      return true
    }
    return false
  }, { active: focused && visible, editsText })

  // 底栏键位广告（随层切换；不可见或卸载时清空）。
  const hint = !visible
    ? ''
    : mode.kind === 'note'
      ? t('task-timeline-hint-note')
      : mode.kind !== 'browse'
        ? t('task-timeline-hint-choice')
        : view === 'tasks' ? t('task-timeline-hint-tasks') : t('task-timeline-hint-reports')
  React.useEffect(() => {
    panelStore.setHint(TASK_TIMELINE_PANEL_ID, hint)
  }, [hint])
  React.useEffect(() => () => { panelStore.setHint(TASK_TIMELINE_PANEL_ID, '') }, [])

  if (timeline === undefined) {
    return (
      <Box flexDirection="column" paddingLeft={1} paddingRight={1} width={width}>
        <Text dimColor wrap="truncate-end">{t('task-timeline-empty')}</Text>
      </Box>
    )
  }

  // --- 头部：树选择 / 进度 / 页签 ------------------------------------------
  const position = trees.length > 1 ? `${treeIndex + 1}/${trees.length}` : ''
  const isActiveTree = tree !== undefined && tree.id === timeline.activeTreeId
  const percent = formatTimelinePercent(root?.progress ?? 0)
  const doneText = counts === undefined || counts.leaves === 0 ? '' : t('task-timeline-leaves-done', { done: String(counts.done), total: String(counts.leaves) })
  const progressSuffix = ` ${percent}` + (doneText !== '' && contentWidth >= 30 ? ` · ${doneText}` : '')
  const barWidth = Math.max(4, contentWidth - stringWidth(progressSuffix))
  const tabTasks = t('task-timeline-view-tasks')
  const tabReports = `${t('task-timeline-view-reports')}${reports.length > 0 ? ` ${reports.length}` : ''}`

  return (
    <Box flexDirection="column" paddingLeft={1} paddingRight={1} width={width} height={height} overflow="hidden">
      <Row onClick={() => switchTree(1)}>
        <Text color={isActiveTree ? 'accent' : undefined} dimColor={!isActiveTree}>{isActiveTree ? '◆' : '◇'} </Text>
        <Box flexGrow={1} flexShrink={1} minWidth={0}>
          <Text wrap="truncate-end" bold>{tree === undefined ? '—' : oneLine(tree.title)}</Text>
        </Box>
        {position !== '' && <Box flexShrink={0} marginLeft={1}><Text dimColor>{position}</Text></Box>}
      </Row>
      <Row>
        <TimelineProgressBar parts={rootParts(root)} width={barWidth} />
        <Text dimColor wrap="truncate-end">{progressSuffix}</Text>
      </Row>
      <Row>
        <Text color={view === 'tasks' ? 'accent' : undefined} bold={view === 'tasks'} dimColor={view !== 'tasks'}>{tabTasks}</Text>
        <Text dimColor>{' · '}</Text>
        <Text color={view === 'reports' ? 'accent' : undefined} bold={view === 'reports'} dimColor={view !== 'reports'} wrap="truncate-end">{tabReports}</Text>
        {counts !== undefined && view === 'tasks' && contentWidth >= 34 && (
          <Box flexGrow={1} justifyContent="flex-end" minWidth={0}>
            <Text dimColor wrap="truncate-end">
              {counts.active > 0 ? `${TIMELINE_STATUS_GLYPH.active}${counts.active} ` : ''}
              {counts.blocked > 0 ? `${TIMELINE_STATUS_GLYPH.blocked}${counts.blocked} ` : ''}
              {counts.paused > 0 ? `${TIMELINE_STATUS_GLYPH.paused}${counts.paused}` : ''}
            </Text>
          </Box>
        )}
      </Row>
      <Box
        flexDirection="column"
        height={viewport}
        flexShrink={0}
        overflow="hidden"
        onWheel={(event: WheelEvent) => {
          if (event.deltaY === 0) return
          setScrollTop(current => Math.max(0, Math.min(maxTop, Math.min(current, maxTop) + (event.deltaY > 0 ? 1 : -1))))
        }}
      >
        {lines.slice(top, top + viewport).map(line => line.node)}
      </Box>
      {mode.kind === 'priority' && (
        <Row><Text color="accent" wrap="truncate-end">{t('task-timeline-priority-prompt')}</Text></Row>
      )}
      {mode.kind === 'confirm' && (
        <Row><Text color="warning" wrap="truncate-end">{t('task-timeline-remove-confirm', { title: mode.title })}</Text></Row>
      )}
      {mode.kind === 'browse' && busy && (
        <Row><Text dimColor wrap="truncate-end">{t('task-timeline-sending')}</Text></Row>
      )}
      {mode.kind === 'note' && (
        <NoteEditor
          label={busy ? t('task-timeline-sending') : t('task-timeline-note-label', { target: mode.label })}
          draft={draft}
          width={contentWidth}
          focused={focused}
        />
      )}
    </Box>
  )
}

/** 留言输入框：单行、围绕光标开窗（复用 btw 的窗口与键语义），IME 锚在真实格上。 */
function NoteEditor({ label, draft, width, focused }: {
  readonly label: string
  readonly draft: BtwComposerState
  readonly width: number
  readonly focused: boolean
}): React.ReactNode {
  const view = composerWindow(draft.text, draft.caret, Math.max(1, width - 6))
  return (
    <Box flexDirection="column" flexShrink={0}>
      <Row><Text color="accent" wrap="truncate-end">{label}</Text></Row>
      <Box width={width} flexShrink={0} borderStyle="round" borderColor={focused ? 'accent' : undefined}>
        <Box flexDirection="row" height={1} flexShrink={1} minWidth={0} paddingLeft={1} paddingRight={1}>
          <Box flexShrink={0}><Text color="accent" bold>{'› '}</Text></Box>
          {draft.text === '' ? (
            <>
              {focused ? <InputCaret>{' '}</InputCaret> : null}
              <Box flexShrink={1} minWidth={0}><Text dimColor wrap="truncate">{t('task-timeline-note-placeholder')}</Text></Box>
            </>
          ) : (
            <Box flexDirection="row" flexShrink={1} minWidth={0} height={1} overflow="hidden">
              {view.clippedLeft ? <Text wrap="truncate">{'…'}</Text> : null}
              <Text wrap="truncate">{view.head}</Text>
              {focused ? <InputCaret>{view.at}</InputCaret> : <Text>{view.at}</Text>}
              <Text wrap="truncate">{view.tail}</Text>
              {view.clippedRight ? <Text wrap="truncate">{'…'}</Text> : null}
            </Box>
          )}
        </Box>
      </Box>
    </Box>
  )
}
