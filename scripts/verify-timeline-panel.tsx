/**
 * 任务时间线（DSH 可选 timeline bundle）回归：读侧、编辑接口与侧栏/底栏/工具卡。
 *
 *  A. 投影收窄：以 `@deepseek-ai/dsh-timeline@0.3.0-alpha.1` 自己的投影定义折出的真实
 *     wire（scripts/fixtures/dsh/timeline-0.3.0-alpha.1.wire.json）为准——task 历史被丢、
 *     缺省 priority 读作 null、坏树整棵丢、坏报告/坏留言单条丢、非时间线值整体丢；
 *  B. 读模型：加权进度（与上游 measureAll 同口径的手算值）、继承优先级、展平顺序
 *     （retired 不入计划）、分段进度条整格守恒、百分比不把未完成凑成 100%；
 *  C. store：假 registry 的基线读取、换绑隔离、他会话帧忽略、插件开关（plugin-manager/
 *     changed）后的重读清空；
 *  D. 编辑：假 `ctx.timeline.edit` 收到的 payload（priority / control + delivery /
 *     annotate / remove）、请求与留言发到会话的正文（上下文块 + 回复引用）、发送失败记
 *     delivery=unknown、重复请求不发、remove 忙时拒绝、服务缺席/形状不符/抛错的回落；
 *  E. `timeline_tasks` 工具卡：meta.timeline 回执渲染为进度卡，空回执与坏回执回落通用卡；
 *  F. 面板无头渲染（46 / 30 列）：树选择、进度、任务树、焦点详情、报告页、各动作键与失败
 *     通知、Esc 让出、键位广告、窄列不溢出；
 *  G. 注册生命周期：投影有内容才注册、消失即撤下；`/timeline` 成功后的打开请求等面板进入
 *     启用集合再经 panel bridge 发出、过期请求作废；
 *  H. 底栏一行进度（分栏不可用时的回退）；
 *  I. 执行主机：workingDirectoryHost 收窄与信息栏「执行主机」行；
 *  J. 时间线消息的投递：自有入口不读也不消费聊天输入框暂存的上下文（附件 chip、
 *     图片、IDE 选区），只有会话真正接收才算 posted / delivery=accepted
 *     （tui/input 取消、handled、后端拒收都记 unknown / 未发出）；
 *  K. 真实侧栏键分发：留言框里 Ctrl+V 走剪贴板粘贴，只写入仍打开的那次编辑。
 *
 * HOME 先隔离（真 channel 的提交会写 ~/.dsh-tui）：fake-home 必须是第一个 import。
 *
 * Run: node --import tsx/esm scripts/verify-timeline-panel.tsx
 */
process.env.FORCE_COLOR = '3'
process.env.DSH_TUI_LANG = 'en'

import fakeHome from './lib/fake-home.mjs'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { Context } from '@deepseek-ai/cordis'
import React from 'react'
import xtermHeadless from '@xterm/headless'
import { render, ThemeProvider, AlternateScreen, Box, Text, useInput, useTerminalSize } from '../src/ui.js'
import { SidePanelLayout } from '../src/components/sidePanel/SidePanelLayout.js'
import { SidePanelColumn } from '../src/components/sidePanel/SidePanelColumn.js'
import { useSidePanel } from '../src/components/sidePanel/useSidePanel.js'
import { setBtwClipboardReaderForTest } from '../src/components/sidePanel/btw/useBtwComposerPaste.js'
import { applySidePanelOpen, applySidePanelPanels, applySidePanelRatio } from '../src/tuiDisplayPrefs.js'
import { AssistantToolUseMessage } from '../src/components/messages/AssistantToolUseMessage.js'
import { createChannel } from '../src/dsh-adapter/channel.js'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { createInputDelivery } from '../src/dsh-adapter/channel/input-delivery.js'
import { createChannelOwner } from '../src/dsh-adapter/channel/owner.js'
import { WORKING_GATE_NOTICES } from '../src/commands.js'
import { SidePanelRuntimeContext, PanelContext } from '../src/components/sidePanel/SidePanelRuntimeContext.js'
import { TaskTimelinePanel } from '../src/components/sidePanel/timeline/TaskTimelinePanel.js'
import {
  requestTaskTimelinePanelOpen, TASK_TIMELINE_PANEL, TASK_TIMELINE_PANEL_ID, TaskTimelineStrip, useTaskTimelinePanel,
} from '../src/components/sidePanel/timeline/registration.js'
import { InfoPanel } from '../src/components/sidePanel/InfoPanel.js'
import { panelStore } from '../src/components/sidePanel/PanelStore.js'
import { panelBridgeRequests } from '../src/components/sidePanel/panelBridge.js'
import {
  effectivePriorities, flattenTimeline, formatTimelinePercent, measureTimeline, orderedTrees, timelineBarCells,
  timelineCounts, timelineHasContent,
} from '../src/channel/timeline.js'
import { asTimelineReceipt, asTimelineView, createTimelineStore, runTimelineEdit, TIMELINE_PROJECTION_KEY } from '../src/dsh-adapter/timeline.js'
import { asExecutionHost, createExecutionHostStore, EXECUTION_HOST_PROJECTION_KEY } from '../src/dsh-adapter/execution-host.js'
import { harnessToolResultView } from '../src/dsh-adapter/channel/transcript.js'
import { stringWidth } from '../src/ink/stringWidth.js'
import type { ProjectionRegistryLike } from '../src/dsh-adapter/activity-store.js'
import type { TimelineEditOutcome, TimelineEditRequest, TimelineView } from '../src/adapter/ports/channel-view.js'
import { settled, sleep } from './lib/term-test.mjs'
import { setLang, t } from '../src/i18n.js'
import type { TimelineSource } from '../src/dsh-adapter/timeline.js'

// Static imports evaluate before the env pin above: pin the copy language explicitly.
setLang('en')

mkdirSync(join(fakeHome, '.dsh-tui'), { recursive: true })

// @xterm/headless is CommonJS: its named export only resolves through the default object.
const XTerm = xtermHeadless.Terminal
type XTerm = InstanceType<typeof xtermHeadless.Terminal>

let failed = 0
let passed = 0
function check(name: string, ok: boolean, extra = ''): void {
  console.log((ok ? 'PASS' : 'FAIL') + ': ' + name + (ok ? '' : '  (' + extra + ')'))
  if (ok) passed += 1
  else failed += 1
}

const fixture = JSON.parse(readFileSync(new URL('./fixtures/dsh/timeline-0.3.0-alpha.1.wire.json', import.meta.url), 'utf8')) as {
  readonly wire: unknown
  readonly meta: unknown
}
const TREE = 'tree-0123456789abcdef'
const SID = 'sess-probe-1'

// ── A. 投影收窄 ─────────────────────────────────────────────────────────────
const view = asTimelineView(fixture.wire)!
check('narrow: the real 0.3.0-alpha.1 wire narrows', view !== undefined && view.trees.length === 2)
check('narrow: the active tree is kept', view.activeTreeId === TREE, String(view.activeTreeId))
const mainTree = view.trees.find(tree => tree.id === TREE)!
check('narrow: every task kept, history dropped', mainTree.tasks.length === 6 && mainTree.tasks.every(task => !('history' in task)))
check('narrow: timeShare reads as weight', mainTree.tasks.find(task => task.id === 'panel')?.weight === 3)
check('narrow: a saved priority record lands on the task', mainTree.tasks.find(task => task.id === 'panel')?.priority === 'P1')
check('narrow: annotations, reply and control survive',
  view.annotations.length === 2
  && view.annotations[0]?.reply?.text === 'Done: arrows, Enter, Tab'
  && view.annotations[1]?.control?.action === 'pause' && view.annotations[1]?.control?.outcome?.status === 'applied')
