/** Register built-in panels in the shared panel store. */
import React from 'react'
import { t } from '../../i18n.js'
import { GoalTodoPanel, type GoalTodoPanelScrollHandle } from '../GoalTodoPanel.js'
import { JobsPanel } from '../JobsPanel.js'
import { SubagentDashboard } from '../SubagentDashboard.js'
import { SubagentDetailScene } from '../SubagentDetailScene.js'
import { CompanionPanel } from './companion/CompanionPanel.js'
import { InfoPanel } from './InfoPanel.js'
import { TrajectoryPanel } from './TrajectoryPanel.js'
import { WorkspacePanel } from './WorkspacePanel.js'
import { BtwPanelAdapter } from './btw/BtwPanelAdapter.js'
import { PluginsPanel } from './plugins/PluginsPanel.js'
import { panelStore } from './PanelStore.js'
import { useSidePanelChannel } from './SidePanelRuntimeContext.js'
import { usePanelInput } from './usePanelInput.js'
import { jobsFocusStore } from './jobsFocusStore.js'
import { agentViewStore } from './agentViewStore.js'
import { subagentFailureRead, subagentFailureScope, useUnreadSubagentFailures } from './subagentFailureRead.js'
import { agentComposeTargetOf, type AgentComposeTarget } from '../messages/agentTeam.js'
import type { SubagentTokenRequestScope } from '../../adapter/ports/channel-view.js'
import type { PanelProps } from './types.js'

/** todo：GoalTodoPanel 的 panel variant（同一份 store，不重写业务）。 */
function TodoPanelAdapter({ width, height, focused, visible }: PanelProps): React.ReactNode {
  const channel = useSidePanelChannel()
  // 折叠态是面板内局部 state（默认展开）——不接 Chat 的 ctrl/cmd+q 热键
  // 状态，两个形态各自独立。头部行点击与键盘（Enter/空格）走同一 toggle：
  // 修复前头部行 onClick 没接（GoalTodoPanel 的 onToggle 未传），
  // 侧栏里点折叠头是死控件。
  const [collapsed, setCollapsed] = React.useState(false)
  const scrollRef = React.useRef<GoalTodoPanelScrollHandle | null>(null)
  const toggleCollapsed = React.useCallback(() => setCollapsed(previous => !previous), [])
  // v2.1 分发：活动面板先吃键。↑/↓ 滚动（内容超出时逐行），Enter/Space
  // 折叠；Esc / Ctrl / Meta 返回 false，宿主回退与聊天全局键照旧。
  usePanelInput((input, key) => {
    if (key.ctrl || key.meta || key.escape) return false
    if (key.upArrow === true) {
      scrollRef.current?.scrollBy(-1)
      return true
    }
    if (key.downArrow === true) {
      scrollRef.current?.scrollBy(1)
      return true
    }
    if (key.return_ !== true && input !== ' ') return false
    toggleCollapsed()
    return true
  }, { active: focused && visible })
  // 行模型由组件按真实折行数（目标/状态/blocked/折叠头/todo）构建，宿主
  // 不再猜预算；wrapWidth 仍是 todo 的折行宽。
  return (
    <GoalTodoPanel
      channel={channel}
      variant="panel"
      visible={visible}
      collapsed={collapsed}
      onToggle={toggleCollapsed}
      width={width}
      height={height}
      scrollRef={scrollRef}
      // 折行宽 = 面板宽 − 左右 padding 2 − 树形前缀 3 − 状态 glyph 2，
      // 再留 1 格余量防 ink 二次折行（长行溢出超过约束会把同行定宽列挤折）。
      wrapWidth={Math.max(10, width - 8)}
    />
  )
}

/**
 * jobs：JobsPanel 的 panel variant（同一份 roster/kill 语义，布局与
 * 键盘按侧栏契约重排）。badge 派生：running>0 → info；面板不可见
 * 期间新出现的 failed → error（unread 计数）；两者皆无 → 清空。
 * 面板可见时把当前 failed 集合记为已读并清 badge（running 仍亮点）。
 */
