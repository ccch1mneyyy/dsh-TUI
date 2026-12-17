/**
 * 任务时间线面板的生命周期：只在本会话的 `timeline` 投影有内容（树、报告或
 * 报告失败）时注册进 PanelStore，投影消失（插件关闭、换到没有时间线的会话）
 * 即撤下——与其他内置面板不同，它不常驻。分栏不可用（窄屏 / inline）时由
 * Chat 底部的一行进度条代替（与 GoalTodoPanel 的底栏回退同款）。
 *
 * `/timeline` 成功后要打开面板，但此刻面板可能还没注册（投影的变更帧与命令
 * 结果同一拍到达，注册在下一次渲染）：请求先记在这里，面板进入启用集合后再经
 * panel bridge 打开；过期的请求作废，免得很久以后突然抢焦点。
 */
import React from 'react'
import { Box, Text } from '../../../ui.js'
import type { TimelineView } from '../../../adapter/ports/channel-view.js'
import {
  flattenTimeline,
  formatTimelinePercent,
  measureTimeline,
  orderedTrees,
  timelineCounts,
  timelineHasContent,
  TIMELINE_STATUS_GLYPH,
} from '../../../channel/timeline.js'
import { cleanRenderText } from '../../../channel/sanitize.js'
import { panelBridgeRequests } from '../panelBridge.js'
import { panelStore } from '../PanelStore.js'
import type { PanelDefinition } from '../types.js'
import { rootParts, TASK_TIMELINE_PANEL_ID, TaskTimelinePanel, TimelineProgressBar } from './TaskTimelinePanel.js'

export { TASK_TIMELINE_PANEL_ID } from './TaskTimelinePanel.js'

/** 打开请求的有效期：超过就不再为它抢焦点。 */
const OPEN_REQUEST_TTL_MS = 10_000

export const TASK_TIMELINE_PANEL: PanelDefinition = {
  id: TASK_TIMELINE_PANEL_ID,
  titleKey: 'panel-title-task-timeline',
  icon: '◷',
  // 紧跟待办（它在本会话里取代待办）。
  order: 12,
  source: 'builtin',
  mountPolicy: 'enabled',
  minColumns: 28,
  capabilities: { scroll: true },
  component: TaskTimelinePanel,
}

let openRequest: { readonly nonce: number; readonly at: number } = { nonce: 0, at: 0 }
const openListeners = new Set<() => void>()

/** `/timeline` 成功后调用：面板一进入启用集合就经 panel bridge 打开。 */
export function requestTaskTimelinePanelOpen(now = Date.now()): void {
  openRequest = { nonce: openRequest.nonce + 1, at: now }
  for (const listener of [...openListeners]) listener()
}

function subscribeOpen(listener: () => void): () => void {
  openListeners.add(listener)
  return () => { openListeners.delete(listener) }
}

function readOpen(): { readonly nonce: number; readonly at: number } {
  return openRequest
}

/**
 * Chat 侧挂一次：按投影有无注册/撤下面板，并兑现待打开请求。
 * @param timeline - 当前会话的时间线（`channel.timeline`）。
 * @param enabledPanelIds - 侧栏控制器的启用集合。
 */
export function useTaskTimelinePanel(timeline: TimelineView | undefined, enabledPanelIds: readonly string[]): void {
  const present = timelineHasContent(timeline)
  React.useEffect(() => {
    if (!present || panelStore.get(TASK_TIMELINE_PANEL_ID) !== undefined) return undefined
    return panelStore.register(TASK_TIMELINE_PANEL, 'builtin')
  }, [present])
  const request = React.useSyncExternalStore(subscribeOpen, readOpen)
  const handled = React.useRef(request.nonce)
  const enabled = enabledPanelIds.includes(TASK_TIMELINE_PANEL_ID)
  React.useEffect(() => {
    if (request.nonce === handled.current || !enabled) return
    handled.current = request.nonce
    if (Date.now() - request.at > OPEN_REQUEST_TTL_MS) return
    panelBridgeRequests.request('open', TASK_TIMELINE_PANEL_ID)
  }, [request, enabled])
}

/**
 * 分栏不可用时的底部一行：当前（智能体正在用的）树、分段进度、完成数与
 * 进行中的叶任务。没有树时不渲染。
 */
export function TaskTimelineStrip({ timeline, barWidth = 10 }: { readonly timeline: TimelineView; readonly barWidth?: number }): React.ReactNode {
  const tree = orderedTrees(timeline)[0]
  if (tree === undefined) return null
  const root = measureTimeline(tree.tasks, true).get(null)
  const counts = timelineCounts(tree.tasks)
  const current = flattenTimeline(tree.tasks).find(row => !row.group && row.task.status === 'active')
  return (
    <Box flexDirection="row" height={1} flexShrink={0} overflow="hidden">
      <Box flexShrink={0}><Text color="accent">{'◷ '}</Text></Box>
      <Box flexShrink={1} minWidth={4}>
        <Text bold wrap="truncate-end">{cleanRenderText(tree.title, 60)}</Text>
      </Box>
      <Box flexShrink={0} marginLeft={1}>
        <TimelineProgressBar parts={rootParts(root)} width={barWidth} />
      </Box>
      <Box flexShrink={0}>
        <Text dimColor>{` ${formatTimelinePercent(root?.progress ?? 0)}`}{counts.leaves > 0 ? ` · ${counts.done}/${counts.leaves}` : ''}</Text>
      </Box>
      {current !== undefined && (
        <Box flexGrow={1} flexShrink={1} minWidth={0}>
          <Text wrap="truncate-end">
            <Text dimColor>{' · '}</Text>
            <Text color="accent">{TIMELINE_STATUS_GLYPH.active}</Text>
            {' '}{cleanRenderText(current.task.title, 120)}
          </Text>
        </Box>
      )}
    </Box>
  )
}