check('narrow: report summary groups survive', view.reports.length === 1 && view.reports[0]?.summary.userActions[0] === 'Try /panel task-timeline.')
const legacy = structuredClone(fixture.wire) as { trees: { tasks: Record<string, unknown>[] }[]; annotations?: unknown }
delete legacy.trees[0]!.tasks[0]!.priority
delete legacy.annotations
check('narrow: a task without priority reads null, missing annotations read empty',
  asTimelineView(legacy)?.trees[0]?.tasks[0]?.priority === null && asTimelineView(legacy)?.annotations.length === 0)
const brokenTree = structuredClone(fixture.wire) as { trees: { tasks: Record<string, unknown>[] }[]; reports: Record<string, unknown>[] }
brokenTree.trees[1]!.tasks[0]!.status = 'exploded'
brokenTree.reports.push({ id: 'r2', level: 0, start: 0, end: 1, summary: { progress: 'not a list' } })
const brokenView = asTimelineView(brokenTree)
check('narrow: a tree with one unreadable task is dropped whole; a bad report alone',
  brokenView?.trees.length === 1 && brokenView.reports.length === 1)
check('narrow: non-timeline values are dropped',
  asTimelineView(null) === undefined && asTimelineView({ trees: 'x' }) === undefined && asTimelineView([]) === undefined)
check('narrow: an active id naming no tree reads null',
  asTimelineView({ ...(fixture.wire as object), activeTreeId: 'tree-gone' })?.activeTreeId === null)

// ── B. 读模型 ─────────────────────────────────────────────────────────────
const measures = measureTimeline(mainTree.tasks, true)
// store(w2, done) + panel(w3, parallel group: (1/3 + 0)/2) + actions(w1, paused 0) over largest weight 3.
const expected = ((2 / 3) * 1 + 1 * (1 / 6) + (1 / 3) * 0) / (2 / 3 + 1 + 1 / 3)
check('model: weighted root progress matches the producer formula', Math.abs((measures.get(null)?.progress ?? -1) - expected) < 1e-9,
  String(measures.get(null)?.progress))
check('model: a group takes its children\'s status (active beats blocked)', measures.get('panel')?.status === 'active')
check('model: root status is active while any leaf is', measures.get(null)?.status === 'active')
const parts = measures.get(null)!.parts!
check('model: segmented parts sum to 1', Math.abs(parts.done + parts.active + parts.pending + parts.blocked - 1) < 1e-9)
check('model: retired work is out of the plan', !measures.has('old') && !flattenTimeline(mainTree.tasks).some(row => row.task.id === 'old'))
check('model: rows are depth-first in authored order',
  flattenTimeline(mainTree.tasks).map(row => `${row.task.id}:${row.depth}`).join(',') === 'store:0,panel:0,panel-tree:1,panel-reports:1,actions:0')
check('model: a child inherits its group\'s priority', effectivePriorities(mainTree.tasks).get('panel-tree') === 'P1')
{
  // A live task under a retired or a missing parent cannot come from the
  // producer's writer; when one arrives anyway, rows, counts and the measure
  // agree that it is not in the plan (the producer's measureAll and the web
  // tree both walk from the root).
  const base = mainTree.tasks.find(task => task.id === 'store')!
  const orphans = [
    ...mainTree.tasks,
    { ...base, id: 'under-retired', parent: 'old', title: 'Under retired', status: 'active' as const, done: [0, 1] as const },
    { ...base, id: 'under-missing', parent: 'gone', title: 'Under missing', status: 'blocked' as const, done: [0, 1] as const },
  ]
  const orphanRows = flattenTimeline(orphans).map(row => row.task.id)
  const orphanCounts = timelineCounts(orphans)
  const orphanMeasure = measureTimeline(orphans, true)
  check('model: a task under a retired or missing parent is not listed',
    !orphanRows.includes('under-retired') && !orphanRows.includes('under-missing'), orphanRows.join(','))
  check('model: …not counted', JSON.stringify(orphanCounts) === JSON.stringify(timelineCounts(mainTree.tasks)), JSON.stringify(orphanCounts))
  check('model: …and not measured (the root is unchanged)',
    !orphanMeasure.has('under-retired') && !orphanMeasure.has('under-missing')
    && orphanMeasure.get(null)?.progress === measureTimeline(mainTree.tasks, true).get(null)?.progress)
}
const counts = timelineCounts(mainTree.tasks)
check('model: leaf counts', counts.leaves === 4 && counts.done === 1 && counts.active === 1 && counts.blocked === 1 && counts.paused === 1, JSON.stringify(counts))
check('model: bar cells always sum to the width', [1, 7, 10, 33].every(width => timelineBarCells(parts, width).reduce((sum, item) => sum + item.cells, 0) === width))
check('model: an unfinished plan never paints a full done bar', timelineBarCells({ done: 0.999, active: 0.001, pending: 0, blocked: 0 }, 20).find(item => item.part === 'done')!.cells < 20)
check('model: percent caps unfinished work at 99%', formatTimelinePercent(0.9999) === '99%' && formatTimelinePercent(1) === '100%' && formatTimelinePercent(Number.NaN) === '0%')
check('model: the active tree reads first', orderedTrees({ ...view, activeTreeId: 'tree-fedcba9876543210' })[0]?.id === 'tree-fedcba9876543210')
check('model: content test', timelineHasContent(view) && !timelineHasContent(undefined)
  && !timelineHasContent({ trees: [], annotations: [], activeTreeId: null, reports: [], error: null })
  && timelineHasContent({ trees: [], annotations: [], activeTreeId: null, reports: [], error: 'boom' }))

// ── C. store over a fake registry ──────────────────────────────────────────
interface FakeCtx {
  services: Record<string, unknown>
  handlers: Record<string, ((...args: unknown[]) => void)[]>
  warnings: string[]
  inject(deps: unknown, callback: (ctx: unknown) => void): void
  get(name: string): unknown
  on(name: string, listener: (...args: unknown[]) => void): () => void
  logger: { warn(message: string): void }
}
function fakeCtx(registry: ProjectionRegistryLike): FakeCtx {
  const ctx: FakeCtx = {
    services: {},
    handlers: {},
    warnings: [],
    inject(_deps, callback) {
      callback({ sessionProjections: registry, effect: (fn: () => () => void) => { fn() } })
    },
    get(name) { return ctx.services[name] },
    on(name, listener) {
      ;(ctx.handlers[name] ??= []).push(listener)
      return () => undefined
    },
    logger: { warn: message => { ctx.warnings.push(message) } },
  }
  return ctx
}
const published = new Map<string, unknown>([[SID, fixture.wire]])
let feed: ((session: { readonly id: unknown }, key: string, value: unknown, seq: number) => void) | undefined
const registry: ProjectionRegistryLike = {
  onChanged(listener) { feed = listener; return () => { feed = undefined } },
  getProjections(session, keys) {
    const id = String((session as { id: unknown }).id)
    return { values: published.has(id) && keys?.includes(TIMELINE_PROJECTION_KEY) ? { [TIMELINE_PROJECTION_KEY]: published.get(id) } : {} }
  },
  snapshot() { throw new Error('snapshot is the pre-0.2.3 read') },
}
const ctx = fakeCtx(registry)
const store = createTimelineStore(ctx as never)
let emits = 0
store.subscribe(() => { emits += 1 })
store.seed({ id: SID })
check('store: the bound session reads its baseline at bind', store.timelineOf(SID)?.trees.length === 2)
check('store: another session id reads nothing', store.timelineOf('other') === undefined)
const beforeFeed = emits
feed!({ id: 'other' }, TIMELINE_PROJECTION_KEY, { trees: [] }, 3)
feed!({ id: SID }, 'workingActivity', {}, 4)
check('store: other sessions and keys are ignored', emits === beforeFeed)
feed!({ id: SID }, TIMELINE_PROJECTION_KEY, { ...(fixture.wire as object), reports: [] }, 5)
check('store: a change frame replaces the value', store.timelineOf(SID)?.reports.length === 0 && emits === beforeFeed + 1)
store.seed({ id: 'plain' })
check('store: binding a session without a timeline clears it', store.timelineOf('plain') === undefined && store.timelineOf(SID) === undefined)
store.seed({ id: SID })
published.delete(SID)
for (const handler of ctx.handlers['plugin-manager/changed'] ?? []) handler()
check('store: a plugin toggle re-reads the bound session (bundle off → no timeline)', store.timelineOf(SID) === undefined)
published.set(SID, fixture.wire)
for (const handler of ctx.handlers['internal/service'] ?? []) handler('timeline')
check('store: the service coming back re-reads it', store.timelineOf(SID)?.trees.length === 2)