function JobsPanelAdapter({ focused, visible }: PanelProps): React.ReactNode {
  const channel = useSidePanelChannel()
  const jobs = channel.backgroundJobs
  const version = channel.version
  const focusRequest = React.useSyncExternalStore(jobsFocusStore.subscribe, jobsFocusStore.get)
  // A backend whose job output is read on demand keeps the focused job's
  // tail fresh while this panel shows it (the same seam the full-screen
  // panel and the transcript cards use); one identity per capability.
  const jobControlRef = React.useRef(channel.jobControl)
  jobControlRef.current = channel.jobControl
  const outputWatchable = typeof channel.jobControl?.watchOutput === 'function'
  const watchOutput = React.useMemo(
    () => outputWatchable ? (id: string) => jobControlRef.current?.watchOutput?.(id) ?? (() => undefined) : undefined,
    [outputWatchable],
  )
  // 已读基线：上次 visible=true 时见过的 failed id 集合。
  const seenFailedRef = React.useRef<ReadonlySet<string>>(new Set())
  React.useEffect(() => {
    const running = jobs.filter(job => job.status === 'running' || job.status === 'stopping').length
    const failedIds = new Set(jobs.filter(job => job.status === 'failed').map(job => job.id))
    if (visible) {
      seenFailedRef.current = failedIds
      panelStore.setBadge('jobs', running > 0 ? { level: 'info', unread: 0 } : null)
      return
    }
    let unread = 0
    for (const id of failedIds) if (!seenFailedRef.current.has(id)) unread += 1
    panelStore.setBadge(
      'jobs',
      unread > 0 ? { level: 'error', unread } : running > 0 ? { level: 'info', unread: 0 } : null,
    )
    // eslint-disable-next-line react-hooks/exhaustive-deps -- badge derives from the channel version bump
  }, [version, visible])
  return (
    <JobsPanel
      jobs={jobs}
      variant="panel"
      focused={focused}
      visible={visible}
      focusRequest={focusRequest}
      onWatchOutput={watchOutput}
      onKill={(id: string) => {
        // Stub channels (verify harnesses) have no jobControl — surface
        // the same failure toast as a refused kill instead of throwing.
        if (channel.jobControl?.kill(id) !== true) {
          channel.notify(t('jobs-kill-failed', { id }), { color: 'error' })
        }
      }}
      onSendToChat={(job) => {
        // Attach a localized job summary as the next message context.
        if (typeof channel.attachContext !== 'function') return
        const lines = job.outputLines ?? []
        const statusLabel = {
          running: t('jobs-status-running'),
          stopping: t('jobs-status-stopping'),
          completed: t('jobs-status-completed'),
          failed: t('jobs-status-failed'),
          killed: t('jobs-status-killed'),
        }[job.status]
        const command = job.command !== undefined && job.command !== '' ? job.command : job.label
        const summary = [
          t('jobs-panel-context-heading', { id: job.id, status: statusLabel }),
          t('jobs-panel-context-command', { command }),
          lines.length > 0
            ? t('jobs-panel-context-output', { n: Math.min(10, lines.length) }) + '\n' + lines.slice(-10).map(line => line.text).join('\n')
            : t('jobs-panel-context-no-output'),
        ].join('\n')
        channel.attachContext({ source: 'panel', sourceId: job.id, title: t('jobs-panel-context-title', { id: job.id }), content: summary })
        channel.notify(t('panel-sent-to-chat', { title: job.id }), { color: 'success' })
      }}
    />
  )
}

/** agents 面板的二级路由：dashboard ↔ detail。 */
type AgentsRoute = 'dashboard' | { readonly detail: string }

/** 主屏 Agent View 盖过 Chat 时整棵主树（含本面板）会卸载；重挂载时从这里
 *  恢复最后的路由。 */
let lastAgentsRoute: AgentsRoute = 'dashboard'

/**
 * agents: the dashboard and detail scene share the panel's agent roster and
 * message control. The route stays mounted while another panel is active. Badges
 * reflect running agents and unseen failures.
 */