{
  // The exec-host bundle switched off: its projection goes without a change
  // event, so the store re-reads the bound session on the profile write.
  const hosts = new Map<string, unknown>([[SID, { id: 'ssh-1', cwd: '/srv/app' }]])
  const hostRegistry: ProjectionRegistryLike = {
    onChanged() { return () => undefined },
    getProjections(session, keys) {
      const id = String((session as { id: unknown }).id)
      return { values: hosts.has(id) && keys?.includes(EXECUTION_HOST_PROJECTION_KEY) ? { [EXECUTION_HOST_PROJECTION_KEY]: hosts.get(id) } : {} }
    },
    snapshot() { throw new Error('snapshot is the pre-0.2.3 read') },
  }
  const hostCtx = fakeCtx(hostRegistry)
  const hostStore = createExecutionHostStore(hostCtx as never)
  hostStore.seed({ id: SID })
  check('exec host store: the bound session reads its host', hostStore.hostOf(SID)?.id === 'ssh-1')
  hosts.delete(SID)
  for (const handler of hostCtx.handlers['plugin-manager/changed'] ?? []) handler()
  check('exec host store: disabling the bundle clears the host on the profile write', hostStore.hostOf(SID) === undefined)
}

// ── D. edits through a fake ctx.timeline.edit ─────────────────────────────
interface EditCall { readonly action: string; readonly [key: string]: unknown }
function fakeService(reply: (input: EditCall) => unknown): { calls: EditCall[]; edit(input: unknown): Promise<unknown> } {
  const calls: EditCall[] = []
  return {
    calls,
    async edit(input) {
      calls.push(input as EditCall)
      const value = reply(input as EditCall)
      if (value instanceof Error) throw value
      return value
    },
  }
}
const controlReply = (dispatch: boolean) => (input: EditCall): unknown => {
  if (input.action === 'control') {
    return {
      action: 'control',
      dispatch,
      annotation: { id: input.id, target: input.target, text: input.text, createdAt: 1, reply: null, control: { action: input.intent, delivery: 'sending', outcome: null } },
      context: { target: input.target, treeTitle: 'Ship the timeline panel', taskTitle: 'Task tree view' },
    }
  }
  if (input.action === 'annotate') {
    return {
      action: 'annotate',
      annotation: { id: input.id, target: input.target, text: input.text, createdAt: 1, reply: null },
      context: { kind: 'task', tree: TREE, treeTitle: 'Ship the timeline panel', task: 'panel-tree', taskTitle: 'Task tree view', status: 'active', note: 'Rows render; details next' },
    }
  }
  if (input.action === 'remove') return { action: 'remove', removed: true, notified: true, draft: false }
  return { action: input.action }
}
{
  const service = fakeService(controlReply(true))
  ctx.services.timeline = service
  const posts: string[] = []
  const host = { working: () => false, post: async (text: string) => { posts.push(text); return true } }
  let outcome = await store.edit(SID, { kind: 'priority', tree: TREE, task: 'panel-tree', priority: 'P0' }, host)
  check('edit: priority payload', outcome.ok && JSON.stringify(service.calls[0]) === JSON.stringify({ action: 'priority', sessionId: SID, tree: TREE, task: 'panel-tree', priority: 'P0' }),
    JSON.stringify(service.calls[0]))
  outcome = await store.edit(SID, { kind: 'control', action: 'pause', tree: TREE, task: 'panel-tree' }, host)
  const control = service.calls[1]!
  check('edit: control payload (note id, intent, scoped target, localized request text)',
    control.action === 'control' && control.sessionId === SID && /^note-[0-9a-f]{16}$/.test(String(control.id)) && control.intent === 'pause'
    && JSON.stringify(control.target) === JSON.stringify({ kind: 'task', tree: TREE, task: 'panel-tree' })
    && String(control.text).startsWith('At a safe checkpoint, pause'), JSON.stringify(control))
  check('edit: a dispatched request is posted with its context block and reply reference',
    posts.length === 1 && posts[0]!.startsWith('Timeline · Work controls') && posts[0]!.includes(`Task: Task tree view (panel-tree)`)
    && posts[0]!.includes(`Plan: Ship the timeline panel (${TREE})`) && posts[0]!.includes(`Reply reference: ${String(control.id)}`)
    && posts[0]!.includes('timeline_reply'), posts[0] ?? '')
  check('edit: delivery is recorded as accepted after the post',
    JSON.stringify(service.calls[2]) === JSON.stringify({ action: 'delivery', sessionId: SID, id: control.id, delivery: 'accepted' }) && outcome.ok && outcome.posted,
    JSON.stringify(service.calls[2]))
  outcome = await store.edit(SID, { kind: 'control', action: 'resume', tree: TREE }, { working: () => true, post: () => Promise.reject(new Error('closed')) })
  check('edit: a post that fails records delivery=unknown and reports not posted',
    service.calls[3]?.action === 'control' && JSON.stringify(service.calls[3]?.target) === JSON.stringify({ kind: 'tree', tree: TREE })
    && service.calls[4]?.delivery === 'unknown' && outcome.ok && !outcome.posted, JSON.stringify(service.calls.slice(3)))
  outcome = await store.edit(SID, { kind: 'annotate', target: { kind: 'task', tree: TREE, task: 'panel-tree' }, text: 'Why the wait?' }, host)
  const annotate = service.calls[5]!
  check('edit: annotate payload', annotate.action === 'annotate' && annotate.text === 'Why the wait?' && /^note-[0-9a-f]{16}$/.test(String(annotate.id)), JSON.stringify(annotate))
  check('edit: a note is posted with the user message and the reply instruction',
    outcome.ok && outcome.posted && posts[1]!.startsWith('Timeline · Discussion') && posts[1]!.includes('Latest update: Rows render; details next')
    && posts[1]!.endsWith('User message:\nWhy the wait?') && posts[1]!.includes(' · Active'), posts[1] ?? '')
  outcome = await store.edit(SID, { kind: 'remove', tree: TREE }, { working: () => true, post: async () => true })
  check('edit: a tree removal waits for an idle session (no service call, the shared mid-turn notice)',
    !outcome.ok && outcome.reason === 'busy' && outcome.message === t(WORKING_GATE_NOTICES.timeline) && service.calls.length === 6,
    JSON.stringify(outcome))
  outcome = await store.edit(SID, { kind: 'remove', tree: TREE }, host)
  check('edit: remove payload', outcome.ok && outcome.posted && JSON.stringify(service.calls[6]) === JSON.stringify({ action: 'remove', sessionId: SID, tree: TREE }))
  const quiet = fakeService(controlReply(false))
  ctx.services.timeline = quiet
  const quietPosts: string[] = []
  outcome = await store.edit(SID, { kind: 'control', action: 'pause', tree: TREE, task: 'panel-tree' }, { working: () => false, post: async text => { quietPosts.push(text); return true } })
  check('edit: a request still awaiting the plan posts nothing and records no delivery', outcome.ok && !outcome.posted && quietPosts.length === 0 && quiet.calls.length === 1)
  // Admission refused (an input plugin cancelled it, the backend refused it,
  // or the session changed): the request stays saved, recorded undelivered.
  const refused = fakeService(controlReply(true))
  ctx.services.timeline = refused
  const refusedHost = { working: () => false, post: async () => false }
  outcome = await store.edit(SID, { kind: 'control', action: 'pause', tree: TREE, task: 'panel-tree' }, refusedHost)
  check('edit: a request whose message is not admitted records delivery=unknown and is not posted',
    outcome.ok && !outcome.posted && refused.calls[1]?.action === 'delivery' && refused.calls[1]?.delivery === 'unknown', JSON.stringify(refused.calls))
  outcome = await store.edit(SID, { kind: 'annotate', target: { kind: 'tree', tree: TREE }, text: 'Status?' }, refusedHost)
  check('edit: a note whose message is not admitted is saved but not posted', outcome.ok && !outcome.posted && refused.calls[2]?.action === 'annotate')
  ctx.services.timeline = fakeService(() => new Error('Unknown available Timeline task'))
  outcome = await store.edit(SID, { kind: 'priority', tree: TREE, task: 'x', priority: null }, host)
  check('edit: a service refusal resolves failed with its message', !outcome.ok && outcome.reason === 'failed' && outcome.message === 'Unknown available Timeline task')
  ctx.services.timeline = fakeService(() => ({ action: 'control', dispatch: true, annotation: { id: 1 } }))
  outcome = await store.edit(SID, { kind: 'control', action: 'pause', tree: TREE }, host)
  check('edit: an unreadable response resolves failed', !outcome.ok && outcome.reason === 'failed')
  ctx.services.timeline = { edit: 'not a function' }
  outcome = await store.edit(SID, { kind: 'priority', tree: TREE, task: 'x', priority: null }, host)
  check('edit: a service of another shape reads as unavailable', !outcome.ok && outcome.reason === 'unavailable')
  delete ctx.services.timeline
  outcome = await store.edit(SID, { kind: 'priority', tree: TREE, task: 'x', priority: null }, host)
  check('edit: no service (bundle off) reads as unavailable', !outcome.ok && outcome.reason === 'unavailable')
  check('edit: runTimelineEdit without a service never throws',
    (await runTimelineEdit(undefined, SID, { kind: 'remove', tree: TREE }, host)).ok === false)
}

// ── E. timeline_tasks tool card ────────────────────────────────────────────
const card = harnessToolResultView('timeline_tasks', { meta: fixture.meta } as never)
check('card: the receipt is one text block (the generic card joins blocks without a separator)', card?.content?.length === 1)
const cardLines = ((card?.content?.[0] as { text?: string } | undefined)?.text ?? '').split('\n')
check('card: the receipt renders a progress card', card?.card === 'generic' && cardLines[0] === '◆ Ship the timeline panel · 0% → 35%', cardLines[0] ?? 'none')
check('card: one line per changed task with its move and note',
  cardLines[1] === '✓ Projection store · 0% → 100% · Narrowed the wire value' && cardLines[2] === '● Task tree view · 0% → 33% · Rows render; details next',
  cardLines.slice(1).join(' | '))
const many = structuredClone(fixture.meta) as { timeline: { total: number } }
many.timeline.total = 9
check('card: changes beyond the six listed are counted', asTimelineReceipt(many) !== undefined
  && ((harnessToolResultView('timeline_tasks', { meta: many } as never)?.content?.[0] as { text?: string } | undefined)?.text ?? '').split('\n').includes('+7 more changes'))
check('card: a no-op update (null receipt) keeps the generic card', harnessToolResultView('timeline_tasks', { meta: { timeline: null } } as never) === undefined)
check('card: a malformed receipt keeps the generic card', harnessToolResultView('timeline_tasks', { meta: { timeline: { tree: 1 } } } as never) === undefined)

// ── F. panel headless render ──────────────────────────────────────────────
const COLS = 80
const ROWS = 26
const captured: { handler: ((input: string, key: Record<string, boolean | undefined>) => boolean | void) | null; enabled: boolean | null; last: boolean | void } = {
  handler: null, enabled: null, last: undefined,
}
interface FakeChannel {
  timeline: TimelineView | undefined
  sessionId: string
  version: number
  edits: TimelineEditRequest[]
  notes: string[]
  respond: (request: TimelineEditRequest) => Promise<TimelineEditOutcome>
  editTimeline(request: TimelineEditRequest): Promise<TimelineEditOutcome>
  notify(text: string): () => void
  subscribe(listener: () => void): () => void
  executionHost?: unknown
}
const listeners = new Set<() => void>()
function makeChannel(timeline: TimelineView | undefined): FakeChannel {
  const channel: FakeChannel = {
    timeline,
    sessionId: 'sess-1',
    version: 0,
    edits: [],
    notes: [],
    respond: () => Promise.resolve({ ok: true, posted: true }),
    editTimeline(request) { channel.edits.push(request); return channel.respond(request) },
    notify(text) { channel.notes.push(text); return () => undefined },
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
  return channel
}
let panelSize = { width: 46, height: 22 }

function Harness({ channel }: { channel: FakeChannel }): React.ReactNode {
  const runtime = React.useMemo(() => ({
    registerInput: (_id: string, handler: never, enabled: boolean) => {
      captured.enabled = enabled
      captured.handler = handler
      return () => { captured.handler = null }
    },
    dispatchKey: () => false,
  }), [])
  const [, bump] = React.useState(0)
  React.useEffect(() => channel.subscribe(() => bump(value => value + 1)), [channel])
  useInput((input: string, key: Record<string, boolean | undefined>) => {
    if (captured.handler !== null) captured.last = captured.handler(input, key)
    bump(value => value + 1)
  })
  return (
    <SidePanelRuntimeContext.Provider value={{ runtime, channel: channel as never }}>
      <PanelContext.Provider value={{ panelId: TASK_TIMELINE_PANEL_ID }}>
        <Box width={panelSize.width} height={panelSize.height}>
          <TaskTimelinePanel width={panelSize.width} height={panelSize.height} focused visible mode="split" />
        </Box>
      </PanelContext.Provider>
    </SidePanelRuntimeContext.Provider>
  )
}

class FakeStdout extends Writable {
  columns = COLS
  rows = ROWS
  isTTY = true
  constructor(readonly term: XTerm) { super() }
  override _write(chunk: unknown, _e: BufferEncoding, cb: () => void): void { this.term.write(String(chunk), cb) }
}
class FakeStderr extends Writable { isTTY = true; override _write(_c: unknown, _e: BufferEncoding, cb: () => void): void { cb() } }
class FakeStdin extends PassThrough { isTTY = true; setRawMode() { return this }; override ref() { return this }; override unref() { return this } }

async function mount(node: React.ReactNode, cols = COLS): Promise<{ lines: () => string[]; stdin: FakeStdin; unmount: () => Promise<void> }> {
  const term = new XTerm({ cols, rows: ROWS, scrollback: 0, allowProposedApi: true })
  const stdout = new FakeStdout(term)
  stdout.columns = cols
  const stdin = new FakeStdin()
  const app = await render(
    <AlternateScreen mouseTracking={true}>
      <ThemeProvider theme="dark">{node}</ThemeProvider>
    </AlternateScreen>,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      stderr: new FakeStderr() as unknown as NodeJS.WriteStream,
      exitOnCtrlC: false,
      patchConsole: false,
    },
  )
  return {
    lines: () => {
      const out: string[] = []
      for (let y = 0; y < ROWS; y += 1) out.push((term.buffer.active.getLine(y)?.translateToString(false) ?? '').replace(/\s+$/, ''))
      return out
    },
    stdin,
    unmount: async () => { await app.unmount(); term.dispose() },
  }
}

async function press(stdin: FakeStdin, sequence: string): Promise<void> {
  stdin.write(sequence)
  await sleep(25) // 固定窗:pacing 逐 tick 按键——同 tick 多次写入会合并成一条粘贴
}

function frame(label: string, lines: string[], width: number): void {
  const body = lines.map(line => line.slice(0, width)).join('\n').replace(/\n+$/, '')
  console.log(`----- ${label} -----\n${body}\n----- end -----`)
}