function AgentsPanelAdapter({ focused, visible }: PanelProps): React.ReactNode {
  const channel = useSidePanelChannel()
  const subagents = channel.subagents
  const unreadFailures = useUnreadSubagentFailures(channel)
  const failureScope = subagentFailureScope(channel)
  const version = channel.version
  const [route, setRoute] = React.useState<AgentsRoute>(lastAgentsRoute)
  React.useEffect(() => { lastAgentsRoute = route }, [route])
  // subagentControl.message 缺失 = 没有 composer 和消息流。可选链是给没有
  // subagentControl 的桩 channel（回归夹具）用的。
  const messageControl = channel.subagentControl?.message
  // 历史行（本进程没跑过的子代理）的 token 读数只在视图打开时按需回填：
  // 卡片挂载请求累计，详情打开请求累计 + 最近一次（DESIGN D4/D5）。卡片的
  // 回调不带 scope，这里缺省按累计处理——否则会落到 projection 的 'all'，
  // 侧栏每张可见历史卡都多读一次日志尾部，违背「last 只在详情读」。
  const requestTokens = (id: string, scope?: SubagentTokenRequestScope): void => {
    channel.subagentControl?.requestTokens?.(id, scope ?? 'cumulative')
  }
  const detailAgentId = typeof route === 'object' ? route.detail : null
  const detailMessages = detailAgentId !== null && messageControl !== undefined
    ? messageControl.messages().filter(m => m.from === detailAgentId || m.to === detailAgentId)
    : []
  const detailTarget: AgentComposeTarget | undefined = React.useMemo(() => {
    if (detailAgentId === null) return undefined
    const labels = new Map(subagents.map(s => [s.agentId, s.description]))
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- roster may lag the route
    return labels.has(detailAgentId) ? agentComposeTargetOf(detailAgentId, labels) : undefined
  }, [detailAgentId, subagents])
  const detailCompose = detailTarget !== undefined && messageControl !== undefined
    ? { control: messageControl, target: detailTarget }
    : undefined
  // Team-only provisioning failures retain their dashboard acknowledgement.
  const seenTeamFailures = React.useRef<ReadonlySet<string>>(new Set())
  React.useEffect(() => {
    const running = subagents.filter(s => s.status === 'running' || s.status === 'starting').length
    const agentIds = new Set(subagents.map(agent => agent.agentId))
    const teamFailures = new Set((channel.team?.members ?? [])
      .filter(member => member.phase === 'failed' && !agentIds.has(member.id)).map(member => member.id))
    if (visible) {
      // The visible dashboard acknowledges every failed child (the pre-existing
      // badge contract); the detail view additionally acknowledges one target.
      seenTeamFailures.current = teamFailures
      for (const agent of subagents) if (agent.status === 'failed') subagentFailureRead.acknowledge(failureScope, agent)
      panelStore.setBadge('agents', running > 0 ? { level: 'info', unread: 0 } : null)
      return
    }
    const unread = new Set(unreadFailures)
    for (const id of teamFailures) if (!seenTeamFailures.current.has(id)) unread.add(id)
    panelStore.setBadge('agents', unread.size > 0 ? { level: 'error', unread: unread.size }
      : running > 0 ? { level: 'info', unread: 0 } : null)
  }, [version, visible, unreadFailures])

  // 行暂时不在名册里（会话切换 / replay 尚未回填）时退回 dashboard，但不清
  // 路由：行回来后用户原来看的那一页还在——这正是 enabled 挂载策略要保的
  // 状态。
  const detail = typeof route === 'object'
    ? subagents.find(s => s.agentId === route.detail)
    : undefined
  if (typeof route === 'object' && detail !== undefined) {
    return (
      <SubagentDetailScene
        subagent={detail}
        onFailureRead={agent => subagentFailureRead.acknowledge(failureScope, agent)}
        variant="panel"
        focused={focused}
        visible={visible}
        onBack={() => setRoute('dashboard')}
        onInterrupt={(id: string) => channel.subagentControl?.interrupt(id)}
        onRequestTokens={requestTokens}
        {...(channel.subagentControl?.history === undefined ? {} : { loadTranscript: channel.subagentControl.history })}
        onOpenView={() => agentViewStore.request(detail.agentId, 'agent-detail', true)}
        messages={detailMessages}
        {...(detailCompose === undefined ? {} : { compose: detailCompose })}
      />
    )
  }
  return (
    <SubagentDashboard
      subagents={subagents}
      team={channel.team}
      sessionId={channel.sessionId}
      variant="panel"
      focused={focused}
      visible={visible}
      onSelect={(id: string) => setRoute({ detail: id })}
      onOpenView={(id: string) => agentViewStore.request(id, 'agents-dashboard', true)}
      onRequestTokens={requestTokens}
      messages={messageControl?.messages()}
    />
  )
}

let registered = false

/** 幂等：重复调用（夹具多次挂载）不再注册。 */
export function registerBuiltinPanels(): void {
  if (registered) return
  registered = true
  panelStore.register({
    id: 'todo',
    titleKey: 'panel-title-todo',
    icon: '≡',
    order: 10,
    source: 'builtin',
    mountPolicy: 'enabled',
    defaultEnabled: true,
    component: TodoPanelAdapter,
  }, 'builtin')
  panelStore.register({
    id: 'jobs',
    titleKey: 'panel-title-jobs',
    icon: '▸',
    order: 20,
    source: 'builtin',
    mountPolicy: 'enabled',
    defaultEnabled: true,
    minColumns: 28,
    // 整屏对应物 = /jobs 的整屏 JobsPanel；PanelBar 右端因此有 ⤢ 全屏按钮。
    capabilities: { scroll: true, sendToChat: true, fullscreen: true },
    component: JobsPanelAdapter,
  }, 'builtin')
  panelStore.register({
    id: 'agents',
    titleKey: 'panel-title-agents',
    icon: '◆',
    order: 30,
    source: 'builtin',
    mountPolicy: 'enabled',
    defaultEnabled: true,
    // 整屏对应物 = Ctrl+A 的 SubagentDashboard。
    capabilities: { scroll: true, fullscreen: true },
    component: AgentsPanelAdapter,
  }, 'builtin')
  panelStore.register({
    id: 'info',
    titleKey: 'panel-title-info',
    icon: 'ⓘ',
    order: 15,
    source: 'builtin',
    mountPolicy: 'enabled',
    defaultEnabled: true,
    minColumns: 24,
    capabilities: { scroll: true },
    component: InfoPanel,
  }, 'builtin')
  panelStore.register({
    id: 'trajectory',
    titleKey: 'panel-title-trajectory',
    icon: '∿',
    order: 25,
    source: 'builtin',
    mountPolicy: 'enabled',
    defaultEnabled: true,
    minColumns: 28,
    // 整屏对应物 = Ctrl+T / /trace 的 TrajectoryScene（分屏时那两者也走本面板）。
    capabilities: { scroll: true, fullscreen: true },
    component: TrajectoryPanel,
  }, 'builtin')
  panelStore.register({
    id: 'workspace',
    titleKey: 'panel-title-workspace',
    icon: '⌗',
    order: 35,
    source: 'builtin',
    mountPolicy: 'enabled',
    defaultEnabled: true,
    minColumns: 28,
    // 整屏对应物 = /home 的工作区主页（分屏时 /home 也走本面板）。
    capabilities: { scroll: true, fullscreen: true },
    component: WorkspacePanel,
  }, 'builtin')
  panelStore.register({
    id: 'btw',
    titleKey: 'panel-title-btw',
    icon: '?',
    order: 22,
    source: 'builtin',
    mountPolicy: 'enabled',
    defaultEnabled: true,
    minColumns: 28,
    // 整屏对应物 = ⤢ 的 BtwThreadScene（Esc 返回侧栏，不清 thread/draft）。
    capabilities: { scroll: true, sendToChat: true, fullscreen: true },
    component: BtwPanelAdapter,
  }, 'builtin')
  panelStore.register({
    id: 'companion',
    titleKey: 'panel-title-companion',
    icon: '♥',
    order: 40,
    source: 'builtin',
    mountPolicy: 'enabled',
    defaultEnabled: true,
    component: CompanionPanel,
  }, 'builtin')
  panelStore.register({
    id: 'plugins',
    titleKey: 'panel-title-plugins',
    icon: '⚙',
    order: 38,
    source: 'builtin',
    mountPolicy: 'active',
    defaultEnabled: true,
    minColumns: 28,
    capabilities: { scroll: true },
    component: PluginsPanel,
  }, 'builtin')
}