const has = (lines: string[], text: string): boolean => lines.some(line => line.includes(text))
const DOWN = '\x1b[B'

// Register the definition so the panel's key hint has a slot to land in.
const unregisterForHint = panelStore.register(TASK_TIMELINE_PANEL, 'builtin')
{
  const channel = makeChannel(view)
  panelSize = { width: 46, height: 22 }
  const A = await mount(<Harness channel={channel} />)
  try {
    check('panel@46: tree selector shows the active tree and its position', await settled(() => has(A.lines(), '◆ Ship the timeline panel') && has(A.lines(), '1/2')))
    let ls = A.lines()
    frame('panel @46 cols (tasks)', ls, 46)
    check('panel@46: weighted progress and done count', has(ls, '41% · 1/4 done'), ls[1] ?? '')
    check('panel@46: tabs with the report count', has(ls, 'Tasks · Reports 1'))
    check('panel@46: whole-plan row and task rows with status glyphs',
      has(ls, '›● Whole plan') && has(ls, '✓ Projection store') && has(ls, '● Side panel') && has(ls, '● Task tree view') && has(ls, '⊘ Reports view') && has(ls, '‖ Edit actions'))
    check('panel@46: a group shows its priority and percent', ls.some(line => line.includes('Side panel') && line.includes('P1 16%')))
    check('panel@46: a partial leaf shows its percent', ls.some(line => line.includes('Task tree view') && line.includes('33%')))
    check('panel@46: retired work is not listed', !has(ls, 'Dropped idea'))
    check('panel@46: nothing paints past the panel width', ls.every(line => stringWidth(line) <= 46), ls.find(line => stringWidth(line) > 46) ?? '')
    check('panel@46: input registered active', captured.enabled === true)
    check('panel@46: the panel advertises its keys', (panelStore.get(TASK_TIMELINE_PANEL_ID)?.hint ?? '').includes('p priority'))

    for (let i = 0; i < 3; i += 1) await press(A.stdin, DOWN)
    await press(A.stdin, '\r')
    check('details: Enter opens the focused task (note, details, inherited priority, discussion)', await settled(() => {
      const lines = A.lines()
      return has(lines, '› ') && has(lines, 'Latest: Rows render; details next') && has(lines, 'Rows, glyphs and the weighted bar')
        && has(lines, 'priority P1 (inherited)') && has(lines, 'You: Keep it keyboard-first') && has(lines, 'Agent: Done: arrows, Enter, Tab')
    }), A.lines().join('\n'))
    frame('panel @46 cols (focused task details)', A.lines(), 46)

    await press(A.stdin, 'p')
    check('priority: p opens the choice row', await settled(() => has(A.lines(), 'Priority: 0 urgent')))
    await press(A.stdin, '0')
    check('priority: 0 sets P0 on the focused task', await settled(() => channel.edits.length === 1)
      && JSON.stringify(channel.edits[0]) === JSON.stringify({ kind: 'priority', tree: TREE, task: 'panel-tree', priority: 'P0' }), JSON.stringify(channel.edits))
    check('priority: the outcome is notified', await settled(() => channel.notes.some(note => note.includes('"Task tree view" priority: P0'))), channel.notes.join(' | '))

    await press(A.stdin, ' ')
    check('control: Space on an active task asks for a pause', await settled(() => channel.edits.length === 2)
      && JSON.stringify(channel.edits[1]) === JSON.stringify({ kind: 'control', action: 'pause', tree: TREE, task: 'panel-tree' }), JSON.stringify(channel.edits[1]))
    await press(A.stdin, DOWN)
    await press(A.stdin, DOWN)
    await press(A.stdin, ' ')
    check('control: Space on a paused task asks to continue', await settled(() => channel.edits.length === 3)
      && JSON.stringify(channel.edits[2]) === JSON.stringify({ kind: 'control', action: 'resume', tree: TREE, task: 'actions' }), JSON.stringify(channel.edits[2]))

    await press(A.stdin, 'a')
    check('note: a opens the note editor for the focused task', await settled(() => has(A.lines(), 'Note → Edit actions')))
    await press(A.stdin, 'Is review done?')
    channel.respond = () => Promise.resolve({ ok: false, reason: 'failed', message: 'Too long' })
    await press(A.stdin, '\r')
    check('note: a note the service refuses keeps the editor, its target and its text',
      await settled(() => channel.edits.length === 4 && channel.notes.some(note => note.includes('Timeline edit failed: Too long')))
      && await settled(() => has(A.lines(), 'Note → Edit actions') && has(A.lines(), 'Is review done?')), A.lines().join('\n'))
    channel.respond = () => Promise.resolve({ ok: true, posted: true })
    await press(A.stdin, '\r')
    check('note: Enter sends the note to the focused task', await settled(() => channel.edits.length === 5)
      && JSON.stringify(channel.edits[4]) === JSON.stringify({ kind: 'annotate', target: { kind: 'task', tree: TREE, task: 'actions' }, text: 'Is review done?' }), JSON.stringify(channel.edits[4]))
    check('note: the editor closes once the note is saved', await settled(() => !has(A.lines(), 'Note → ')))

    await press(A.stdin, 'a')
    await settled(() => has(A.lines(), 'Note → Edit actions'))
    await press(A.stdin, 'x'.repeat(4001))
    await press(A.stdin, '\r')
    check('note: a note over the producer\'s 4000-character limit is refused locally, the editor stays',
      await settled(() => channel.notes.some(note => note.includes('the limit is 4000'))) && channel.edits.length === 5 && has(A.lines(), 'Note → Edit actions'),
      channel.notes.slice(-2).join(' | '))
    await press(A.stdin, '\x1b')
    await settled(() => !has(A.lines(), 'Note → '))

    // A session switch while a note is open: the note belongs to the old one.
    await press(A.stdin, 'a')
    await settled(() => has(A.lines(), 'Note → '))
    await press(A.stdin, 'stale note')
    channel.sessionId = 'sess-2'
    channel.version += 1
    for (const listener of [...listeners]) listener()
    check('session: a switch discards the open note', await settled(() => !has(A.lines(), 'Note → ') && !has(A.lines(), 'stale note')))
    await press(A.stdin, '\r')
    await sleep(60) // 固定窗:探针 换会话后 Enter 不得把旧会话的留言发出去
    check('session: Enter after the switch sends nothing', channel.edits.length === 5, JSON.stringify(channel.edits.slice(5)))
    await press(A.stdin, DOWN)
    await press(A.stdin, 'p')
    check('session: (precondition) a choice is open', await settled(() => has(A.lines(), 'Priority: 0 urgent')), A.lines().join('\n'))
    channel.sessionId = 'sess-3'
    channel.version += 1
    for (const listener of [...listeners]) listener()
    check('session: a switch discards an open choice too', await settled(() => !has(A.lines(), 'Priority: 0 urgent')))
    await press(A.stdin, '0')
    await sleep(60) // 固定窗:探针 换会话后选择键不得落到新会话
    check('session: the choice key after the switch sends nothing', channel.edits.length === 5)

    await press(A.stdin, 'd')
    check('remove: d asks for confirmation first', await settled(() => has(A.lines(), 'Press d again to remove')) && channel.edits.length === 5)
    await press(A.stdin, 'd')
    check('remove: the second d removes the tree', await settled(() => channel.edits.length === 6)
      && JSON.stringify(channel.edits[5]) === JSON.stringify({ kind: 'remove', tree: TREE }), JSON.stringify(channel.edits[5]))

    channel.respond = () => Promise.resolve({ ok: false, reason: 'unavailable' })
    await press(A.stdin, ' ')
    check('failure: an unavailable service is a notification', await settled(() => channel.notes.some(note => note.includes('No timeline service'))))
    channel.respond = () => Promise.reject(new Error('socket closed'))
    await press(A.stdin, ' ')
    check('failure: a thrown edit is a notification, the panel keeps rendering',
      await settled(() => channel.notes.some(note => note.includes('Timeline edit failed: socket closed'))) && has(A.lines(), 'Whole plan'))

    // An edit still in flight when the session switches belongs to the old
    // session: it must not hold this one's actions, and its late settle must
    // not clear the busy state of an edit this session started meanwhile.
    let releaseStale: (outcome: TimelineEditOutcome) => void = () => {}
    channel.respond = () => new Promise(resolve => { releaseStale = resolve })
    const beforeStale = channel.edits.length
    await press(A.stdin, ' ')
    check('session: (precondition) an edit is in flight', await settled(() => channel.edits.length === beforeStale + 1 && has(A.lines(), 'Sending…')))
    channel.sessionId = 'sess-4'
    channel.version += 1
    for (const listener of [...listeners]) listener()
    check('session: a switch releases the old session\'s in-flight edit', await settled(() => !has(A.lines(), 'Sending…')), A.lines().join('\n'))
    let releaseFresh: (outcome: TimelineEditOutcome) => void = () => {}
    channel.respond = () => new Promise(resolve => { releaseFresh = resolve })
    await press(A.stdin, ' ')
    check('session: the next session acts while the old edit is still in flight',
      await settled(() => channel.edits.length === beforeStale + 2 && has(A.lines(), 'Sending…')), JSON.stringify(channel.edits.slice(beforeStale)))
    const notesBeforeStale = channel.notes.length
    releaseStale({ ok: true, posted: true })
    await sleep(60) // 固定窗:探针 旧会话的迟到收尾不得清掉新会话进行中的编辑
    check('session: the old edit\'s late settle keeps the new edit busy', has(A.lines(), 'Sending…'), A.lines().join('\n'))
    check('session: the old edit\'s outcome is still told, marked as the previous session\'s',
      channel.notes.length === notesBeforeStale + 1 && (channel.notes.at(-1) ?? '').startsWith('Previous session: '), channel.notes.slice(notesBeforeStale).join(' | '))
    releaseFresh({ ok: true, posted: true })
    check('session: the new edit\'s own settle frees the panel', await settled(() => !has(A.lines(), 'Sending…')))
    channel.respond = () => Promise.resolve({ ok: true, posted: true })

    await press(A.stdin, '\t')
    check('reports: Tab shows the level group and the three summary groups', await settled(() => {
      const lines = A.lines()
      return has(lines, '── Level 0') && has(lines, 'Progress') && has(lines, '• Store and panel rows landed.')
        && has(lines, 'Open questions') && has(lines, '• Report grouping order?') && has(lines, 'Things you can do') && has(lines, '• Try /panel task-timeline.')
    }), A.lines().join('\n'))
    ls = A.lines()
    frame('panel @46 cols (reports)', ls, 46)
    check('reports: the hint follows the layer', (panelStore.get(TASK_TIMELINE_PANEL_ID)?.hint ?? '').includes('Tab tasks'))
    await press(A.stdin, '\t')
    await press(A.stdin, 't')
    check('trees: t switches to the next tree', await settled(() => has(A.lines(), '◇ Docs') && has(A.lines(), '2/2') && has(A.lines(), 'README rows')))
    await press(A.stdin, '\x1b')
    check('keys: Esc in the browse layer is left to the host', await settled(() => captured.last === false))

    channel.timeline = undefined
    channel.version += 1
    for (const listener of [...listeners]) listener()
    check('panel: a timeline that disappears renders the empty line, no crash', await settled(() => has(A.lines(), 'No task timeline in this session')))
  } finally {
    await A.unmount()
  }

  // The panel unmounts (the split collapses) with an edit in flight, then the
  // session switches: the late outcome is still the previous session's.
  {
    const channel = makeChannel(view)
    let release: (outcome: TimelineEditOutcome) => void = () => {}
    const U = await mount(<Harness channel={channel} />)
    try {
      await settled(() => has(U.lines(), 'Whole plan'))
      channel.respond = () => new Promise(resolve => { release = resolve })
      await press(U.stdin, ' ')
      check('unmounted: (precondition) an edit is in flight', await settled(() => channel.edits.length === 1))
    } finally {
      await U.unmount()
    }
    channel.sessionId = 'sess-after-unmount'
    channel.version += 1
    for (const listener of [...listeners]) listener()
    const before = channel.notes.length
    release({ ok: true, posted: true })
    check('unmounted: a late outcome after a switch is marked as the previous session\'s',
      await settled(() => channel.notes.length === before + 1) && (channel.notes.at(-1) ?? '').startsWith('Previous session: '),
      channel.notes.slice(before).join(' | '))
  }

  // Narrow column: everything truncates inside 30 cells.
  panelSize = { width: 30, height: 18 }
  const B = await mount(<Harness channel={makeChannel(view)} />)
  try {
    check('panel@30: renders', await settled(() => has(B.lines(), 'Whole plan')))
    const ls = B.lines()
    frame('panel @30 cols (tasks)', ls, 30)
    check('panel@30: nothing paints past the panel width', ls.every(line => stringWidth(line) <= 30), ls.find(line => stringWidth(line) > 30) ?? '')
    check('panel@30: long titles truncate on one line', has(ls, 'Ship the timeline') && has(ls, '41%'))
  } finally {
    await B.unmount()
  }

  // PgUp/PgDn read a focused item taller than the viewport before moving on
  // (no mouse): a 25-item report in a 15-row body.
  const items = Array.from({ length: 25 }, (_, index) => `item ${String(index + 1).padStart(2, '0')}`)
  const T0 = Date.UTC(2026, 0, 5, 9, 0, 0)
  const tall: TimelineView = {
    ...view,
    reports: [
      { id: 'report-tall', level: 0, start: T0 + 3_600_000, end: T0 + 4_500_000, source: 'model', summary: { progress: items, uncertainties: [], userActions: [] } },
      { id: 'report-short', level: 0, start: T0, end: T0 + 900_000, source: 'model', summary: { progress: ['short one'], uncertainties: [], userActions: [] } },
    ],
  }
  panelSize = { width: 46, height: 18 }
  const P = await mount(<Harness channel={makeChannel(tall)} />)
  const PGDN = '\x1b[6~'
  const PGUP = '\x1b[5~'
  const focusedReport = (lines: string[]): string => lines.find(line => /^ ›\d/u.test(line) || line.includes('›') && /\d\d:\d\d/u.test(line)) ?? ''
  try {
    await settled(() => has(P.lines(), 'Whole plan'))
    await press(P.stdin, '\t')
    check('paging: the tall report opens at its top', await settled(() => has(P.lines(), 'item 01') && !has(P.lines(), 'item 25')))
    const tallHeader = focusedReport(P.lines())
    await press(P.stdin, PGDN)
    check('paging: PgDn scrolls inside the focused tall report to its end',
      await settled(() => has(P.lines(), 'item 25') && !has(P.lines(), 'item 01')), P.lines().join('\n'))
    // Focus did not jump: the next report (whose block follows item 25) is not pulled into view.
    check('paging: focus stays on the tall report while it scrolls', !has(P.lines(), 'short one'), P.lines().join('\n'))
    await press(P.stdin, PGDN)
    check('paging: at its end PgDn moves focus to the next report',
      await settled(() => has(P.lines(), 'short one') && focusedReport(P.lines()) !== '' && focusedReport(P.lines()) !== tallHeader),
      P.lines().join('\n'))
    await press(P.stdin, PGUP)
    check('paging: PgUp goes back to the tall report from its top', await settled(() => has(P.lines(), 'item 01') && focusedReport(P.lines()) === tallHeader),
      P.lines().join('\n'))
    await press(P.stdin, PGDN)
    await press(P.stdin, PGUP)
    check('paging: PgUp scrolls back inside the tall report before leaving it',
      await settled(() => has(P.lines(), 'item 01') && focusedReport(P.lines()) === tallHeader), P.lines().join('\n'))
  } finally {
    await P.unmount()
  }
}
unregisterForHint()

// ── E2. the receipt card through the real tool-card renderer ──────────────
{
  const C = await mount(
    <AssistantToolUseMessage
      tool={{ callId: 'tl-1', name: 'timeline_tasks', argsText: '', status: 'ok', startedAt: 0, durationMs: 5, resultView: card } as never}
      marginTopOnTurn={false}
      verbose
    />,
    100,
  )
  try {
    const rendered = await settled(() => has(C.lines(), '◆ Ship the timeline panel'))
    const ls = C.lines()
    const summary = ls.find(line => line.includes('◆ Ship the timeline panel')) ?? ''
    check('card render: the summary sits on its own line', rendered && summary.includes('0% → 35%') && !summary.includes('Projection store'), summary)
    check('card render: each change is on its own line',
      ls.some(line => line.includes('✓ Projection store · 0% → 100%') && !line.includes('Task tree view'))
      && ls.some(line => line.includes('● Task tree view · 0% → 33%') && !line.includes('Projection store')), ls.filter(Boolean).join('\n'))
  } finally {
    await C.unmount()
  }
}

// ── G. registration lifecycle ────────────────────────────────────────────
{
  let setTimeline: (next: TimelineView | undefined) => void = () => undefined
  let setIds: (next: readonly string[]) => void = () => undefined
  function Registrar(): React.ReactNode {
    const [timeline, set] = React.useState<TimelineView | undefined>(undefined)
    const [ids, setEnabled] = React.useState<readonly string[]>([])
    setTimeline = set
    setIds = setEnabled
    useTaskTimelinePanel(timeline, ids)
    return null
  }
  const requests: string[] = []
  panelBridgeRequests.attach()
  const offBridge = panelBridgeRequests.subscribe(request => { requests.push(`${request.kind}:${request.id}`) })
  const R = await mount(<Registrar />)
  try {
    await settled(() => true)
    check('register: no timeline → no panel', panelStore.get(TASK_TIMELINE_PANEL_ID) === undefined)
    setTimeline({ trees: [], annotations: [], activeTreeId: null, reports: [], error: null })
    await sleep(60) // 固定窗:探针 空时间线不得注册
    check('register: an empty timeline (bundle on, nothing yet) → no panel', panelStore.get(TASK_TIMELINE_PANEL_ID) === undefined)
    setTimeline(view)
    check('register: the projection appears → the panel registers', await settled(() => panelStore.get(TASK_TIMELINE_PANEL_ID) !== undefined))
    const definition = panelStore.get(TASK_TIMELINE_PANEL_ID)?.definition
    check('register: one-cell icon, builtin, title key', definition?.icon !== undefined && stringWidth(definition.icon) === 1
      && definition.source === 'builtin' && definition.titleKey === 'panel-title-task-timeline')
    setTimeline(undefined)
    check('register: the projection leaves → the panel is disposed', await settled(() => panelStore.get(TASK_TIMELINE_PANEL_ID) === undefined))
    setTimeline(view)
    await settled(() => panelStore.get(TASK_TIMELINE_PANEL_ID) !== undefined)
    requestTaskTimelinePanelOpen()
    await sleep(60) // 固定窗:探针 面板未进启用集合前不得发打开请求
    check('open: a request waits while the panel is not enabled', requests.length === 0, requests.join(','))
    setIds([TASK_TIMELINE_PANEL_ID])
    check('open: it goes out through the panel bridge once enabled', await settled(() => requests.join(',') === `open:${TASK_TIMELINE_PANEL_ID}`), requests.join(','))
    setIds([])
    requestTaskTimelinePanelOpen(Date.now() - 60_000)
    setIds([TASK_TIMELINE_PANEL_ID])
    await sleep(60) // 固定窗:探针 过期请求不得打开
    check('open: an expired request is dropped', requests.length === 1, requests.join(','))
  } finally {
    offBridge()
    panelBridgeRequests.detach()
    await R.unmount()
  }
  check('register: unmounting the host disposes the panel', panelStore.get(TASK_TIMELINE_PANEL_ID) === undefined)
}

// ── H. footer strip ───────────────────────────────────────────────────────
for (const cols of [100, 40]) {
  const S = await mount(<Box width={cols}><TaskTimelineStrip timeline={view} /></Box>, cols)
  try {
    check(`strip@${cols}: one row with the tree and its progress`, await settled(() => has(S.lines(), '◷ ') && has(S.lines(), '41%')))
    const ls = S.lines().filter(line => line !== '')
    frame(`footer strip @${cols} cols`, ls, cols)
    check(`strip@${cols}: exactly one row, inside the width`, ls.length === 1 && stringWidth(ls[0]!) <= cols, ls.join(' / '))
    if (cols >= 100) check('strip@100: done count and the active leaf', has(ls, '1/4') && has(ls, '● Task tree view'), ls[0] ?? '')
  } finally {
    await S.unmount()
  }
}

// ── I. execution host ─────────────────────────────────────────────────────
check('exec host: narrowing', asExecutionHost({ id: 'ssh-1', cwd: '/srv/app' })?.id === 'ssh-1' && asExecutionHost(null) === undefined && asExecutionHost({ id: 1 }) === undefined)
{
  const base: Record<string, unknown> = {
    rows: [], notifications: [], notify() { return () => undefined }, status: 'idle', sessionTitle: '', sessionId: '', agentId: '', model: '', provider: 'custom',
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, mainCost: {}, subagentCost: [], cwd: '/', displayCwd: '/', working: false,
    spinnerMode: 'requesting', tpsSamples: [], mode: { id: 'default' }, statusBar: {}, backgroundJobs: [], subagents: [], version: 0,
    subscribe: () => () => undefined, executionHost: { id: 'ssh-1', cwd: '/srv/app' },
  }
  const I = await mount(
    <SidePanelRuntimeContext.Provider value={{ runtime: { registerInput: () => () => undefined, dispatchKey: () => false }, channel: base as never }}>
      <PanelContext.Provider value={{ panelId: 'info' }}>
        <Box width={40} height={24}><InfoPanel width={40} height={24} focused={false} visible mode="split" /></Box>
      </PanelContext.Provider>
    </SidePanelRuntimeContext.Provider>,
  )
  try {
    check('info: the exec host row shows the remote host and directory', await settled(() => I.lines().some(line => line.includes('Exec host') && line.includes('ssh-1:/srv/app'))))
  } finally {
    await I.unmount()
  }
}

// ── J. delivery of timeline messages ─────────────────────────────────────
{
  // J1: the generated-text entry itself. The composer, the IDE selection and
  // the staged "Send to Chat" contexts throw when touched: a timeline message
  // must neither read nor consume them.
  const owner = createChannelOwner()
  let decision: unknown
  let accept = true
  const submitted: { text: string; blocks: readonly { type: string; text?: string }[]; placement: string }[] = []
  const session = {
    status: 'idle',
    submit: async (input: { text: string; blocks: readonly { type: string; text?: string }[] }, placement: string) => {
      submitted.push({ text: input.text, blocks: input.blocks, placement })
      return accept ? { accepted: true } : { accepted: false, reason: 'backend refused' }
    },
  }
  const host = {
    logger: { warn: () => undefined },
    runtime: {},
    get: () => undefined,
    dispatchDecision: async () => decision,
    dispatchNotification: async () => undefined,
    installDecisionGuard: () => undefined,
    markDecisionDispatchTopology: () => () => undefined,
    createUserMessage,
  }
  const untouchable = (what: string) => () => { throw new Error(`${what} must not be read`) }
  const composer = new Proxy({}, { get: (_target, prop) => untouchable(`composer.${String(prop)}`) })
  const notes: string[] = []
  const delivery = createInputDelivery(
    host as never, owner, { session } as never,
    () => ({ cwd: '/tmp/demo', workingDirectory: undefined, agentId: 'agent-1', agentBindingGeneration: 0 }),
    text => { notes.push(text); return () => undefined },
    () => undefined, () => undefined,
    composer as never, untouchable('selection') as never, () => undefined, undefined, undefined,
    untouchable('consumeAttachedContexts') as never,
  )
  const text = 'Timeline · Discussion\n\nPlan: Fix @src/a.ts [Image #1]'
  check('delivery: an admitted timeline message resolves true', await delivery.deliverGeneratedText(text, 'followup') === true, notes.join(' | '))
  check('delivery: …as plain text, no staged context, no @ attachment',
    submitted.length === 1 && submitted[0]!.blocks.length === 1 && submitted[0]!.blocks[0]!.text === text && submitted[0]!.placement === 'followup',
    JSON.stringify(submitted[0]))
  check('delivery: …and no stale-placeholder warning for a bracket in a plan title', !notes.some(note => note.includes('Image #1')), notes.join(' | '))
  decision = { cancel: true, reason: 'input plugin said no' }
  check('delivery: a tui/input cancel resolves false and submits nothing',
    await delivery.deliverGeneratedText('cancel me', 'steer') === false && submitted.length === 1 && notes.includes('input plugin said no'))
  decision = { handled: true }
  check('delivery: a handled line resolves false', await delivery.deliverGeneratedText('handled', 'followup') === false && submitted.length === 1)
  decision = undefined
  accept = false
  check('delivery: a backend refusal resolves false', await delivery.deliverGeneratedText('refused', 'followup') === false && submitted.length === 2
    && notes.includes('backend refused'))
  owner.dispose()
}
{
  // J2: through a real channel. A staged "Send to Chat" context stays for the
  // user's own next submit and never rides along with a timeline message;
  // an admitted request is recorded accepted.
  const delivered: { content: readonly { type: string; text?: string }[] }[] = []
  const agent = {
    id: 'agent-a', status: 'idle', options: {},
    ctx: { on: () => () => undefined },
    session: { id: 'sess-a', seq: 0, events: [], header: {} },
    followup(message: { content: readonly { type: string; text?: string }[] }) { delivered.push(message) },
    steer(message: { content: readonly { type: string; text?: string }[] }) { delivered.push(message) },
    inbox: { remove: () => true },
    cancel() {},
    whenIdle: () => Promise.resolve(),
  }
  const ctx = new Context()
  ctx.provide('agents', { get: () => undefined, create: () => Promise.reject(new Error('no new sessions here')) })
  const service = fakeService(controlReply(true))
  const source: TimelineSource = {
    timelineOf: () => undefined,
    subscribe: () => () => undefined,
    seed: () => undefined,
    edit: (sessionId, request, editHost) => runTimelineEdit(service, sessionId, request, editHost),
  }
  const channel = createChannel(ctx, agent as never, { model: 'm0', cwd: '/tmp/demo', provider: 'p0', activity: false, timeline: source } as never)
  try {
    channel.attachContext({ source: 'panel', sourceId: 'job-142', title: 'Job #142', content: 'boom' })
    const outcome = await channel.editTimeline({ kind: 'annotate', target: { kind: 'tree', tree: TREE }, text: 'Status?' })
    check('channel: an admitted note is posted', outcome.ok && outcome.posted, JSON.stringify(outcome))
    check('channel: the timeline message carries none of the staged context',
      await settled(() => delivered.length === 1) && delivered[0]!.content.length === 1 && (delivered[0]!.content[0]!.text ?? '').startsWith('Timeline · Discussion'),
      JSON.stringify(delivered[0]?.content))
    check('channel: the staged context is still staged afterwards', channel.attachedContexts.length === 1)
    channel.submit('my own message')
    check('channel: the next chat submit carries the staged context',
      await settled(() => delivered.length === 2) && delivered[1]!.content.length === 2 && (delivered[1]!.content[1]!.text ?? '').includes('title="Job #142"'),
      JSON.stringify(delivered[1]?.content))
    const control = await channel.editTimeline({ kind: 'control', action: 'pause', tree: TREE })
    const deliveryCall = service.calls.find(call => call.action === 'delivery')
    check('channel: an admitted request is recorded accepted and posted',
      control.ok && control.posted && deliveryCall?.delivery === 'accepted', JSON.stringify(service.calls))
  } finally {
    channel.releaseContributions()
  }
}

// ── K. real side-panel key dispatch: paste into the open note ─────────────
{
  const channel = makeChannel(view)
  function PanelFixture(): React.ReactNode {
    const size = useTerminalSize()
    const sp = useSidePanel({ columns: size.columns, fullscreen: true, editorOpen: false })
    React.useEffect(() => { sp.focusPanel() }, []) // eslint-disable-line react-hooks/exhaustive-deps
    const [, bump] = React.useState(0)
    React.useEffect(() => channel.subscribe(() => bump(value => value + 1)), [])
    useInput((input, key, event) => {
      if (key.wheelUp || key.wheelDown) return
      sp.handleKey(input, key as never, event)
    })
    const geo = sp.geometry
    return (
      <SidePanelLayout
        geometry={geo}
        focus={sp.focus}
        onActivateChat={sp.focusChat}
        onActivatePanel={sp.focusPanel}
        side={geo === null ? null : <SidePanelColumn width={geo.panel} controller={sp} channel={channel as never} />}
      >
        <Box flexGrow={1}><Text>chat-body</Text></Box>
      </SidePanelLayout>
    )
  }
  const unregister = panelStore.register(TASK_TIMELINE_PANEL, 'builtin')
  applySidePanelOpen(true)
  applySidePanelRatio(0.55)
  applySidePanelPanels(TASK_TIMELINE_PANEL_ID)
  let reads = 0
  setBtwClipboardReaderForTest(() => { reads += 1; return Promise.resolve({ kind: 'text', text: 'PASTED\nTEXT' }) })
  const R = await mount(<PanelFixture />, 140)
  try {
    check('dispatch: the panel mounts in the real side-panel column', await settled(() => has(R.lines(), 'Whole plan')), R.lines().join('\n'))
    await press(R.stdin, 'a')
    check('dispatch: a opens the note editor', await settled(() => has(R.lines(), 'Note → ')), R.lines().join('\n'))
    await press(R.stdin, 'Hello ')
    await press(R.stdin, '\x16') // Ctrl+V: the keymap's paste action
    check('dispatch: Ctrl+V pastes the clipboard into the note, flattened to one line',
      await settled(() => has(R.lines(), 'Hello PASTED TEXT')), R.lines().join('\n'))
    await press(R.stdin, '\r')
    check('dispatch: the pasted note is what gets sent',
      await settled(() => channel.edits.some(edit => edit.kind === 'annotate' && edit.text === 'Hello PASTED TEXT')), JSON.stringify(channel.edits))
    // A paste that lands after its edit closed writes nowhere.
    let release!: () => void
    setBtwClipboardReaderForTest(() => new Promise(resolve => { release = () => resolve({ kind: 'text', text: 'LATE' }) }))
    await press(R.stdin, 'a')
    await settled(() => has(R.lines(), 'Note → '))
    await press(R.stdin, '\x16')
    await press(R.stdin, '\x1b')
    await settled(() => !has(R.lines(), 'Note → '))
    await press(R.stdin, 'a')
    await settled(() => has(R.lines(), 'Note → '))
    release()
    await sleep(80) // 固定窗:探针 迟到的剪贴板结果不得写进新打开的留言
    check('dispatch: a late clipboard read never writes into a later edit', !has(R.lines(), 'LATE') && reads === 1, R.lines().join('\n'))
  } finally {
    setBtwClipboardReaderForTest(undefined)
    await R.unmount()
    unregister()
  }
}

if (failed > 0) {
  console.error('FAILED: ' + failed + ' check(s) (passed ' + passed + ').')
  process.exit(1)
}
console.log('OK: task timeline all checks passed (' + passed + ').')
process.exit(0)
