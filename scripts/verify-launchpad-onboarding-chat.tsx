/**
 * verify-launchpad-onboarding-chat — launchpad and onboarding flows through Chat.
 *
 * Covers overlays, draft submission, onboarding persistence, model/effort/preset/
 * permission selection, command completion, recovery mounting and image paste.
 *
 *   A. `/setup` 打开向导：落地页里敲 `/setup` 回车 → 向导盖在落地页之上；
 *      Esc 跳过**回到落地页**（第七版：不再收掉落地页落到对话页）。
 *   B. 提交首句的落点：提交一句 → 落在对话页、草稿就在输入框里、会话浏览器
 *      不再盖着（第七版起 boot 不预开浏览器，落地页是第一屏）。
 *   C. 会开整屏界面的快捷入口盖在落地页之上，Esc 回落地页。
 *   NL. Shift/Option+Enter：带着未发送草稿进入聊天页，在光标处换行，保留图片；
 *      同批的 Ctrl+C 按"已交接的草稿"清空，不按空输入退出；换屏那一刻插件
 *      对话框已 pending 时，同批按键等输入解除暂停后再重放，不丢文字。
 *   D. 覆盖层动作（模型 / 主题 / 语言）不收落地页。
 *   E. 记账：向导里 Esc（跳过）**不写** onboarding.json；→→→Enter 走完才写。
 *   F. 最小模式：落地页整体不存在（launchpadVisible 真的接在渲染链上）。
 *   G. 首启 Tips 行（launchpad-first-run，首启专用文案）不再 stale：完成引导后
 *      它立刻换回平时的 launchpad-tip（跳过则保留首启那句，因为没记账）。
 *   H. 向导招式卡的"试一下"：会开整屏界面的命令同样先把向导收掉，不留滞留状态。
 *   R. AC-4 的**真集成面**：长名 preset 载荷 → 真 SGR motion 悬停到被截断的
 *      preset 段 → 卡片显示完整名 → 指针移开卡片消失。这一组钉的是 `Chat.tsx`
 *      落地页分支末尾那一行 `<TooltipLayer />`——删掉它 R1 必红（F-01 的守卫；
 *      verify-launchpad 的 S 组是孤立夹具自挂层，删 Chat 那一行那边照绿）。
 *   S. 启动自动展开侧栏：启动页 /resume、/home、/jobs 打开整屏，Esc 返回
 *      时输入框为空；选中会话后恢复侧栏路由与输入（fullscreen / inline / 窄屏）。
 *
 *
 * Run: node --import tsx/esm scripts/verify-launchpad-onboarding-chat.tsx
 */
process.env.FORCE_COLOR = '3'
process.env.DSH_TUI_THEME = 'dark'
process.env.DSH_TUI_LANG = 'zh'

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import type { ComposerImageRef, StagedImageInput } from '../adapter/ports/channel-view.js'
import type { PromptController } from '../src/components/PromptInput.js'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import React from 'react'
import fakeHome from './lib/fake-home.mjs' // 必须最先：DATA_DIR 在 import 时定死
import xterm from '@xterm/headless'
import { settle, settled, viewportLines } from './lib/term-test.mjs'
import { stringWidth } from '../src/ink/stringWidth.js'
const { Terminal: XTerm } = xterm

const [
  { render, Box, ThemeProvider, AlternateScreen },
  { Chat },
  { LOCAL_COMMANDS, completeCommands, completeSlashInput },
  { QuestionStore },
  { setMinimalUiMode },
  { readOnboardingPrefs },
  { isLandingLaunch },
  { noteBoundaryRecoveryRemount },
  { kernelEntriesOf },
  { listBackends },
  { applySidePanelOpen, applySidePanelPanels, getSidePanelOpen, getSidePanelPanels },
  { TuiDialogStore },
] = await Promise.all([
  import('../src/ui.js'),
  import('../src/screens/Chat.js'),
  import('../src/commands.js'),
  import('../src/dsh-adapter/questions.js'),
  import('../src/minimalUiMode.js'),
  import('../src/onboardingPrefs.js'),
  import('../src/dsh-adapter/plugin.js'),
  import('../src/ink/update-overflow-guard.js'),
  import('../src/components/kernelCatalog.js'),
  import('../src/dsh-adapter/backend-registry.js'),
  import('../src/tuiDisplayPrefs.js'),
  import('../src/dsh-adapter/dialogs.js'),
])

/** 内核目录：与真机组合根同源（`kernelEntriesOf(listBackends())`）——选择器那一屏
 *  与右下角铭牌的名字都来自它，headless 宿主也得喂，否则内核行整块不存在。 */
const KERNEL_ENTRIES = kernelEntriesOf(listBackends())

let failures = 0
let checks = 0
function check(name: string, ok: boolean, detail = ''): void {
  checks += 1
  if (ok) console.log(`ok   ${name}`)
  else {
    failures++
    console.error(`FAIL ${name}${detail === '' ? '' : `\n      ${detail}`}`)
  }
}

const COLS = 120
const ROWS = 36

class FakeStdout extends Writable {
  isTTY = true
  readonly frames: string[] = []
  constructor(private readonly terminal: InstanceType<typeof XTerm>) { super() }
  get columns() { return this.terminal.cols }
  get rows() { return this.terminal.rows }
  _write(chunk: unknown, _e: BufferEncoding, cb: () => void) {
    this.frames.push(String(chunk))
    this.terminal.write(String(chunk), cb)
  }
}
class FakeStderr extends Writable {
  isTTY = true
  _write(_c: unknown, _e: BufferEncoding, cb: () => void) { cb() }
}
class FakeStdin extends PassThrough {
  isTTY = true
  setRawMode() { return this }
  ref() { return this }
  unref() { return this }
}

/** 目标文本的终端列号（1 起，SGR 鼠标用；按显示宽度换算，CJK 双宽点得准）。 */
function findCell(term: InstanceType<typeof XTerm>, needle: string): { col: number; row: number } | null {
  const lines = viewportLines(term)
  for (let row = 0; row < lines.length; row++) {
    const at = lines[row]!.indexOf(needle)
    if (at >= 0) return { col: stringWidth(lines[row]!.slice(0, at)) + 1, row: row + 1 }
  }
  return null
}

const plainText = (frames: readonly string[]) => frames.join('')
  .replace(/\x1b\[(\d+)C/g, (_m: string, n: string) => ' '.repeat(Number(n)))
  .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')
  .replace(/\x1b\][^\x07]*\x07/g, '')

/**
 * Chat reads only the channel surface needed to render these flows.
 * Mutable settings and subscriptions let picker changes redraw the screen.
 */
function makeChannel(over: Record<string, unknown> = {}) {
  // Texts for the assertions; the channel itself carries the contract's
  // items, which expire (the landing page shows the newest in its Tips row).
  const notifications: string[] = []
  const notificationItems: Array<{ id: number; text: string; timeoutMs: number }> = []
  let notificationId = 0
  const calls: string[] = []
  const listeners: Array<() => void> = []
  const channel: Record<string, unknown> = {
    version: 0,
    whaleIdle: false,
    whale: false,
    whaleGirl: false,
    // 大字快照匹配 █；固定字面，避免 daily 轮到 dot（▓/▒）时快照为空。
    splashFont: 'bold',
    rows: [],
    status: 'idle' as const,
    sessionTitle: 'probe',
    agentId: 'probe',
    model: 'deepseek-chat',
    provider: 'deepseek',
    // 配置 provider，使动作表显示正常入口而非 provider 设置入口。
    configuredProvider: 'deepseek',
    reasoningEffort: 'high',
    tokens: { input: 0, output: 0 },
    cwd: 'C:/code/demo-project',
    displayCwd: 'C:/code/demo-project',
    gitBranch: 'main',
    working: false,
    spinnerMode: 'requesting' as const,
    mode: { plan: false },
    responseChars: 0,
    activeToolCount: 0,
    turnStart: 0,
    lastUserText: '',
    pending: [],
    notifications: notificationItems,
    // plan / permission 由 dsh-base 注册为 external 命令（选择器打开的前提）。
    commandList: [...LOCAL_COMMANDS, { name: 'plan', external: true }, { name: 'permission', external: true }],
    // 能力事实（端口新增：AgentCapabilities）：桩 channel 必须实现，否则
    // Chat 的命令分支（/plan、/compact）读不到路由。与上面的 commandList
    // 同源：plan 由 registry 提供，compact 走 TUI 自己的事务。
    capabilities: () => ({
      compact: { route: 'local' },
      plan: { route: 'registry' },
      compaction: true,
      pruner: true,
      questionTool: true,
      skills: true,
    }),
    // 命令补全面板与 composer 共用 completeCommands 过滤器和命令表。
    commandCompletions: (input: string) => completeCommands(input, channel.commandList as never) as never,
    // 参数行的模式段显示 agent preset 名称。
    agentPreset: 'standard',
    listPresets: async () => [
      { id: 'standard', name: 'Standard', isDefault: true },
      { id: 'ptc', name: 'PTC', isDefault: false },
      { id: 'minimal', name: '极简', isDefault: false },
    ],
    switchPreset: async (id: string) => {
      channel.agentPreset = id
      calls.push('preset:' + id)
      bump()
      return true
    },
    contextSegments: { system: 0, prompt: 0, assistant: 0, thinking: 0, tools: 0 },
    subscribe(fn: () => void) { listeners.push(fn); return () => {} },
    submit(text: string) { calls.push('submit:' + text) },
    steer() {},
    cancel() {},
    clear() {},
    notify(text: string, options?: { timeoutMs?: number }) {
      notifications.push(text)
      const item = { id: notificationId++, text, timeoutMs: options?.timeoutMs ?? 4000 }
      notificationItems.push(item)
      bump()
      if (item.timeoutMs > 0) {
        setTimeout(() => {
          const index = notificationItems.indexOf(item)
          if (index !== -1) notificationItems.splice(index, 1)
          bump()
        }, item.timeoutMs).unref()
      }
      return () => undefined
    },
    listModels: () => Promise.resolve([
      { provider: 'deepseek', id: 'deepseek-chat', name: 'deepseek-chat' },
      { provider: 'deepseek', id: 'deepseek-reasoner', name: 'deepseek-reasoner' },
    ]),
    listProviders: () => Promise.resolve([{ id: 'deepseek', name: 'DeepSeek' }]),
    // ≥2 档 effort 才会开滑杆（1 档时 listEfforts 侧直接 notify 不开选择器）。
    listEfforts: () => Promise.resolve({
      efforts: [{ id: 'high', name: 'High' }, { id: 'max', name: 'Max' }],
      defaultEffort: 'high',
    }),
    listWorkspaces: () => Promise.resolve([]),
    // Settings 整屏只需要这三条接口；host
    // 给 undefined = 渲染「设置不可用」提示（真 channel 由 dsh-adapter 提供）。
    settingsHost: () => undefined,
    settingsSections: () => [],
    subscribeSettingsSections: () => () => {},
    describeCredential: () => Promise.resolve({ configured: true, source: 'env', writable: false }),
    balanceInfo: () => Promise.resolve({ ok: true, isAvailable: true, balances: [{ currency: 'CNY', total: 110 }] }),
    setEffort: async (id: string) => {
      channel.reasoningEffort = id
      calls.push('effort:' + id)
      bump()
      return true
    },
    switchModel: async (provider: string, id: string) => {
      channel.provider = provider
      channel.model = id
      calls.push('switch:' + provider + '/' + id)
      bump()
      return true
    },
    switchWorkspace: async () => true,
    listSessions: () => [],
    setResumeTarget: () => {},
    // 权限名册（runtime）：/permission 选择器的数据源；写路径走 external 命令。
    permissionCurrent: 'default',
    permissionPresets: () => ({
      availability: 'runtime',
      options: [
        { value: 'default', name: 'default' },
        { value: 'strict', name: 'strict' },
      ],
      current: { value: channel.permissionCurrent, name: channel.permissionCurrent, kind: 'preset' },
    }),
    runPermissionPreset: async (value: string) => {
      const clean = value.trim()
      if (clean === '') return false
      channel.permissionCurrent = clean
      calls.push('permission:' + clean)
      bump()
      return true
    },
    runExternalCommandOutcome: async (name: string, rawInput: string) => {
      if (name === 'plan') {
        channel.mode = { plan: rawInput.trim() !== 'off' }
        calls.push('plan:' + ((channel.mode as { plan: boolean }).plan ? 'on' : 'off'))
        bump()
        return { kind: 'success' as const, text: '', consumeDraft: true as const }
      }
      if (name === 'permission') {
        const clean = rawInput.trim() === '' ? 'default' : rawInput.trim()
        channel.permissionCurrent = clean
        calls.push('permission:' + clean)
        bump()
        return { kind: 'success' as const, text: '', consumeDraft: true as const }
      }
      return undefined
    },
    ...over,
  }
  function bump(): void {
    channel.version = (channel.version as number) + 1
    for (const fn of listeners) fn()
  }
  return { channel, notifications, calls, bump }
}

interface Flags {
  stdoutIsTTY?: boolean
  launchpadOnBoot?: boolean
  onboardingOnBoot?: boolean
  openHomeOnBoot?: boolean
  columns?: number
}

async function mountChat(flags: Flags, over: Record<string, unknown> = {}, chatProps: Record<string, unknown> = {}) {
  const columns = flags.columns ?? COLS
  const term = new XTerm({ cols: columns, rows: ROWS, scrollback: 0, allowProposedApi: true })
  const stdout = new FakeStdout(term)
  stdout.isTTY = flags.stdoutIsTTY ?? true
  const stdin = new FakeStdin()
  const { channel, notifications, calls, bump } = makeChannel(over)
  const node = (
    <ThemeProvider theme="dark">
      {/* 与真机同构：根是整屏尺寸（Chat 的每个整屏 early-return 都按整屏排版）。 */}
      <Box width={columns} height={ROWS} flexDirection="column">
        <Chat
          channel={channel as never}
          questionStore={new QuestionStore()}
          starPrompt={null}
          openHomeOnBoot={flags.openHomeOnBoot === true}
          launchpadOnBoot={flags.launchpadOnBoot === true}
          onboardingOnBoot={flags.onboardingOnBoot === true}
          // 内核目录与真机同源（P0 起由宿主注入，不再是全局闭集）：缺了它右下角
          // 铭牌与选择器一行的内核都不存在。
          kernelEntries={KERNEL_ENTRIES}
          // 其余宿主注入的缝（探测、切换等）：用例按需补，缺省与真机之外的
          // headless 宿主一致（没有这些能力时 Chat 只提示、不假装）。
          {...chatProps}
        />
      </Box>
    </ThemeProvider>
  )
  const instance = await render(
    chatProps.fullscreen === true ? <AlternateScreen mouseTracking>{node}</AlternateScreen> : node,
    { stdin: stdin as never, stdout: stdout as never, stderr: new FakeStderr() as never, exitOnCtrlC: false, patchConsole: false },
  )
  /** 当前屏幕（xterm 视口）。用视口而不是 painted 流的最后一帧：ink 会分块写，
   *  最后一帧往往只是碎片，断言会读到半个屏。 */
  const screen = () => viewportLines(term).join('\n')
  const send = async (data: string) => {
    const before = stdout.frames.length
    stdin.write(data)
    await settle(() => stdout.frames.length > before, { timeoutMs: 400 })
  }
  const type = async (text: string) => { for (const ch of text) await send(ch) }
  /** SGR 鼠标点击（列号按显示宽度换算，CJK 双宽才点得准）。 */
  const click = async (needle: string): Promise<void> => {
    await settled(() => {
      const cell = findCell(term, needle)
      return cell === null ? false : cell
    })
    const cell = findCell(term, needle)
    if (cell === null) throw new Error('click target not on screen: ' + needle)
    const before = stdout.frames.length
    stdin.write(`\u001b[<0;${cell.col};${cell.row}M\u001b[<0;${cell.col};${cell.row}m`)
    await settle(() => stdout.frames.length > before, { timeoutMs: 400 })
  }
  return { term, stdout, stdin, channel, notifications, calls, bump, screen, send, type, click, unmount: async () => { await instance.unmount() } }
}

const LAUNCHPAD_MARK = '说点什么，或输入 /' + ' 看命令…'
const WIZARD_MARK = '第 1 / 4 步'
/** 帮助盖屏的标记：HelpMenu 快捷键列头与命令区标题。 */
const HELP_MARK = '? 查看本帮助'
/** 最近使用标签标记 /model 浮层；模型名也会出现在启动页参数行。 */
const modelOpen = (screen: string): boolean =>
  screen.includes('最近使用')
const HELP_COMMANDS_MARK = '命令：'
/**
 * 参数行（值 + 双空格·双空格 分隔）里某段的终端坐标：浮层（选择器/滑杆）
 * 展开时屏上会出现同名词（模型列表里的当前模型、滑杆档位表里的 High……），
 * findCell 取首个命中会点进浮层。这里先定位含分隔符的参数行，再在该行内
 * 找目标值——点的一定是参数段本身。
 */
function findParamCell(term: InstanceType<typeof XTerm>, value: string): { col: number; row: number } | null {
  const lines = viewportLines(term)
  // 参数行在输入卡片**下方**，而盖屏浮层在卡片上方展开——取**最后一个**
  // 匹配行（选择器/滑杆自己的行也可能用 · 分隔，它们都在参数行上方）。
  for (let row = lines.length - 1; row >= 0; row--) {
    const line = lines[row]!
    if (!line.includes('  \u00b7  ')) continue
    const at = line.indexOf(value)
    if (at >= 0) return { col: stringWidth(line.slice(0, at)) + 1, row: row + 1 }
  }
  return null
}
/**
 * 先定位含 rowNeedle 的行，再在该行内找 needle（SGR 鼠标用）：帮助盖屏里有
 * 「? 查看本帮助」，整屏首中会点进浮层而不是入口行的「帮助」chip。
 */
function findCellInRow(term: InstanceType<typeof XTerm>, rowNeedle: string, needle: string): { col: number; row: number } | null {
  const lines = viewportLines(term)
  for (const line of lines) {
    if (!line.includes(rowNeedle)) continue
    const at = line.indexOf(needle)
    if (at >= 0) return { col: stringWidth(line.slice(0, at)) + 1, row: lines.indexOf(line) + 1 }
  }
  return null
}
/** 点击入口行的某个 chip（等它上屏后按行定位再点）。 */
async function clickChip(chat: { term: unknown; stdout: { frames: unknown[] }; stdin: { write: (d: string) => void } }, needle: string): Promise<void> {
  await settled(() => findCellInRow(chat.term as InstanceType<typeof XTerm>, '会话与工作区', needle) !== null)
  const cell = findCellInRow(chat.term as InstanceType<typeof XTerm>, '会话与工作区', needle)
  if (cell === null) throw new Error('chip not on entry row: ' + needle)
  const before = chat.stdout.frames.length
  chat.stdin.write('\u001b[<0;' + cell.col + ';' + cell.row + 'M\u001b[<0;' + cell.col + ';' + cell.row + 'm')
  await settle(() => chat.stdout.frames.length > before, { timeoutMs: 400 })
}
/** 启动页大字行（含 █ 的行）快照——「原样恢复」断言的比较基线。 */
const heroLines = (screen: string): string[] =>
  screen.split('\n').filter(l => l.includes('█')).map(l => l.replace(/\s+$/u, ''))
const heroIdentical = (before: readonly string[], after: readonly string[]): boolean =>
  before.length > 0 && after.length === before.length
  && before.every((l, i) => l === after[i])

// OSC status belongs to this rendered app's stream, which an embedder may
// supply independently of process.stdout.
{
  const ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY')
  const savedStatusFlag = process.env.DSH_TUI_PROGRAM_STATUS
  process.env.DSH_TUI_PROGRAM_STATUS = '1'
  try {
    for (const stdoutIsTTY of [true, false]) {
      Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: !stdoutIsTTY })
      const chat = await mountChat({ launchpadOnBoot: true, stdoutIsTTY })
      await settled(() => chat.screen().includes('说点什么'))
      check(`OSC 7501 follows app stdout TTY=${stdoutIsTTY} despite the opposite process stdout`,
        chat.stdout.frames.join('').includes('\x1b]7501;') === stdoutIsTTY)
      await chat.unmount()
    }
  } finally {
    if (ttyDescriptor === undefined) Reflect.deleteProperty(process.stdout, 'isTTY')
    else Object.defineProperty(process.stdout, 'isTTY', ttyDescriptor)
    if (savedStatusFlag === undefined) delete process.env.DSH_TUI_PROGRAM_STATUS
    else process.env.DSH_TUI_PROGRAM_STATUS = savedStatusFlag
  }
}

// Real Codex login -> interaction -> QuestionStore -> Chat -> OSC status.
{
  const [{ createCodexAuthCapability }, { createCodexAuth }, { createCodexHub }, { createFakeAppServer }, { attachInteraction }, { PermissionStore }] = await Promise.all([
    import('../src/backends/codex/auth/status.js'), import('../src/backends/codex/auth/external-tokens.js'),
    import('../src/backends/codex/rpc/hub.js'), import('./lib/codex-fake-app-server.js'),
    import('../src/channel/interaction.js'), import('../src/channel/permissions.js'),
  ])
  const savedStatusFlag = process.env.DSH_TUI_PROGRAM_STATUS
  process.env.DSH_TUI_PROGRAM_STATUS = '1'
  const questions = new QuestionStore()
  const fake = createFakeAppServer()
  fake.on('account/login/start', () => ({ type: 'chatgptDeviceCode', loginId: 'status-device', verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'ABCD-EFGH' }))
  fake.on('account/login/cancel', () => ({}))
  const hub = createCodexHub({ executable: '/fake/codex-status', args: ['app-server'], env: {}, cwd: '/TMP/project' }, { transportFactory: fake.transportFactory })
  const auth = createCodexAuthCapability(createCodexAuth({ hub, cwd: '/TMP/project', config: {} }), batch => interaction.apply(batch))
  const interaction = attachInteraction({ permissions: new PermissionStore(), questions, debug: () => undefined }, {
    sessionId: 'codex-status', capabilities: { questions: { respond: auth.respondQuestion, cancel: auth.cancelQuestion } },
  })
  const chat = await mountChat({}, {}, { questionStore: questions })
  const report = () => [...chat.stdout.frames.join('').matchAll(/\x1b\]7501;([^\x1b]*)\x1b\\/gu)].at(-1)?.[1] ?? ''
  let flow: Promise<void> | undefined
  try {
    for (const [method, index] of [['API key', 1], ['device code', 0]] as const) {
      flow = auth.capability.login()
      await settle(() => questions.getSnapshot() !== null)
      check(`OSC 7501 ${method} method selection is blocked/auth`,
        await settled(() => report().startsWith('state=blocked:kind=auth:')), report())
      questions.answerCurrent({ selected: [questions.getSnapshot()!.question.options![index]!.label] })
      await settle(() => method === 'API key' ? questions.getSnapshot()?.question.secret === true : questions.getSnapshot()?.question.link !== undefined)
      check(`OSC 7501 ${method} purpose survives the real interaction/store path`,
        questions.getSnapshot()?.question.purpose === 'auth' && report().startsWith('state=blocked:kind=auth:'), report())
      auth.withdrawAll()
      await flow
      await settle(() => !report().startsWith('state=blocked:'))
    }
    interaction.apply([{ type: 'question.request', request: { requestId: 'ordinary-question', questions: [{ header: 'Codex', question: 'Token?', options: [], secret: true }] } }])
    check('OSC 7501 an unmarked secret question remains blocked/question',
      await settled(() => report().startsWith('state=blocked:kind=question:')), report())
  } finally {
    auth.dispose()
    interaction.release()
    await flow
    await chat.unmount()
    await hub.close()
    if (savedStatusFlag === undefined) delete process.env.DSH_TUI_PROGRAM_STATUS
    else process.env.DSH_TUI_PROGRAM_STATUS = savedStatusFlag
  }
}

// ── A. /setup 打开向导 ─────────────────────────────────────────────────────
{
  const chat = await mountChat({ launchpadOnBoot: true })
  check('A1 普通启动落在落地页', await settled(() => chat.screen().includes('说点什么')))
  await chat.type('/setup')
  await chat.send('\r')
  check('A2 落地页里 /setup 打开向导（向导盖在落地页之上）',
    await settled(() => chat.screen().includes(WIZARD_MARK) && !chat.screen().includes('说点什么')),
    chat.screen().slice(0, 200))
  // Esc 跳过向导后回到落地页。
  // 已执行的 /setup 清空输入；向导关闭后仍回到落地页。
  await chat.send('\x1b')
  check('A2b 向导 Esc 跳过回到落地页（输入框为空）',
    await settled(() => chat.screen().includes(LAUNCHPAD_MARK) && !chat.screen().includes('⌘')
      && !chat.screen().includes(WIZARD_MARK)),
    chat.screen().slice(0, 200))
  await chat.unmount()
}

// ── B. 提交首句 ──
{
  const chat = await mountChat({ launchpadOnBoot: true, openHomeOnBoot: true })
  check('B1 落地页是第一屏（第七版：boot 不预开会话浏览器）',
    await settled(() => chat.screen().includes('说点什么') && !chat.screen().includes('新建会话')),)
  await chat.type('你好')
  await chat.send('\r')
  check('B2 提交后不再显示落地页', await settled(() => !chat.screen().includes('说点什么')))
  // xterm 视口残留：新帧比落地页矮时底部行不清（'工作区' 那行会赖一拍）。
  // 敲一个键逼一帧全量重绘，B3 断的才是稳定终态而不是帧时序。
  await chat.send('x')
  // 「工作区」是落地页入口 chip 的残留敏感子串（视口下半残帧会偶发留它一拍）；
  // 判据换成浏览页自己的「新建会话」行——语义不变（浏览器不上屏），不碰残帧。
  check('B3 也不再显示会话浏览器（首句刚发进眼前的对话里）',
    await settled(() => !chat.screen().includes('新建会话')), chat.screen().slice(0, 240))
  check('B4 首句直接发送：fake channel 的 submit 被调用、参数就是那行原文',
    chat.calls.includes('submit:你好'), JSON.stringify(chat.calls))
  check('B5 发出去之后不留草稿（输入框是空的，没有"已放进输入框"的假交接提示）',
    !chat.notifications.some(n => n.includes('输入框')) && !chat.notifications.some(n => n.includes('Enter 发送')),
    JSON.stringify(chat.notifications))
  await chat.unmount()
}
{
  // 行首 / 的本地命令仍走命令表（不触发模型提交）。
  const chat = await mountChat({ launchpadOnBoot: true })
  await settled(() => chat.screen().includes('说点什么'))
  await chat.type('/help')
  await chat.send('\r')
  // /help 的帮助浮层盖在启动页之上，不切换到对话页，也不触发 submit。
  check('B6 命令行走命令表：不触发 channel.submit（本地命令不发模型）',
    await settled(() => chat.screen().includes(HELP_MARK) && chat.screen().includes(LAUNCHPAD_MARK)
      && !chat.screen().includes('⌘'))
      && !chat.calls.some(c => c.startsWith('submit:')),
    chat.screen().slice(0, 240))
  await chat.send('\x1b')
  check('B6b /help 盖屏 Esc → 回到启动页（输入框为空、聊天页不上屏）',
    await settled(() => !chat.screen().includes(HELP_MARK)
      && chat.screen().includes(LAUNCHPAD_MARK) && !chat.screen().includes('⌘')),
    chat.screen().slice(0, 240))
  await chat.unmount()
}

// ── NL. 启动页换行：进入聊天页继续编辑，不提交 ──
for (const fullscreen of [false, true]) {
  for (const columns of [120, 48]) {
    const controller = React.createRef<PromptController>()
    const chat = await mountChat(
      { launchpadOnBoot: true, openHomeOnBoot: true, columns }, {},
      { fullscreen, promptControllerRef: controller },
    )
    const label = `${fullscreen ? 'fullscreen' : 'inline'} ${columns}`
    try {
      await settle(() => chat.screen().includes(LAUNCHPAD_MARK))
      await chat.type('前🙂后')
      await chat.send('\x1b[D')
      await chat.send('\x1b[13;2u')
      check(`NL1[${label}] Shift+Enter 进入聊天页，在光标处换行且不发送`,
        await settled(() => controller.current?.text() === '前🙂\n后'
          && !chat.screen().includes(LAUNCHPAD_MARK) && !chat.screen().includes('新建会话'))
          && !chat.calls.some(call => call.startsWith('submit:')), chat.screen())
      await chat.type('续')
      check(`NL2[${label}] 光标留在新行开头`,
        await settled(() => controller.current?.text() === '前🙂\n续后'), controller.current?.text())
      await chat.send('\r')
      check(`NL3[${label}] 后续 Enter 只发送一次完整多行消息`,
        await settled(() => chat.calls.filter(call => call.startsWith('submit:')).length === 1)
          && chat.calls.includes('submit:前🙂\n续后'), JSON.stringify(chat.calls))
    } finally { await chat.unmount() }
  }
}
for (const fullscreen of [false, true]) {
  for (const newline of ['\x1b[13;2u', '\x1b\r']) {
    const controller = React.createRef<PromptController>()
    const chat = await mountChat({ launchpadOnBoot: true, columns: 48 }, {}, { fullscreen, promptControllerRef: controller })
    try {
      await settle(() => chat.screen().includes(LAUNCHPAD_MARK))
      await chat.type('前🙂后')
      await chat.send('\x1b[D')
      await chat.send(newline + '续' + newline + '末\x1b[D中')
      check(`NL batch [${fullscreen ? 'fullscreen' : 'inline'} ${JSON.stringify(newline)}] 保留换屏后的文字、连续换行和光标编辑`,
        await settled(() => controller.current?.text() === '前🙂\n续\n中末后')
          && !chat.calls.some(call => call.startsWith('submit:')), controller.current?.text())
      await chat.send('\r')
      check(`NL batch [${fullscreen ? 'fullscreen' : 'inline'}] 后续发送一次完整草稿`,
        await settled(() => chat.calls.includes('submit:前🙂\n续\n中末后'))
          && chat.calls.filter(call => call.startsWith('submit:')).length === 1, JSON.stringify(chat.calls))
    } finally { await chat.unmount() }
  }
}
for (const key of ['\x1b[13;2u', '\x1b\r']) {
  const controller = React.createRef<PromptController>()
  const chat = await mountChat({ launchpadOnBoot: true }, { ready: false, agentId: '' }, { promptControllerRef: controller })
  try {
    await settle(() => chat.screen().includes(LAUNCHPAD_MARK))
    await chat.send(key)
    check(`NL4[${JSON.stringify(key)}] 后端未就绪、空草稿也能进入聊天页换行`,
      await settled(() => controller.current?.text() === '\n' && !chat.screen().includes(LAUNCHPAD_MARK))
        && !chat.calls.some(call => call.startsWith('submit:')), chat.screen())
  } finally { await chat.unmount() }
}
{
  const controller = React.createRef<PromptController>()
  const chat = await mountChat({ launchpadOnBoot: true }, {}, { promptControllerRef: controller })
  try {
    await settle(() => chat.screen().includes(LAUNCHPAD_MARK))
    await chat.type('/model')
    await chat.send('\x1b[13;2u')
    check('NL5 命令补全开启时 Shift+Enter 保留命令原文，不执行候选',
      await settled(() => controller.current?.text() === '/model\n' && !chat.screen().includes(LAUNCHPAD_MARK))
        && !modelOpen(chat.screen()) && !chat.calls.some(call => call.startsWith('submit:')), chat.screen())
  } finally { await chat.unmount() }
}
for (const key of ['\x1b[13;2u', '\x1b\r']) {
  const controller = React.createRef<PromptController>()
  const chat = await mountChat({ launchpadOnBoot: true }, {}, { promptControllerRef: controller })
  try {
    await settle(() => chat.screen().includes(LAUNCHPAD_MARK))
    await chat.type('前🙂后')
    await chat.send(key + '\x03')
    check(`NL8[${JSON.stringify(key)}] 同批 Ctrl+C 清空已交接的草稿，不把它当空输入退出`,
      await settled(() => controller.current?.text() === '' && !chat.screen().includes(LAUNCHPAD_MARK))
        && !chat.calls.some(call => call.startsWith('submit:')), chat.screen())
  } finally { await chat.unmount() }
}
// NL9：换屏那一刻插件对话框已经 pending —— 聊天页输入框以 `suspended` 挂载，
// `onInputReady` 必须等输入真正可接收才重放；等待期间队列归 Chat 保留。
// 旧实现挂载即通知，Chat 清空队列后重放给 `isActive: !suspended` 丢弃的监听，
// 同批后续文字永久丢失（尾随 Enter 也一样）。
for (const fullscreen of [false, true]) {
  for (const tail of ['tail', 'tail\r']) {
    const controller = React.createRef<PromptController>()
    const dialogs = new TuiDialogStore()
    const chat = await mountChat(
      { launchpadOnBoot: true, columns: 48 }, {},
      { fullscreen, promptControllerRef: controller, extensionDialogs: dialogs },
    )
    const label = `${fullscreen ? 'fullscreen' : 'inline'} ${JSON.stringify(tail)}`
    try {
      await settle(() => chat.screen().includes(LAUNCHPAD_MARK))
      await chat.type('draft')
      void dialogs.ask({ kind: 'confirm', title: '插件确认', message: '继续？' })
      await settle(() => dialogs.getSnapshot() !== null)
      // 同一个 stdin chunk：换行键 + 换屏后的后续输入（可能带尾随 Enter）。
      await chat.send('\x1b[13;2u' + tail)
      const key = dialogs.getSnapshot()?.key
      if (key === undefined) throw new Error('confirm dialog did not park')
      dialogs.decide(key, true)
      if (tail.endsWith('\r')) {
        check(`NL9[${label}] 对话框关闭后才重放：同批尾随 Enter 只发送一次完整草稿`,
          await settled(() => chat.calls.includes('submit:draft\ntail'))
            && chat.calls.filter(call => call.startsWith('submit:')).length === 1,
          JSON.stringify(chat.calls))
      } else {
        check(`NL9[${label}] 对话框关闭后才重放：同批后续文字不丢`,
          await settled(() => controller.current?.text() === 'draft\ntail')
            && !chat.calls.some(call => call.startsWith('submit:')), controller.current?.text())
      }
    } finally { await chat.unmount() }
  }
}

// ── C. 会话管理与设置入口 ──
{
  // 合并入口「会话与工作区」（home 那条）：打开后盖在落地页之上。
  const chat = await mountChat({ launchpadOnBoot: true })
  await settled(() => chat.screen().includes('说点什么'))
  // 焦点环 = 输入框 → 参数四段 → 入口：↓×5 落到第一条入口（会话与工作区）。
  for (let i = 0; i < 5; i++) await chat.send('\u001b[B')
  await chat.send('\r')
  check('C1 会话与工作区：会话管理上屏、盖在落地页之上（动作有可见效果）',
    await settled(() => !chat.screen().includes('说点什么') && chat.screen().includes('新建会话')),
    chat.screen().slice(0, 300))
  // 从启动页打开会话浏览后按 Esc，必须回到启动页。
  await chat.send('\x1b')
  check('C1b 会话浏览 Esc 退出 → 回到启动页（草稿/参数/焦点都在，不是对话页）',
    await settled(() => chat.screen().includes('说点什么') && !chat.screen().includes('新建会话')),
    chat.screen().slice(0, 300))
  await chat.unmount()
}
{
  // 设置入口（第三格）：Settings 整屏盖在落地页之上，Esc 回启动页。
  const chat = await mountChat({ launchpadOnBoot: true })
  await settled(() => chat.screen().includes('说点什么'))
  for (let i = 0; i < 6; i++) await chat.send('\u001b[B') // 第二条入口 = 设置
  await chat.send('\r')
  check('C2 设置入口：Settings 上屏、盖在落地页之上',
    await settled(() => !chat.screen().includes('说点什么') && chat.screen().length > 0),
    chat.screen().slice(0, 200))
  await chat.send('\x1b')
  check('C2b Settings Esc → 回到启动页',
    await settled(() => chat.screen().includes('说点什么')), chat.screen().slice(0, 200))
  await chat.unmount()
}
{
  // 空输入 Esc（去会话浏览的那条路）：同样盖在落地页之上、Esc 回启动页——
  // 用户实测 bug 原话：「ESC 退出来之后直接进入对话页面了，而不是启动页」。
  const chat = await mountChat({ launchpadOnBoot: true })
  await settled(() => chat.screen().includes('说点什么'))
  await chat.send('\x1b')
  check('C3 空输入 Esc 打开会话浏览（盖在落地页之上）',
    await settled(() => !chat.screen().includes('说点什么') && chat.screen().includes('新建会话')),
    chat.screen().slice(0, 300))
  await chat.send('\x1b')
  check('C3b 会话浏览 Esc → 回到启动页（绝不落到对话页）',
    await settled(() => chat.screen().includes('说点什么') && !chat.screen().includes('新建会话')),
    chat.screen().slice(0, 300))
  await chat.unmount()
}

// ── D/J. 参数选择器与键盘路径（覆盖层显示时启动页保持可见，选择后更新参数并保留草稿） ──
{
  // 模型段（也是旧 D1 的加强版：不止落地页留着，选择器真的画出来了）。
  const chat = await mountChat({ launchpadOnBoot: true })
  await settled(() => chat.screen().includes('说点什么'))
  await chat.send('\u001b[B') // 焦点到参数行第一段（模型）
  await chat.send('\r')
  check('D1 模型段点开 /model 选择器：盖在落地页之上（两屏同帧可见、键盘可达）',
    await settled(() => chat.screen().includes('说点什么')
      && modelOpen(chat.screen())), chat.screen().slice(0, 300))
  await chat.send('\t') // 最近使用 → DeepSeek 提供商，浏览完整模型列表。
  check('D1b Tab 切到提供商模型列表，启动页仍保持可见',
    await settled(() => chat.screen().includes('deepseek-reasoner')
      && chat.screen().includes('说点什么')))
  // ↑/↓ 走到另一个模型，Enter 切换：值就地更新、仍停在落地页。
  await chat.send('\u001b[B')
  await chat.send('\r')
  check('D2 选择器里 Enter 切换模型：参数行就地更新（provider 前缀不回来）、落地页不收',
    await settled(() => chat.calls.includes('switch:deepseek/deepseek-reasoner')
      && chat.screen().includes('deepseek-reasoner') && chat.screen().includes('说点什么')),
    JSON.stringify(chat.calls))
  await chat.unmount()
}
{
  // Esc 关选择器回落地页；草稿一字不动。
  const chat = await mountChat({ launchpadOnBoot: true })
  await settled(() => chat.screen().includes('说点什么'))
  await chat.type('半句话')
  await chat.send('\t')
  await chat.send('\r\x7f')
  check('D3a 回车和退格同批到达时，模型选择器确实展开',
    await settled(() => modelOpen(chat.screen())), chat.screen().slice(0, 240))
  await chat.send('\x1b')
  check('D3 Esc 关掉选择器回到落地页（半句话草稿原样在）',
    await settled(() => chat.screen().includes('半句话')
      && !modelOpen(chat.screen()) && chat.screen().includes('● Tips：')), chat.screen().slice(0, 240))
  // 落地页自己的 Esc 语义不变：有字先清空。
  await chat.send('\x1b')
  check('D4 选择器关掉后落地页 Esc 语义不变（有字先清空、不去看会话）',
    await settled(() => !chat.screen().includes('半句话') && chat.screen().includes('说点什么')),
    chat.screen().slice(0, 200))
  await chat.unmount()
}
for (const fullscreen of [false, true]) {
  const mode = fullscreen ? 'fullscreen' : 'inline'
  let effortRequests = 0
  const chat = await mountChat({ launchpadOnBoot: true }, {
    listEfforts: async () => {
      effortRequests++
      return { efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' }
    },
  }, { fullscreen })
  try {
    await settled(() => chat.screen().includes(LAUNCHPAD_MARK))
    await chat.type('abc')
    if (fullscreen) await chat.send('\t\t')
    else {
      await chat.send('\t')
      await chat.send('\t')
    }
    await chat.send('\x1b[13;1uX')
    check(`D5 ${mode}: typing after a parameter that opens no picker reaches the draft`,
      await settled(() => chat.screen().includes('abcX')) && effortRequests === 1 && !chat.calls.some(c => c.startsWith('submit:')),
      `${effortRequests} effort request(s)\n${chat.screen()}`)
  } finally { await chat.unmount() }
}
for (const batch of [false, true]) {
  const chat = await mountChat({ launchpadOnBoot: true })
  try {
    await settled(() => chat.screen().includes(LAUNCHPAD_MARK))
    await chat.type('/heq')
    await chat.send('\t')
    if (batch) await chat.send('\x7f\r')
    else {
      await chat.send('\x7f')
      await settled(() => chat.screen().includes('/help'))
      await chat.send('\r')
    }
    check(`D6 ${batch ? 'batched' : 'split'}: an edit that reveals /help must not send its prefix as a message`,
      await settled(() => chat.screen().includes(HELP_MARK)) && !chat.calls.some(c => c.startsWith('submit:')),
      JSON.stringify(chat.calls))
  } finally { await chat.unmount() }
}
for (const batch of [false, true]) {
  for (const { name, keys, draft } of [
    { name: 'Escape dismisses only the suggestions', keys: ['\x1b[27u'], draft: '/x' },
    { name: 'Down then Tab chooses the second suggestion', keys: ['\x1b[B', '\t'], draft: '/model' },
  ]) {
    const chat = await mountChat({ launchpadOnBoot: true }, {
      commandCompletions: (text: string) => text === '/x' ? [
        { name: 'help', description: 'audit suggestion help', commandLine: '/help', replacement: '/help ' },
        { name: 'model', description: 'audit suggestion model', commandLine: '/model', replacement: '/model ' },
      ] : [],
    })
    try {
      await settled(() => chat.screen().includes(LAUNCHPAD_MARK))
      await chat.type('/xq')
      await chat.send('\t')
      if (batch) await chat.send('\x7f' + keys.join(''))
      else {
        await chat.send('\x7f')
        await settled(() => chat.screen().includes('audit suggestion help'))
        for (const key of keys) await chat.send(key)
      }
      check(`D6b ${batch ? 'batched' : 'split'}: ${name} after deletion`,
        await settled(() => chat.screen().includes(`⌘ ${draft}`) && !chat.screen().includes('audit suggestion help'))
          && !chat.calls.some(c => c.startsWith('submit:')), chat.screen())
    } finally { await chat.unmount() }
  }
}
{
  const chat = await mountChat({ launchpadOnBoot: true })
  try {
    await settled(() => chat.screen().includes(LAUNCHPAD_MARK))
    await chat.type('/he')
    const showsSuggestion = () => chat.screen().includes('查看快捷键与命令')
    const sawSuggestion = await settled(showsSuggestion)
    await chat.send('\x1b[27u')
    const dismissed = await settled(() => !showsSuggestion() && chat.screen().includes('/he'))
    await chat.send('\x15')
    const cleared = await settled(() => chat.screen().includes(LAUNCHPAD_MARK))
    await chat.send('\t')
    await chat.send('/he\x1b[13;1u')
    const helpOpened = await settled(() => chat.screen().includes(HELP_MARK))
    check('D6c: retyping a dismissed slash prefix in a new draft opens help even in the same batch',
      sawSuggestion && dismissed && cleared && helpOpened && !chat.calls.some(c => c.startsWith('submit:')),
      JSON.stringify({ sawSuggestion, dismissed, cleared, helpOpened, calls: chat.calls }))
  } finally { await chat.unmount() }
}
{
  const reports: string[] = []
  const chat = await mountChat({ launchpadOnBoot: true }, {
    pushLocal: (command: string) => { reports.push(command) },
  })
  try {
    await settled(() => chat.screen().includes(LAUNCHPAD_MARK))
    await chat.type('/effort status')
    await chat.send('\x1b[13;1uX')
    check('D6d: typing after an in-place command starts a new draft without dropping or reviving text',
      await settled(() => /[❯⌘] X +│/u.test(chat.screen())) && !chat.screen().includes('/effort status')
        && reports.length === 1 && reports[0] === '/effort' && !chat.calls.some(c => c.startsWith('submit:')),
      `${JSON.stringify(reports)}\n${chat.screen()}`)
  } finally { await chat.unmount() }
}
{
  let completionReads = 0
  const chat = await mountChat({ launchpadOnBoot: true }, {
    commandCompletions: (text: string) => {
      if (text !== '/x') return []
      completionReads++
      return [
        { name: 'help', description: 'audit suggestion help', commandLine: '/help', replacement: '/help ' },
        { name: 'model', description: 'audit suggestion model', commandLine: '/model', replacement: '/model ' },
      ]
    },
  })
  try {
    await settled(() => chat.screen().includes(LAUNCHPAD_MARK))
    await chat.type('/x')
    await settled(() => chat.screen().includes('audit suggestion model'))
    const beforeReads = completionReads
    const beforeFrames = chat.stdout.frames.length
    await chat.send('\x1b[B')
    check('D6e: redrawing the same completion rows does not read the catalog again',
      beforeReads > 0 && completionReads === beforeReads && chat.stdout.frames.length > beforeFrames,
      `${beforeReads} initial, ${completionReads - beforeReads} additional reads`)
  } finally { await chat.unmount() }
}
for (const fullscreen of [false, true]) {
  const mode = fullscreen ? 'fullscreen' : 'inline'
  const controller = React.createRef<PromptController>()
  const chat = await mountChat({ launchpadOnBoot: true }, {}, { fullscreen, promptControllerRef: controller })
  try {
    await settled(() => chat.screen().includes(LAUNCHPAD_MARK))
    await chat.type('abc')
    await chat.send('\x1b[H\x1b[C\t')
    await chat.send('\x1b[3~\x1b[13;2uX')
    check(`D7 ${mode}: Delete then Shift+Enter hands off the edited draft without submitting`,
      await settled(() => controller.current?.text() === 'a\nXc') && !chat.calls.some(c => c.startsWith('submit:')),
      controller.current?.text())
  } finally { await chat.unmount() }
}
{
  const chat = await mountChat({ launchpadOnBoot: true })
  try {
    await settled(() => chat.screen().includes(LAUNCHPAD_MARK))
    await chat.type('abc')
    await chat.send('\t')
    await chat.send('\x7f\x1b[13;1u\x1b[13;1u')
    check('D8: Delete followed by two Returns in one batch submits once',
      await settled(() => !chat.screen().includes(LAUNCHPAD_MARK))
        && JSON.stringify(chat.calls.filter(c => c.startsWith('submit:'))) === '["submit:ab"]', JSON.stringify(chat.calls))
  } finally { await chat.unmount() }
}
{
  // 思考深度段：滑杆选择器（←/→ 即时应用），参数行就地更新。
  const chat = await mountChat({ launchpadOnBoot: true })
  await settled(() => chat.screen().includes('说点什么'))
  await chat.type('abc')
  await chat.send('\u001b[B')
  await chat.send('\u001b[B') // 第二段 = 思考深度
  await chat.send('\x1b[13;1uX')
  check('J1a 滑杆尚未上屏时，同批尾随文字进入草稿',
    await settled(() => chat.screen().includes('Max') && chat.screen().includes('abcX')), chat.screen())
  await chat.send('\x7f') // 滑杆上屏后，不许改动后面的草稿。
  await chat.send('\u001b[C') // → 即时应用下一档（max）
  await chat.send('\x1b') // Esc 关滑杆回落地页
  check('J1 思考深度段点开 /effort 滑杆：→ 即时应用、Esc 回到未被退格改动的草稿',
    await settled(() => chat.calls.includes('effort:max')
      && chat.screen().includes('Max') && chat.screen().includes('abcX')),
    JSON.stringify(chat.calls))
  await chat.unmount()
}
{
  // 模式段打开 /preset 选择器，Enter 切换到 PTC 并更新参数行。
  const chat = await mountChat({ launchpadOnBoot: true })
  await settled(() => chat.screen().includes('Standard'))
  await chat.send('\u001b[B')
  await chat.send('\u001b[B')
  await chat.send('\u001b[B') // 第三段 = 模式（preset）
  await chat.send('\r')
  await settled(() => chat.screen().includes('PTC'))
  await chat.send('\u001b[B') // ↓ 到 PTC（初始焦点在当前 Standard）
  await chat.send('\r')
  check('J2 模式段点开 /preset 选择器：Enter 切 PTC、参数行就地更新（Standard→PTC）',
    await settled(() => chat.calls.includes('preset:ptc')
      && chat.screen().includes('PTC') && chat.screen().includes('说点什么')),
    JSON.stringify(chat.calls))
  await chat.unmount()
}
{
  // 权限段：/permission 选择器（runtime 名册），Enter 换预设、就地更新。
  const chat = await mountChat({ launchpadOnBoot: true })
  await settled(() => chat.screen().includes('说点什么'))
  await chat.send('\u001b[B')
  await chat.send('\u001b[B')
  await chat.send('\u001b[B')
  await chat.send('\u001b[B') // 第四段 = 权限
  await chat.send('\r')
  await settled(() => chat.screen().includes('strict'))
  await chat.send('\u001b[B') // ↓ 到 strict（初始焦点在当前 default）
  await chat.send('\r')
  check('J3 权限段点开 /permission 选择器：Enter 换预设、参数行就地更新（default→strict）',
    await settled(() => chat.calls.some(c => c.startsWith('permission:strict'))
      && chat.screen().includes('说点什么')), JSON.stringify(chat.calls))
  await chat.unmount()
}
{
  // 实验性 auto 预设：列表带 EXP；选中先出风险确认，Esc 回列表不切换，
  // 确认后才走 /permission auto。
  const chat = await mountChat({ launchpadOnBoot: true }, {
    permissionPresets(this: { permissionCurrent: string }) {
      return {
        availability: 'runtime',
        options: [
          { value: 'default', name: 'default' },
          { value: 'strict', name: 'strict' },
          { value: 'auto', name: 'auto' },
        ],
        current: { value: this.permissionCurrent, name: this.permissionCurrent, kind: 'preset' },
      }
    },
  })
  await settled(() => chat.screen().includes('说点什么'))
  for (let index = 0; index < 4; index += 1) await chat.send('\u001b[B') // 第四段 = 权限
  await chat.send('\r')
  check('J4 auto 在 /permission 选择器里显示本地化名与 EXP',
    await settled(() => chat.screen().includes('自动授权审查') && chat.screen().includes('EXP')), chat.screen())
  await chat.send('\u001b[B')
  await chat.send('\u001b[B') // ↓↓ 到 auto
  await chat.send('\r')
  check('J4 选中 auto 先出风险确认、不切换',
    await settled(() => chat.screen().includes('启用自动授权审查（实验性）？'))
      && !chat.calls.includes('permission:auto'), JSON.stringify(chat.calls))
  await chat.send('\u001b')
  check('J4 确认态 Esc 回到列表、不切换',
    await settled(() => chat.screen().includes('EXP') && !chat.screen().includes('启用自动授权审查（实验性）？'))
      && !chat.calls.includes('permission:auto'), JSON.stringify(chat.calls))
  await chat.send('\r')
  check('J4 再次选中 auto 重新确认',
    await settled(() => chat.screen().includes('启用自动授权审查（实验性）？')), chat.screen())
  // Chat 对相邻 80ms 内的模态 Enter 去抖（一次按键不连穿两层），确认前等过窗口。
  await new Promise(resolve => setTimeout(resolve, 120))
  await chat.send('\r')
  check('J4 确认后才切到 auto',
    await settled(() => chat.calls.includes('permission:auto')), JSON.stringify(chat.calls))
  await chat.unmount()
}

{
  // 选择器打开期间当前权限被别处切换：live 的 current 变了、选项值没变，
  // 也要重开快照，否则 checkmark（以及 autoConfirmed 的确认判定）会停在旧值。
  const chat = await mountChat({ launchpadOnBoot: true }, {
    permissionPresets(this: { permissionCurrent: string }) {
      return {
        availability: 'runtime',
        options: [
          { value: 'default', name: 'default' },
          { value: 'strict', name: 'strict' },
          { value: 'auto', name: 'auto' },
        ],
        current: { value: this.permissionCurrent, name: this.permissionCurrent, kind: 'preset' },
      }
    },
  })
  await settled(() => chat.screen().includes('说点什么'))
  for (let index = 0; index < 4; index += 1) await chat.send('\u001b[B') // 第四段 = 权限
  await chat.send('\r')
  check('J5 选择器打开', await settled(() => chat.screen().includes('EXP')), chat.screen())
  chat.channel.permissionCurrent = 'strict'
  await chat.send('\u001b[B') // 触发一次渲染，让 resync effect 读 live
  check('J5 外部切换 current 时选择器的 checkmark 跟着刷新',
    await settled(() => /strict[^\n]*✓/.test(chat.screen())), chat.screen())
  await chat.unmount()
}

// ── E. 记账：skipped 不写、done 才写 ──────────────────────────────────────
{
  const prefsDir = join(fakeHome, '.dsh-tui')
  const chat = await mountChat({ onboardingOnBoot: true })
  await settled(() => chat.screen().includes(WIZARD_MARK))
  await chat.send('\u001b')
  await settled(() => !chat.screen().includes(WIZARD_MARK))
  check('E1 Esc 跳过：onboarding.json 不存在（不记账）',
    readOnboardingPrefs(prefsDir).completed === false, JSON.stringify(readOnboardingPrefs(prefsDir)))
  await chat.unmount()
}
{
  const prefsDir = join(fakeHome, '.dsh-tui')
  const chat = await mountChat({ onboardingOnBoot: true })
  await settled(() => chat.screen().includes(WIZARD_MARK))
  for (let i = 0; i < 3; i++) await chat.send('\u001b[C')
  await settled(() => chat.screen().includes('第 4 / 4 步'))
  await chat.send('\r') // 第一张是键位卡 → 完成
  check('E2 走到最后一步按 Enter：写进 onboarding.json',
    await settled(() => readOnboardingPrefs(prefsDir).completed === true), JSON.stringify(readOnboardingPrefs(prefsDir)))
  check('E3 完成后向导收掉（回到落地页）', await settled(() => !chat.screen().includes('第 4 / 4 步')))
  check('E4 首启 Tips 文案随之消失（不再 stale，换回平时那句）',
    !chat.screen().includes('第一次用 dsh-TUI'), chat.screen().slice(0, 200))
  await chat.unmount()
}
{
  const chat = await mountChat({ onboardingOnBoot: true, launchpadOnBoot: true })
  await settled(() => chat.screen().includes(WIZARD_MARK))
  await chat.send('\u001b')
  await settled(() => chat.screen().includes('说点什么'))
  // 落地页没有 toast 区：跳过提示先借 Tips 行显示（4s），过期后首启文案回来。
  check('E5 跳过提示显示在落地页 Tips 行',
    await settled(() => chat.screen().includes('已跳过首次引导')), chat.screen().slice(0, 200))
  check('E5 提示过期后落地页仍带首启 Tips 文案（没记账，下次还会问）',
    await settled(() => chat.screen().includes('第一次用 dsh-TUI'), { timeoutMs: 8000 }), chat.screen().slice(0, 200))
  await chat.unmount()
}

// ── F. 最小模式：落地页整体不存在 ────────────────────────────────────────
{
  setMinimalUiMode(true)
  const chat = await mountChat({ launchpadOnBoot: true })
  await settled(() => chat.screen().length > 0)
  check('F1 最小模式下不画落地页（launchpadVisible 真的接在渲染链上）',
    !chat.screen().includes('说点什么'), chat.screen().slice(0, 200))
  await chat.unmount()
  setMinimalUiMode(false)
}

// ── H. 向导招式卡的「试一下」（同 C 的一类问题） ──────────────────────────
{
  const chat = await mountChat({ onboardingOnBoot: true })
  await settled(() => chat.screen().includes(WIZARD_MARK))
  for (let i = 0; i < 3; i++) await chat.send('\u001b[C')
  await settled(() => chat.screen().includes('第 4 / 4 步'))
  await chat.send('\u001b[B') // 第二张 = 帮助与快捷键（命令卡）
  await chat.send('\r')
  check('H1 试一下会开整屏界面的命令：向导先收掉（不留滞留状态）',
    await settled(() => !chat.screen().includes('第 4 / 4 步')), chat.screen().slice(0, 300))
  check('H2 落回对话页而不是空白/卡死（命令真的跑了）',
    await settled(() => chat.screen().includes('deepseek-chat')), chat.screen().slice(0, 200))
  await chat.unmount()
}

// ── I. 启动口径（实测事故：本机 dst 每次都喂 DSH_TUI_WORKSPACE_TARGET，
//      工作区目标不参与普通启动判定） ──
{
  check('I1 无 resume、无首句 → 普通启动（工作区目标不参与判定，dst 场景）',
    isLandingLaunch({ initialPrompt: '' }) === true)
  check('I2 有 resume 目标 → 不是普通启动（用户说了回哪儿）',
    isLandingLaunch({ launchSessionId: 'abc', initialPrompt: '' }) === false)
  check('I3 带首句提示词 → 不是普通启动（用户说了要干什么）',
    isLandingLaunch({ initialPrompt: '跑一下测试' }) === false)
  check('I4 工作区目标在签名里根本不存在（这条判定再也收不到它）',
    isLandingLaunch.length <= 1)
}

// ── N. 命令识别与补全 ──
{
  // registry 命令 plan 由 dsh-base 注册，不在 LOCAL_COMMANDS；若当作普通消息会发给模型。
  const chat = await mountChat({ launchpadOnBoot: true })
  await settled(() => chat.screen().includes('说点什么'))
  await chat.type('/plan')
  await chat.send('\r')
  check('N1 registry 命令 /plan 走命令表：plan 选择器盖上来、绝不 submit',
    await settled(() => chat.screen().includes('计划模式') && chat.screen().includes(LAUNCHPAD_MARK)
      && !chat.screen().includes('⌘'))
    && !chat.calls.some(c => c.startsWith('submit:')),
    JSON.stringify(chat.calls))
  await chat.unmount()
}
{
  // 表里没有的 / 开头行与聊天页 Enter 同语义：当普通消息发送（不吞、不静默）。
  const chat = await mountChat({ launchpadOnBoot: true })
  await settled(() => chat.screen().includes('说点什么'))
  await chat.type('/nosuchcmd')
  // 未知命令没有候选 → 面板本就不开，Enter 直接走提交判定。
  await chat.send('\r')
  check('N2 未知 / 命令当普通消息发送（与聊天页 Enter 同一条 submit 路径）',
    await settled(() => !chat.screen().includes('说点什么'))
    && chat.calls.includes('submit:/nosuchcmd'),
    JSON.stringify(chat.calls))
  await chat.unmount()
}
{
  // 行首 / 打开补全面板，Enter 执行选中命令，不调用 submit。
  const chat = await mountChat({ launchpadOnBoot: true })
  await settled(() => chat.screen().includes('说点什么'))
  await chat.type('/pre')
  check('N3 输入 / 弹出命令补全面板（/pre 过滤出 preset）',
    await settled(() => chat.screen().includes('preset')), chat.screen().slice(0, 200))
  await chat.send('\r')
  check('N4 Enter 执行并清空输入：/preset 选择器盖在落地页之上（无 submit）',
    await settled(() => chat.screen().includes('PTC') && chat.screen().includes(LAUNCHPAD_MARK)
      && !chat.screen().includes('⌘'))
    && !chat.calls.some(c => c.startsWith('submit:')),
    JSON.stringify(chat.calls))
  await chat.unmount()
}
{
  const chat = await mountChat({ launchpadOnBoot: true }, {}, { fullscreen: true })
  try {
    await settle(() => chat.screen().includes('说点什么'))
    await chat.type('/pre')
    await chat.click('preset')
    check('N4a 点击命令与 Enter 一致：执行 /preset 并清空输入',
      await settled(() => chat.screen().includes('PTC') && !chat.screen().includes('⌘'))
        && !chat.calls.some(call => call.startsWith('submit:')),
      chat.screen())
    await chat.send('\x1b')
    check('N4b 点击执行后关闭选择器回到空输入的启动页',
      await settled(() => chat.screen().includes('说点什么') && !chat.screen().includes('/pre')
        && !chat.screen().includes('PTC')),
      chat.screen())
  } finally {
    await chat.unmount()
  }
}
{
  for (const [mode, fullscreen, columns] of [
    ['fullscreen', true, 120], ['inline', false, 120], ['narrow', true, 60],
  ] as const) {
    const chat = await mountChat({ launchpadOnBoot: true, columns }, {}, { fullscreen })
    try {
      await settle(() => chat.screen().includes('说点什么'))
      await chat.type('/pre')
      await chat.send('\t')
      check(`N5[${mode}] Tab 补全 /preset，保留启动页且不执行命令`,
        await settled(() => chat.screen().includes('/preset') && chat.screen().includes('⌘')
          && !chat.screen().includes('PTC'))
          && !chat.calls.some(call => call.startsWith('submit:')),
        chat.screen())
      await chat.send('\r')
      check(`N6[${mode}] Tab 后 Enter 执行 /preset 并清空输入`,
        await settled(() => chat.screen().includes('PTC') && !chat.screen().includes('⌘'))
          && !chat.calls.some(call => call.startsWith('submit:')),
        chat.screen())
      await chat.send('\x1b')
      check(`N7[${mode}] 关闭选择器后启动页输入框为空`,
        await settled(() => chat.screen().includes('说点什么') && !chat.screen().includes('/preset')
          && !chat.screen().includes('⌘') && !chat.screen().includes('PTC')),
        chat.screen())
      await chat.type('/pre')
      check(`N8[${mode}] 清空后再次输入同一前缀仍显示补全面板`,
        await settled(() => chat.screen().includes('/pre') && chat.screen().includes('preset')
          && chat.screen().includes('⌘') && !chat.screen().includes('PTC')),
        chat.screen())
      await chat.send('\r')
      await settle(() => chat.screen().includes('PTC') && !chat.screen().includes('⌘'))
      await chat.send('\x1b')
      await settle(() => chat.screen().includes('说点什么') && !chat.screen().includes('PTC')
        && !chat.screen().includes('⌘'))
      await chat.type('fresh')
      await chat.send('\r')
      check(`N9[${mode}] 命令执行后的下一条消息原样发送一次`,
        await settled(() => chat.calls.includes('submit:fresh'))
          && chat.calls.filter(call => call.startsWith('submit:')).length === 1,
        JSON.stringify(chat.calls))
    } finally {
      await chat.unmount()
    }
  }
}
{
  const chat = await mountChat({ launchpadOnBoot: true }, {
    commandCompletions: (input: string) => completeCommands(input, LOCAL_COMMANDS, path =>
      path.join(' ') === 'preset' ? [{ name: 'ptc', description: 'PTC' }] : []),
  }, { fullscreen: true })
  try {
    await settle(() => chat.screen().includes('说点什么'))
    await chat.type('/pre')
    await chat.send('\t')
    await chat.type('pt')
    await chat.send('\t')
    check('N10 Tab 可逐级补全命令与参数，完整路径留在输入框且不执行',
      await settled(() => chat.screen().includes('/preset ptc') && chat.screen().includes('⌘'))
        && chat.calls.length === 0,
      chat.screen())
    await chat.send('\r')
    check('N11 Enter 按完整参数执行并清空输入，仍保留启动页',
      await settled(() => chat.calls.includes('preset:ptc') && chat.screen().includes(LAUNCHPAD_MARK)
        && !chat.screen().includes('⌘'))
        && chat.calls.filter(call => call.startsWith('preset:')).length === 1
        && !chat.calls.some(call => call.startsWith('submit:')),
      JSON.stringify(chat.calls))
  } finally {
    await chat.unmount()
  }
}

// ── N12. 多 skill：消息中间的 `/skill` 手势补全 ───────────────────────────
{
  const skillRoots = [
    { name: 'grill-me', description: 'audit grill skill', skill: true },
    { name: 'grill-with-docs', description: 'audit grill docs skill', skill: true },
    { name: 'firecrawl-search', description: 'audit fire skill', skill: true },
    { name: 'theme', description: 'audit local theme' },
    { name: 'review', description: 'audit backend review', skill: true, origin: 'backend' },
  ]
  const completions = (input: string, cursor?: number) =>
    completeSlashInput(input, skillRoots as never, undefined, cursor)
  {
    const chat = await mountChat({ launchpadOnBoot: true }, { commandCompletions: completions })
    try {
      await settled(() => chat.screen().includes(LAUNCHPAD_MARK))
      await chat.type('/grill-me /fir')
      check('N12 启动页第二个 /skill 手势弹出匹配的技能补全', await settled(() =>
        chat.screen().includes('audit fire skill')
          && !chat.screen().includes('audit grill skill')
          && chat.screen().includes('共 1 项')), chat.screen())
      await chat.send('\t')
      check('N12b Tab 原位替换第二个 skill token，保留第一个 skill 且不提交', await settled(() =>
        chat.screen().includes('/grill-me /firecrawl-search')
          && !chat.screen().includes('audit fire skill')
          && !chat.calls.some(call => call.startsWith('submit:') || call.startsWith('command:'))), chat.screen())
      await chat.send('\x15')
      await settled(() => !chat.screen().includes('firecrawl-search'))
      await chat.type('/grill-me /fir')
      await settled(() => chat.screen().includes('audit fire skill'))
      await chat.send('\r')
      check('N12c 第二个 skill 面板上 Enter 保持发送整条草稿，不替换 token', await settled(() =>
        chat.calls.includes('submit:/grill-me /fir')
          && !chat.calls.some(call => call.includes('firecrawl-search'))), JSON.stringify(chat.calls))
    } finally {
      await chat.unmount()
    }
  }
  {
    const chat = await mountChat({ launchpadOnBoot: true }, { commandCompletions: completions })
    try {
      await settled(() => chat.screen().includes(LAUNCHPAD_MARK))
      await chat.type('/grill-me /fir')
      await settled(() => chat.screen().includes('audit fire skill'))
      const cell = findCell(chat.term, 'audit fire skill')
      if (cell === null) throw new Error('mid-skill suggestion row not on screen')
      const before = chat.stdout.frames.length
      chat.stdin.write(`\x1b[H\u001b[<0;${cell.col};${cell.row}M\u001b[<0;${cell.col};${cell.row}m`)
      await settle(() => chat.stdout.frames.length > before, { timeoutMs: 400 })
      check('N12d 同批 Home+点击中间技能行不会丢弃前文或误提交独立技能', await settled(() =>
        chat.screen().includes('/grill-me /fir')
          && !chat.screen().includes('/firecrawl-search')
          && !chat.screen().includes('audit fire skill')
          && !chat.calls.some(call => call.startsWith('submit:') || call.startsWith('command:'))), `${chat.screen()}\n${JSON.stringify(chat.calls)}`)
    } finally {
      await chat.unmount()
    }
  }
  {
    const chat = await mountChat({ launchpadOnBoot: true }, { commandCompletions: completions })
    try {
      await settled(() => chat.screen().includes(LAUNCHPAD_MARK))
      await chat.type('/grill-me /fir')
      await settled(() => chat.screen().includes('audit fire skill'))
      await chat.click('audit fire skill')
      check('N12e 启动页点击中间技能候选项原位替换 token，保留前文且不提交', await settled(() =>
        chat.screen().includes('/grill-me /firecrawl-search')
          && !chat.screen().includes('audit fire skill')
          && !chat.calls.some(call => call.startsWith('submit:') || call.startsWith('command:'))), `${chat.screen()}\n${JSON.stringify(chat.calls)}`)
    } finally {
      await chat.unmount()
    }
  }
  {
    const chat = await mountChat({ launchpadOnBoot: true }, { commandCompletions: completions })
    try {
      await settled(() => chat.screen().includes(LAUNCHPAD_MARK))
      await chat.type('use /gr /fir')
      await settled(() => chat.screen().includes('audit fire skill'))
      await chat.send('\x1b')
      await settled(() => !chat.screen().includes('audit fire skill'))
      for (let i = 0; i < 5; i++) await chat.send('\x1b[D')
      check('N12f 启动页 Esc 收起后一个 /skill 菜单再移到另一个 /skill token 时重新弹出补全', await settled(() =>
        chat.screen().includes('audit grill skill')
          && chat.screen().includes('共 2 项')), chat.screen())
      await chat.send('\t')
      check('N12f2 移到另一个 /skill token 后 Tab 原位替换而不失焦', await settled(() =>
        chat.screen().includes('use /grill-me /fir')
          && !chat.screen().includes('audit grill skill')
          && !chat.calls.some(call => call.startsWith('submit:') || call.startsWith('command:'))), `${chat.screen()}\n${JSON.stringify(chat.calls)}`)
    } finally {
      await chat.unmount()
    }
  }
  {
    const chat = await mountChat({ launchpadOnBoot: true }, { commandCompletions: completions })
    try {
      await settled(() => chat.screen().includes(LAUNCHPAD_MARK))
      await chat.type('run /fir')
      await settled(() => chat.screen().includes('audit fire skill'))
      const cell = findCell(chat.term, 'audit fire skill')
      if (cell === null) throw new Error('mid-skill suggestion row not on screen')
      const before = chat.stdout.frames.length
      chat.stdin.write(`\x1b[27u\u001b[<0;${cell.col};${cell.row}M\u001b[<0;${cell.col};${cell.row}m`)
      await settle(() => chat.stdout.frames.length > before, { timeoutMs: 400 })
      check('N12g 启动页同批 Esc+点击中间技能行忽略已关闭候选且不改写草稿', await settled(() =>
        chat.screen().includes('run /fir')
          && !chat.screen().includes('/firecrawl-search')
          && !chat.screen().includes('audit fire skill')
          && !chat.calls.some(call => call.startsWith('submit:') || call.startsWith('command:'))), `${chat.screen()}\n${JSON.stringify(chat.calls)}`)
    } finally {
      await chat.unmount()
    }
  }
  {
    const controller = React.createRef<PromptController>()
    const chat = await mountChat({}, { commandCompletions: completions }, { promptControllerRef: controller })
    try {
      await settled(() => controller.current !== null)
      await chat.type('/grill-me /fir')
      check('N13 聊天页输入第二个 /skill 手势同样弹出匹配的技能补全', await settled(() =>
        chat.screen().includes('audit fire skill')), chat.screen())
      await chat.send('\x1b')
      check('N13a Esc 只收技能补全面板，不丢多 skill 草稿', await settled(() =>
        controller.current?.text() === '/grill-me /fir'
          && !chat.screen().includes('audit fire skill')), controller.current?.text() ?? '')
      await chat.type('e')
      await settled(() => chat.screen().includes('audit fire skill'))
      await chat.send('\t')
      check('N13b 聊天页 Tab 原位替换第二个 skill token', await settled(() =>
        controller.current?.text() === '/grill-me /firecrawl-search '), controller.current?.text() ?? '')
      await chat.send('\r')
      check('N13c 补全后提交保留两个显式 skill 手势', await settled(() =>
        chat.calls.includes('submit:/grill-me /firecrawl-search')), JSON.stringify(chat.calls))
    } finally {
      await chat.unmount()
    }
  }
  {
    const controller = React.createRef<PromptController>()
    const chat = await mountChat({}, { commandCompletions: completions }, { promptControllerRef: controller })
    try {
      await settled(() => controller.current !== null)
      await chat.type('/grill-me /fir')
      await settled(() => chat.screen().includes('audit fire skill'))
      await chat.send('\r')
      check('N13f 聊天页中间 skill 面板上 Enter 保持发送整条草稿，不替换 token', await settled(() =>
        chat.calls.includes('submit:/grill-me /fir')
          && !chat.calls.some(call => call.includes('firecrawl-search'))), JSON.stringify(chat.calls))
    } finally {
      await chat.unmount()
    }
  }
  {
    const controller = React.createRef<PromptController>()
    const chat = await mountChat({}, { commandCompletions: completions }, { promptControllerRef: controller })
    try {
      await settled(() => controller.current !== null)
      await chat.type('run /fir')
      await settled(() => chat.screen().includes('audit fire skill'))
      await chat.send('\x1b[27u\r')
      check('N13g 同批 Esc+Enter 直接发送原草稿，不改写成补全结果', await settled(() =>
        chat.calls.includes('submit:run /fir')
          && !chat.calls.some(call => call.includes('firecrawl-search'))), JSON.stringify(chat.calls))
    } finally {
      await chat.unmount()
    }
  }
  {
    const controller = React.createRef<PromptController>()
    const chat = await mountChat({}, { commandCompletions: completions }, { promptControllerRef: controller })
    try {
      await settled(() => controller.current !== null)
      await chat.type('run /fir')
      await settled(() => chat.screen().includes('audit fire skill'))
      await chat.send('\x1b[27u\t')
      check('N13h 同批 Esc+Tab 不再接受已收起的技能候选', await settled(() =>
        controller.current?.text() === 'run /fir'
          && !chat.calls.some(call => call.startsWith('submit:') || call.startsWith('command:'))), `${controller.current?.text() ?? ''}\n${JSON.stringify(chat.calls)}`)
    } finally {
      await chat.unmount()
    }
  }
  {
    const controller = React.createRef<PromptController>()
    const chat = await mountChat({}, { commandCompletions: completions }, { promptControllerRef: controller, fullscreen: true })
    try {
      await settled(() => controller.current !== null)
      await chat.type('run /fir')
      await settled(() => chat.screen().includes('audit fire skill'))
      await chat.click('audit fire skill')
      check('N13i 聊天页点击中间技能候选项原位替换 token 且不提交', await settled(() =>
        controller.current?.text() === 'run /firecrawl-search '
          && !chat.calls.some(call => call.startsWith('submit:') || call.startsWith('command:'))), `${controller.current?.text() ?? ''}\n${JSON.stringify(chat.calls)}`)
    } finally {
      await chat.unmount()
    }
  }
  {
    const controller = React.createRef<PromptController>()
    const chat = await mountChat({}, { commandCompletions: completions }, { promptControllerRef: controller, fullscreen: true })
    try {
      await settled(() => controller.current !== null)
      await chat.type('run /fir')
      await settled(() => chat.screen().includes('audit fire skill'))
      const cell = findCell(chat.term, 'audit fire skill')
      if (cell === null) throw new Error('mid-skill suggestion row not on screen')
      const before = chat.stdout.frames.length
      chat.stdin.write(`\x1b[H\u001b[<0;${cell.col};${cell.row}M\u001b[<0;${cell.col};${cell.row}m`)
      await settle(() => chat.stdout.frames.length > before, { timeoutMs: 400 })
      check('N13j 聊天页同批 Home+点击中间技能行忽略失效候选并保留草稿', await settled(() =>
        controller.current?.text() === 'run /fir'
          && !chat.screen().includes('audit fire skill')
          && !chat.calls.some(call => call.startsWith('submit:') || call.startsWith('command:'))), `${controller.current?.text() ?? ''}\n${chat.screen()}`)
    } finally {
      await chat.unmount()
    }
  }
  {
    const controller = React.createRef<PromptController>()
    const chat = await mountChat({}, { commandCompletions: completions }, { promptControllerRef: controller })
    try {
      await settled(() => controller.current !== null)
      await chat.type('/grill-me /fir')
      await settled(() => chat.screen().includes('audit fire skill'))
      await chat.send('\x1b[13;2u')
      await settled(() => controller.current?.text() === '/grill-me /fir\n')
      await chat.send('\x1b[A')
      await chat.send('\x1b[F')
      await settled(() => !chat.screen().includes('audit fire skill'))
      check('N13d 多行草稿里光标移到中间 skill token 不打开补全菜单', await settled(() =>
        controller.current?.text() === '/grill-me /fir\n'
          && !chat.screen().includes('audit fire skill')), controller.current?.text() ?? '')
      await chat.send('\r')
      check('N13e 多行草稿里中间 token 不会吞掉 Enter，仍能提交整条草稿', await settled(() =>
        chat.calls.filter(call => call.startsWith('submit:')).length === 1
          && chat.calls.some(call => call.startsWith('submit:/grill-me /fir'))), JSON.stringify(chat.calls))
    } finally {
      await chat.unmount()
    }
  }
  {
    const chat = await mountChat({}, { commandCompletions: completions })
    try {
      await chat.type('run /rev')
      check('N14 后端 origin 命令不会在消息中间弹出技能补全', await settled(() =>
        !chat.screen().includes('audit backend review')
          && !chat.screen().includes('命令 ·')), chat.screen())
    } finally {
      await chat.unmount()
    }
  }
  {
    let cancels = 0
    const controller = React.createRef<PromptController>()
    const chat = await mountChat({}, {
      commandCompletions: completions,
      working: true,
      cancel: () => { cancels += 1 },
    }, { promptControllerRef: controller })
    try {
      await settled(() => controller.current !== null)
      await chat.type('/grill-me /fir')
      await settled(() => chat.screen().includes('audit fire skill'))
      await chat.send('\x1b')
      check('N15a working 下首次 Esc 只收中间技能菜单并保留草稿', await settled(() =>
        cancels === 0
          && controller.current?.text() === '/grill-me /fir'
          && !chat.screen().includes('audit fire skill')), `${controller.current?.text() ?? ''} cancels=${cancels}`)
      await chat.send('\x1b')
      check('N15b working 下第二次 Esc 触发 cancel 且不清空草稿', await settled(() =>
        cancels === 1 && controller.current?.text() === '/grill-me /fir'), `${controller.current?.text() ?? ''} cancels=${cancels}`)
    } finally {
      await chat.unmount()
    }
  }
  {
    let cancels = 0
    const controller = React.createRef<PromptController>()
    const chat = await mountChat({}, {
      commandCompletions: completions,
      working: true,
      cancel: () => { cancels += 1 },
    }, { promptControllerRef: controller })
    try {
      await settled(() => controller.current !== null)
      await chat.type('/grill-me /fir')
      await settled(() => chat.screen().includes('audit fire skill'))
      await chat.send('\x1b[H')
      await settled(() => !chat.screen().includes('audit fire skill'))
      await chat.send('\x1b')
      check('N16 working 下光标离开中间 skill token 时 Esc 触发 cancel 且不清空草稿', await settled(() =>
        cancels === 1
          && controller.current?.text() === '/grill-me /fir'), `${controller.current?.text() ?? ''} cancels=${cancels}`)
    } finally {
      await chat.unmount()
    }
  }
  {
    const controller = React.createRef<PromptController>()
    const chat = await mountChat({}, {
      commandCompletions: completions,
      listFileCandidates: async () => [{
        id: 'alpha',
        path: 'src/alpha.ts',
        displayPath: 'src/alpha.ts',
        name: 'alpha.ts',
        kind: 'file',
        score: 1,
      }],
    }, { promptControllerRef: controller })
    try {
      await settled(() => controller.current !== null)
      await chat.type('/grill-me @src /fir')
      for (let i = 0; i < 5; i++) await chat.send('\x1b[D')
      await settled(() => chat.screen().includes('alpha.ts'))
      await chat.send('\x1b')
      check('N17 @ 补全与中间 skill token 共存时 Esc 只收 @ 菜单、不清空草稿', await settled(() =>
        controller.current?.text() === '/grill-me @src /fir'
          && !chat.screen().includes('alpha.ts')
          && !chat.calls.some(call => call.startsWith('submit:'))), `${controller.current?.text() ?? ''}\n${chat.screen()}`)
    } finally {
      await chat.unmount()
    }
  }
  {
    const controller = React.createRef<PromptController>()
    const chat = await mountChat({}, { commandCompletions: completions }, { promptControllerRef: controller })
    try {
      await settled(() => controller.current !== null)
      await chat.type('use /gr /fir')
      await settled(() => chat.screen().includes('audit fire skill'))
      for (let i = 0; i < 5; i++) await chat.send('\x1b[D')
      await settled(() => chat.screen().includes('共 2 项') && chat.screen().includes('audit grill docs skill'))
      await chat.send('\x1b[B')
      await chat.send('\x1b[F')
      await settled(() => chat.screen().includes('audit fire skill'))
      await chat.send('\t')
      check('N18 光标移动缩小候选后选中索引被夹紧，Tab 仍接受唯一候选', await settled(() =>
        controller.current?.text() === 'use /gr /firecrawl-search '
          && !chat.calls.some(call => call.startsWith('submit:'))), `${controller.current?.text() ?? ''}\n${JSON.stringify(chat.calls)}`)
    } finally {
      await chat.unmount()
    }
  }
  {
    const controller = React.createRef<PromptController>()
    const chat = await mountChat({}, { commandCompletions: completions }, { promptControllerRef: controller })
    try {
      await settled(() => controller.current !== null)
      const big = 'a'.repeat(600)
      await chat.send(`\x1b[200~${big}\x1b[201~`)
      check('N19 大粘贴折叠成单行 chip', await settled(() => chat.screen().includes('▸') && controller.current?.text() === big), chat.screen())
      await chat.type(' /fir')
      await settled(() => chat.screen().includes('audit fire skill'))
      await chat.send('\t')
      check('N19b Tab 原位接受中间技能时保留折叠块', await settled(() =>
        controller.current?.text() === `${big} /firecrawl-search `
          && chat.screen().includes('▸')
          && !chat.calls.some(call => call.startsWith('submit:'))), `${controller.current?.text().slice(-32) ?? ''}\n${chat.screen()}`)
    } finally {
      await chat.unmount()
    }
  }
  {
    const controller = React.createRef<PromptController>()
    const chat = await mountChat({}, { commandCompletions: completions }, { promptControllerRef: controller })
    try {
      await settled(() => controller.current !== null)
      const big = 'a'.repeat(600)
      await chat.send(`\x1b[200~${big}\x1b[201~`)
      await settled(() => chat.screen().includes('▸') && controller.current?.text() === big)
      await chat.type(' /gr')
      await settled(() => chat.screen().includes('共 2 项') && chat.screen().includes('audit grill docs skill'))
      await chat.send('\x1b[A')
      await chat.send('\t')
      check('N19c 折叠块后的多候选中间技能支持 ↑ 切换并用 Tab 原位接受', await settled(() =>
        controller.current?.text() === `${big} /grill-with-docs `
          && chat.screen().includes('▸')
          && !chat.calls.some(call => call.startsWith('submit:'))), `${controller.current?.text().slice(-32) ?? ''}\n${chat.screen()}`)
    } finally {
      await chat.unmount()
    }
  }
  {
    const controller = React.createRef<PromptController>()
    const chat = await mountChat({}, { commandCompletions: completions }, { promptControllerRef: controller })
    try {
      await settled(() => controller.current !== null)
      const big = 'a'.repeat(600)
      await chat.type('use /gr ')
      await chat.send(`\x1b[200~${big}\x1b[201~`)
      await settled(() => chat.screen().includes('▸') && controller.current?.text() === `use /gr ${big}`)
      await chat.send('\x1b[D')
      await chat.send('\x1b[D')
      await settled(() => chat.screen().includes('共 2 项') && chat.screen().includes('audit grill docs skill'))
      await chat.send('\x1b[B')
      await chat.send('\t')
      await settled(() =>
        controller.current?.text() === `use /grill-with-docs ${big}`
          && !chat.screen().includes('audit grill docs skill')
          && chat.screen().includes('▸'))
      await chat.type('!')
      check('N19d 折叠块前的多候选中间技能支持 ↓ 切换、Tab 原位接受且光标留在补全之后', await settled(() =>
        controller.current?.text() === `use /grill-with-docs !${big}`
          && chat.screen().includes('▸')), `${controller.current?.text().slice(0, 40) ?? ''}\n${chat.screen()}`)
    } finally {
      await chat.unmount()
    }
  }
  {
    const controller = React.createRef<PromptController>()
    const chat = await mountChat({}, { commandCompletions: completions }, { promptControllerRef: controller, fullscreen: true })
    try {
      await settled(() => controller.current !== null)
      const big = 'a'.repeat(600)
      await chat.type('use /fir ')
      await chat.send(`\x1b[200~${big}\x1b[201~`)
      await settled(() => chat.screen().includes('▸') && controller.current?.text() === `use /fir ${big}`)
      await chat.send('\x1b[D')
      await chat.send('\x1b[D')
      await settled(() => chat.screen().includes('audit fire skill'))
      await chat.click('audit fire skill')
      await settled(() =>
        controller.current?.text() === `use /firecrawl-search ${big}`
          && !chat.screen().includes('audit fire skill')
          && chat.screen().includes('▸'))
      await chat.type('!')
      check('N19e 折叠块前点击接受中间技能后光标落在补全之后，不落入技能名内部', await settled(() =>
        controller.current?.text() === `use /firecrawl-search !${big}`
          && chat.screen().includes('▸')), `${controller.current?.text().slice(0, 40) ?? ''}\n${chat.screen()}`)
      await chat.send('\x1a')
      await settled(() => controller.current?.text() === `use /firecrawl-search ${big}`)
      await chat.send('\x1a')
      check('N19e2 折叠块前补全后 Ctrl+Z 恢复原草稿与折叠块', await settled(() =>
        controller.current?.text() === `use /fir ${big}`
          && chat.screen().includes('▸')), `${controller.current?.text().slice(0, 40) ?? ''}\n${chat.screen()}`)
    } finally {
      await chat.unmount()
    }
  }
  {
    const controller = React.createRef<PromptController>()
    const chat = await mountChat({}, { commandCompletions: completions }, { promptControllerRef: controller })
    try {
      await settled(() => controller.current !== null)
      const bigTailSkill = `${'a'.repeat(595)} /fir`
      await chat.send(`\x1b[200~${bigTailSkill}\x1b[201~`)
      await settled(() => chat.screen().includes('▸') && controller.current?.text() === bigTailSkill)
      check('N19f0 折叠粘贴尾部的 /fir 不弹出幽灵技能菜单',
        !chat.screen().includes('audit fire skill') && !chat.screen().includes('命令 ·'), chat.screen())
      await chat.send('\t')
      await chat.type(' ok')
      check('N19f 折叠粘贴尾部的 /fir 不触发中间技能补全，也不被 Tab 撕裂折叠块', await settled(() =>
        controller.current?.text() === `${bigTailSkill} ok`
          && chat.screen().includes('▸')
          && !chat.screen().includes('audit fire skill')), `${controller.current?.text().slice(-32) ?? ''}\n${chat.screen()}`)
    } finally {
      await chat.unmount()
    }
  }
  {
    const controller = React.createRef<PromptController>()
    const chat = await mountChat({}, { commandCompletions: completions }, { promptControllerRef: controller })
    try {
      await settled(() => controller.current !== null)
      const bigTailSkill = `${'a'.repeat(595)} /fir`
      await chat.type('/grill-me ')
      await chat.send(`\x1b[200~${bigTailSkill}\x1b[201~`)
      await settled(() => chat.screen().includes('▸') && controller.current?.text() === `/grill-me ${bigTailSkill}`)
      check('N19g0 行首 /skill 后紧跟的折叠块不弹出幽灵技能菜单',
        !chat.screen().includes('audit fire skill') && !chat.screen().includes('命令 ·'), chat.screen())
      await chat.send('\t')
      await chat.type(' ok')
      check('N19g 行首 /skill 后紧跟尾含 /fir 的折叠块时不弹出幽灵补全也不被 Tab 清空草稿', await settled(() =>
        controller.current?.text() === `/grill-me ${bigTailSkill} ok`
          && chat.screen().includes('▸')
          && !chat.screen().includes('audit fire skill')), `${controller.current?.text().slice(-32) ?? ''}\n${chat.screen()}`)
    } finally {
      await chat.unmount()
    }
  }
  {
    const controller = React.createRef<PromptController>()
    const chat = await mountChat({}, { commandCompletions: completions }, { promptControllerRef: controller })
    try {
      await settled(() => controller.current !== null)
      const big = 'a'.repeat(600)
      await chat.send(`\x1b[200~${big}\x1b[201~`)
      await settled(() => chat.screen().includes('▸') && controller.current?.text() === big)
      await chat.send('\x1b[D')
      await chat.type('use /fir')
      await settled(() => controller.current?.text() === `use /fir${big}`)
      check('N19h0 光标左移越过折叠块后可在块前输入 /fir', controller.current?.text() === `use /fir${big}`, controller.current?.text().slice(0, 24) ?? '')
      check('N19h1 紧贴折叠块前的 /fir 不弹出幽灵技能菜单',
        !chat.screen().includes('audit fire skill') && !chat.screen().includes('命令 ·'), chat.screen())
      await chat.send('\t')
      await chat.type(' ')
      check('N19h 紧贴折叠块前的 /fir 不跨块扫描，Tab 不会删除整块折叠粘贴', await settled(() =>
        controller.current?.text() === `use /fir ${big}`
          && chat.screen().includes('▸')
          && !chat.screen().includes('audit fire skill')), `${controller.current?.text().slice(0, 32) ?? ''} len=${controller.current?.text().length ?? 0}\n${chat.screen()}`)
    } finally {
      await chat.unmount()
    }
  }
  {
    const controller = React.createRef<PromptController>()
    const chat = await mountChat({}, { commandCompletions: completions }, { promptControllerRef: controller })
    try {
      await settled(() => controller.current !== null)
      const spacedPaste = ` ${'a'.repeat(599)}`
      await chat.type('use /fir')
      await chat.send(`\x1b[200~${spacedPaste}\x1b[201~`)
      await settled(() => chat.screen().includes('▸') && controller.current?.text() === `use /fir${spacedPaste}`)
      await chat.send('\x1b[D')
      await settled(() => chat.screen().includes('audit fire skill'))
      await chat.send('\t')
      await chat.type('x')
      check('N19i 折叠块首空白不被补全消费，接受后光标停在分隔空格之后', await settled(() =>
        controller.current?.text() === `use /firecrawl-search x ${'a'.repeat(599)}`
          && chat.screen().includes('▸')
          && !chat.screen().includes('audit fire skill')), `${controller.current?.text().slice(0, 40) ?? ''}\n${chat.screen()}`)
    } finally {
      await chat.unmount()
    }
  }
}

// ── P. 选择器的空白关闭与段间切换 ──
{
  // 点空白 → 关掉选择器（复用落地页"点空白"兜底：onBlankClick 里 close overlay）。
  const chat = await mountChat({ launchpadOnBoot: true })
  await settled(() => chat.screen().includes('说点什么'))
  await chat.send('\u001b[B') // 参数行第一段（模型）
  await chat.send('\r')
  check('P1a 点空白前模型选择器确实展开',
    await settled(() => modelOpen(chat.screen())), chat.screen().slice(0, 240))
  await chat.click('╭') // 点输入卡片边框（浮层之外的"空白"）
  check('P1 点空白关掉模型选择器（落地页仍在、列表消失）',
    await settled(() => !modelOpen(chat.screen())
      && chat.screen().includes('说点什么')),
    chat.screen().slice(0, 200))
  await chat.unmount()
}
{
  // 点另一个参数段 → 直接切到那个选择器（不是叠加、不是无反应）。
  const chat = await mountChat({ launchpadOnBoot: true })
  await settled(() => chat.screen().includes('说点什么'))
  await chat.send('\u001b[B')
  await chat.send('\r')
  check('P2a 切换参数段前模型选择器确实展开',
    await settled(() => modelOpen(chat.screen())), chat.screen().slice(0, 240))
  const effortCell = findParamCell(chat.term, 'High')
  if (effortCell === null) throw new Error('effort param segment not on screen')
  await chat.send(`\u001b[<0;${effortCell.col};${effortCell.row}M\u001b[<0;${effortCell.col};${effortCell.row}m`)
  check('P2 开着模型选择器时点思考深度段：切成 effort 滑杆（且只有一个选择器在屏）',
    await settled(() => !modelOpen(chat.screen())
      && chat.screen().includes('Max') && chat.screen().includes('说点什么')),
    chat.screen().slice(0, 240))
  await chat.unmount()
}


// ── T. 参数段点击可切换展开状态 ──
{
  // 四段各一条：点开 → 再点同一段 → 关；关掉后启动页原样恢复（浮层矩形
  // 不留痕、无重影——大字行内容逐字节一致）。
  const cases: { label: string; value: string; open: (screen: string) => boolean }[] = [
    { label: '模型', value: 'deepseek-chat', open: modelOpen },
    { label: '思考深度', value: 'High', open: (s: string): boolean => s.includes('Max') },
    { label: '模式', value: 'Standard', open: (s: string): boolean => s.includes('PTC') },
    { label: '权限', value: 'default', open: (s: string): boolean => s.includes('strict') },
  ]
  for (const { label: seg, value, open } of cases) {
    const chat = await mountChat({ launchpadOnBoot: true })
    await settled(() => chat.screen().includes('说点什么'))
    const heroBefore = heroLines(chat.screen())
    // 点段 = 展开（SGR 鼠标点击，坐标取参数行里的段本身，见 findParamCell）。
    await settled(() => findParamCell(chat.term, value) !== null)
    const cell = findParamCell(chat.term, value)
    if (cell === null) throw new Error('param segment not on screen: ' + value)
    const before = chat.stdout.frames.length
    chat.stdin.write('\u001b[<0;' + cell.col + ';' + cell.row + 'M\u001b[<0;' + cell.col + ';' + cell.row + 'm')
    await settle(() => chat.stdout.frames.length > before, { timeoutMs: 400 })
    check('T1[' + seg + '] 点击段展开选择器（浮层标记上屏、启动页仍在）',
      await settled(() => open(chat.screen()) && chat.screen().includes('说点什么')),
      chat.screen().slice(0, 240))
    // 再点同一段 = 收起（切换式；不是无反应、不是叠加）。固定窗:pacing —
    // 鼠标层把同格 500ms 内的二连击当双击（选词）吞掉，这里隔开双击窗口。
    await new Promise(resolve => setTimeout(resolve, 550))
    const cell2 = findParamCell(chat.term, value)
    if (cell2 === null) throw new Error('param segment vanished: ' + value)
    const before2 = chat.stdout.frames.length
    chat.stdin.write('\u001b[<0;' + cell2.col + ';' + cell2.row + 'M\u001b[<0;' + cell2.col + ';' + cell2.row + 'm')
    await settle(() => chat.stdout.frames.length > before2, { timeoutMs: 400 })
    check('T2[' + seg + '] 再点同一段收起（浮层消失、仍停在启动页）',
      await settled(() => !open(chat.screen()) && chat.screen().includes('说点什么')),
      chat.screen().slice(0, 240))
    check('T3[' + seg + '] 关闭后启动页原样恢复（大字行逐字节一致、无重影）',
      heroIdentical(heroBefore, heroLines(chat.screen())),
      JSON.stringify({ before: heroBefore.length, after: heroLines(chat.screen()).length }))
    await chat.unmount()
  }
}
{
  // 键盘路径：焦点落到段上 Enter = 展开；Esc 收起后再 Enter = 再展开
  //（展开 ↔ 收起可重复，键盘与鼠标同一条 onParamPick）。
  const chat = await mountChat({ launchpadOnBoot: true })
  await settled(() => chat.screen().includes('说点什么'))
  await chat.send('\u001b[B') // 焦点到模型段
  await chat.send('\r')
  check('T4 键盘 Enter 展开模型选择器', await settled(() => modelOpen(chat.screen())))
  await chat.send('\x1b')
  check('T4b Esc 收起选择器回启动页', await settled(() => !modelOpen(chat.screen())
    && chat.screen().includes('说点什么')))
  // Esc 只收浮层、焦点仍在模型段——直接 Enter 即再次展开（同一格展开 ↔ 收起）。
  await chat.send('\r')
  check('T4c 收起后键盘 Enter 可再次展开（切换可重复）',
    await settled(() => modelOpen(chat.screen()) && chat.screen().includes('说点什么')))
  await chat.unmount()
}

// ── V. 帮助入口显示覆盖层 ──
{
  // ① 点帮助 → 帮助盖在启动页之上（聊天页不上屏、启动页仍在）；
  // ② Esc → 关闭回启动页（草稿/参数/焦点都在）；
  // 再点帮助 → 再次盖屏；盖屏开着时再点帮助 = 收起（入口自身也是切换式）。
  const chat = await mountChat({ launchpadOnBoot: true })
  await settled(() => chat.screen().includes('说点什么'))
  await chat.type('半句草稿')
  await clickChip(chat, '帮助')
  // 「启动页仍在」的判据：参数行（Standard 段）与 Tips 行还在屏上（草稿
  // 顶掉了输入占位符，不能用「说点什么」）。
  check('V1 点帮助：帮助盖屏上屏、聊天页不上屏、启动页仍在（两屏同帧）',
    await settled(() => chat.screen().includes(HELP_MARK) && chat.screen().includes(HELP_COMMANDS_MARK)
      && chat.screen().includes('Standard') && chat.screen().includes('● Tips：')
      && !chat.screen().includes('新建会话')),
    chat.screen().slice(0, 240))
  check('V1b 帮助盖屏期间不触发 submit（不是发消息）',
    !chat.calls.some(c => c.startsWith('submit:')), JSON.stringify(chat.calls))
  await chat.send('\x1b')
  check('V2 Esc 关闭帮助 → 回到启动页（草稿原样在）',
    await settled(() => !chat.screen().includes(HELP_MARK)
      && chat.screen().includes('半句草稿') && chat.screen().includes('● Tips：')),
    chat.screen().slice(0, 240))
  // 固定窗:pacing — 与 V1 的点击隔开鼠标层的双击窗口（500ms/同格），否则
  // 第二次点击被当双击选词吞掉、到不了入口的 onClick。
  await new Promise(resolve => setTimeout(resolve, 550))
  await clickChip(chat, '帮助')
  check('V3 再点帮助 → 再次盖屏（可重复）',
    await settled(() => chat.screen().includes(HELP_MARK) && chat.screen().includes('● Tips：')))
  await new Promise(resolve => setTimeout(resolve, 550))
  await clickChip(chat, '帮助')
  check('V4 盖屏开着时再点帮助入口 = 收起（切换式，回启动页）',
    await settled(() => !chat.screen().includes(HELP_MARK) && chat.screen().includes('● Tips：')),
    chat.screen().slice(0, 240))
  await chat.unmount()
}
{
  // 盖屏里点命令行 = 填进落地页草稿（Tab 补全的鼠标等价），人还在启动页。
  const chat = await mountChat({ launchpadOnBoot: true })
  await settled(() => chat.screen().includes('说点什么'))
  await clickChip(chat, '帮助')
  await settled(() => chat.screen().includes(HELP_MARK))
  // 命令列在 15 行视口里会截断——点必在屏的首行 /new。
  await chat.click('/new')
  check('V5 帮助里点命令行：填入 /new 草稿、盖屏收起、仍在启动页',
    await settled(() => !chat.screen().includes(HELP_MARK)
      && chat.screen().includes('⌘') && chat.screen().includes('/new')),
    chat.screen().slice(0, 240))
  await chat.unmount()
}

// ── W. 覆盖层显示期间启动页保持稳定 ──
{
  // 无头挂真实 Chat（boot 标志）后，跨 ~1.1s 多次采样：启动页一直在屏上
  // （不是只看第一帧），且没有任何整屏被异步打开顶掉它（无浏览器/向导/
  // 任务面板标记）。固定窗: 本用例的时间断言（1.1s 采样窗）是契约本体
  // ——用户实测的 bug 是异步状态在首帧之后才把落地页顶掉。
  const chat = await mountChat({ launchpadOnBoot: true, openHomeOnBoot: true })
  check('W0 首帧在启动页', await settled(() => chat.screen().includes('说点什么')))
  const deadline = Date.now() + 1100
  let stillThere = true
  let noCover = true
  let samples = 0
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 150)) // 固定窗: 150ms 采样间隔
    samples += 1
    const screen = chat.screen()
    if (!screen.includes('说点什么')) stillThere = false
    if (screen.includes('新建会话') || screen.includes(WIZARD_MARK) || screen.includes('pnpm test')) noCover = false
  }
  check('W1 启动页跨 1s / 多次 settle 仍在屏上（不只是一帧）',
    stillThere && samples >= 5, 'samples=' + samples)
  check('W2 期间没有任何整屏被异步打开顶掉它', noCover)
  await chat.unmount()
}

// ── Q. 命令面板与入口动作 ──
{
  // 面板选中 /model 后，选择器盖在落地页上，Esc 返回启动页。
  const chat = await mountChat({ launchpadOnBoot: true })
  check('Q0 Q1 夹具挂起来了（落地页上屏）', await settled(() => chat.screen().includes('说点什么')),
    chat.screen().slice(0, 200))
  // 关掉浮层后，启动页与大字行逐字节恢复。
  const heroBefore = chat.screen().split('\n').filter(l => l.includes('█'))
  await chat.type('/model')
  await settled(() => chat.screen().includes('model'))
  await chat.send('\r') // 面板选中 /model → runCommand（不是 submit）
  // 命令已执行，输入框恢复占位文案，最近使用标签标记选择器已展开。
  check('Q1 面板执行 /model：选择器盖在落地页之上（无 submit）',
    await settled(() => modelOpen(chat.screen())
      && chat.screen().includes(LAUNCHPAD_MARK) && !chat.screen().includes('⌘'))
      && !chat.calls.some(c => c.startsWith('submit:')),
    chat.screen().slice(0, 240))
  await chat.send('\x1b')
  check('Q1b 选择器 Esc → 回到启动页（输入框为空）',
    await settled(() => chat.screen().includes(LAUNCHPAD_MARK) && !chat.screen().includes('⌘')
      && !chat.screen().includes('/model')
      && !chat.screen().includes('deepseek-reasoner') && !chat.screen().includes('最近使用')),
    chat.screen().slice(0, 240))
  {
    const heroAfter = chat.screen().split('\n').filter(l => l.includes('█'))
    // 行尾的重绘空白（ink 只写有变化的格子，被浮层擦过的尾格补成空格）不算
    // 内容差异——判「内容逐字节一致」：trimEnd 后完全相等、行数不变。
    const heroBeforeT = heroBefore.map(l => l.replace(/\s+$/u, ''))
    const heroAfterT = heroAfter.map(l => l.replace(/\s+$/u, ''))
    const diffIndex = heroAfterT.findIndex((l, i) => l !== heroBeforeT[i])
    check('Q1c 关掉浮层后启动页原样恢复（大字行内容逐字节一致，无残留字形/空缺）',
      heroBefore.length > 0 && heroAfter.length === heroBefore.length && diffIndex === -1,
      `firstDiff@${diffIndex}: ${JSON.stringify(heroBeforeT[diffIndex])} -> ${JSON.stringify(heroAfterT[diffIndex])}`)
  }
  await chat.unmount()
}
{
  // Continue + Alt+R（keymap 的 continue 动作）：agentViewRows 有可继续会话时
  // 入口出现，Alt+R 直接 resumeTo（与点击同一条 runCommand 路径）。
  const rows = [{
    id: 's1', title: '上个会话', current: false, live: false,
    status: 'idle', updatedAt: 2, summary: '',
  }]
  const chat2calls: string[] = []
  const chat = await mountChat({ launchpadOnBoot: true }, {
    agentViewRows: () => rows,
    subscribeAgentView: (fn: () => void) => { fn; return () => {} },
    resumeTo: async (id: string) => { chat2calls.push('resume:' + id); return { ok: true } },
  } as never)
  check('Q2 有可继续会话：Continue 入口带标题出现在入口行第一位',
    await settled(() => chat.screen().includes('继续「上个会话」')),
    chat.screen().slice(0, 200))
  await chat.send('\u001br') // Alt+R
  check('Q2b Alt+R 直接继续那条会话（resumeTo 被调、离开启动页进会话）',
    await settled(() => chat2calls.includes('resume:s1') && !chat.screen().includes('说点什么')),
    JSON.stringify(chat2calls))
  await chat.unmount()
}
{
  // 占位会话不提供名册订阅；接管只更新一次 channel，之后名册独立通知。
  const listeners = new Set<() => void>()
  const history = [{ id: 's2', title: '稍后到达', current: false, updatedAt: 2 }]
  let rows: typeof history = []
  const chat = await mountChat({ launchpadOnBoot: true }, {
    ready: false,
    agentViewRows: () => rows,
    subscribeAgentView(this: { ready: boolean }, fn: () => void) {
      if (this.ready) listeners.add(fn)
      return () => listeners.delete(fn)
    },
  })
  check('Q2c 占位会话先画出启动页', await settled(() => chat.screen().includes(LAUNCHPAD_MARK)))
  chat.channel.ready = true
  chat.bump()
  check('Q2d 接管后订阅真实会话名册', await settled(() => listeners.size === 1))
  rows = history
  for (const fn of listeners) fn()
  check('Q2e 仅名册更新就显示继续入口', await settled(() => chat.screen().includes('继续「稍后到达」')))
  await chat.unmount()
  check('Q2f 卸载后释放名册订阅', listeners.size === 0)
}
{
  // 条件位①：有后台任务在跑 → 第四格是「后台任务」，Enter 打开任务面板
  // （盖在落地页之上），Esc 回启动页。
  const chat = await mountChat({ launchpadOnBoot: true }, {
    backgroundJobs: [{
      id: 'pwsh-1', kind: 'pwsh', label: 'pnpm test', status: 'running',
      startedAt: 1, outputLines: [],
    }],
  } as never)
  check('Q3 有后台任务在跑：条件位显示「后台任务」（优先级①）',
    await settled(() => chat.screen().includes('后台任务') && !chat.screen().includes('帮助')),
    chat.screen().slice(0, 200))
  for (let i = 0; i < 8; i++) await chat.send('\u001b[B') // 条件位（第五格）= 后台任务；内核入口插入后多一格
  await chat.send('\r')
  check('Q3b 后台任务入口：任务面板上屏、盖在落地页之上',
    await settled(() => !chat.screen().includes('说点什么') && chat.screen().includes('pnpm test')),
    chat.screen().slice(0, 240))
  await chat.send('\x1b')
  check('Q3c 任务面板 Esc → 回到启动页',
    await settled(() => chat.screen().includes('说点什么')), chat.screen().slice(0, 200))
  await chat.unmount()
}


{
  // 明确选择会话表示有意导航，必须进入该会话的聊天页；同一浏览页按 Esc 则返回启动页。
  const rows = [{
    id: 's9', title: '目标会话', current: false, live: false,
    status: 'idle', updatedAt: 9, summary: '',
  }]
  const q4calls: string[] = []
  // 浏览页的名册吃 channel 的会话列表（listSessions/cachedSessions），不是
  // agentViewRows——给它一条真会话（快照首帧即上屏），点击点的是**真行**，
  // 不再靠视口残留碰巧落在入口上（偶发红的根因）。
  const summary = {
    id: 's9', kind: { kind: 'root' as const }, title: { text: '目标会话', source: 'renamed' as const },
    cwd: 'C:/code/demo-project', createdAt: 1, updatedAt: 9, bytes: 10, hasPrompt: true,
    agentPreset: undefined, model: undefined,
  }
  const chat = await mountChat({ launchpadOnBoot: true }, {
    agentViewRows: () => rows,
    subscribeAgentView: (fn: () => void) => { fn; return () => {} },
    cachedSessions: () => [summary],
    listSessions: () => Promise.resolve([summary]),
    resumeTo: async (id: string) => { q4calls.push('resume:' + id); return { ok: true } },
  } as never)
  await settled(() => chat.screen().includes('说点什么'))
  await chat.send('\x1b') // 空输入 Esc → 会话浏览盖在启动页之上
  // 等**名册落定**（计数行从「共 0」变「共 1」、行真的画出来）再点——
  // 刷新窗口内点击会与 listSessions 重放竞态，偶发点了不关。
  await settled(() => chat.screen().includes('共 1'))
  await settled(() => chat.screen().includes('目标会话'))
  await chat.click('目标会话')
  check('Q4 选中会话 = 有意导航：resumeTo 打开该会话、浏览页与启动页都收掉、落在对话页',
    await settled(() => q4calls.includes('resume:s9')
      && !chat.screen().includes('说点什么') && !chat.screen().includes('目标会话')),
    JSON.stringify(q4calls) + ' :: ' + chat.screen().slice(0, 200))
  await chat.unmount()
}

{
  // 左下角工作目录铭牌打开现有 /workspace 菜单，Esc 返回启动页。
  const chat = await mountChat({ launchpadOnBoot: true })
  await settled(() => chat.screen().includes('说点什么'))
  await chat.click('C:/code/demo-project')
  check('Q5 点击工作目录铭牌：Workspace 菜单盖在落地页之上（不新造面板）',
    await settled(() => chat.screen().includes('Workspace 操作') && chat.screen().includes('说点什么')),
    chat.screen().slice(0, 240))
  await chat.send('\x1b')
  check('Q5b 菜单 Esc → 回到启动页',
    await settled(() => !chat.screen().includes('Workspace 操作') && chat.screen().includes('说点什么')),
    chat.screen().slice(0, 200))
  await chat.unmount()
}
// ── X. 内核选择器（用户实测：点「内核」直接落进对话页，没有选择空间）──────
{
  // 组合根注入的两条缝：onProbeKernels（Claude 探测）与 onSwitchBackend
  // （写记忆 + 重启进入新内核）。这一段的断言就是用户报的那条链路：
  // 点「内核」→ 选择器盖在启动页之上 → 选 Claude → 真的调了切换。
  const switches: string[] = []
  let probes = 0
  const chat = await mountChat(
    { launchpadOnBoot: true },
    {},
    {
      onSwitchBackend: (id: string) => { switches.push(id) },
      onProbeKernels: async () => { probes += 1; return { claude: { installed: true, auth: 'ok' as const, version: '2.1.284' } } },
    },
  )
  check('X0 夹具挂起来了（启动页上屏）', await settled(() => chat.screen().includes('说点什么')), chat.screen().slice(0, 200))
  // 右下角：可选内核行 + 当前内核的箭头标记（用户原话「有箭头或者高亮
  // 表明目前记忆中启动的内核」）。
  check('X1 右下角列出可选内核，当前内核带 ▸ 标记',
    await settled(() => /▸\s*DSH/.test(chat.screen()) && chat.screen().includes('Claude ·')),
    chat.screen().slice(-320))
  check('X2 Claude 行显示探测到的版本（claude-code v…）',
    await settled(() => chat.screen().includes('claude-code v2.1.284')),
    'probes=' + probes + ' :: ' + chat.screen().slice(-320))
  check('X2b 探测只跑一次（组合根那条缝不会被反复打）', probes === 1, 'probes=' + probes)
  await clickChip(chat, '内核')
  check('X3 点「内核」：选择器盖在启动页之上（启动页仍在、没落进对话页）',
    await settled(() => chat.screen().includes('选择内核') && chat.screen().includes('说点什么')),
    chat.screen().slice(0, 360))
  check('X4 选择器里两行内核都在（DSH 当前、Claude 可选）',
    await settled(() => chat.screen().includes('DeepSeek Harness') && chat.screen().includes('Claude Agent')),
    chat.screen().slice(0, 360))
  await chat.click('Claude Agent')
  check('X5 选中 Claude：走组合根 onSwitchBackend(claude)（不是落进 DSH 对话页）',
    await settled(() => switches.includes('claude')),
    JSON.stringify(switches))
  await chat.unmount()
}
{
  // Esc 关掉选择器：谁也不切（切换是显式动作，误开一次不会换内核）。
  const switches: string[] = []
  const chat = await mountChat({ launchpadOnBoot: true }, {}, {
    onSwitchBackend: (id: string) => { switches.push(id) },
    // 探测说「没装」：那一行必须画灰并写明原因。
    onProbeKernels: async () => ({ claude: { installed: false } }),
  })
  await settled(() => chat.screen().includes('说点什么'))
  await clickChip(chat, '内核')
  await settled(() => chat.screen().includes('选择内核'))
  await chat.send('\x1b')
  check('X6 Esc 关掉选择器回启动页，且没有发生任何切换',
    await settled(() => !chat.screen().includes('选择内核') && chat.screen().includes('说点什么')) && switches.length === 0,
    JSON.stringify(switches))
  // 浮层关闭后，本夹具里的第一次鼠标点击会被吞掉——**A/B 实证**：换成帮助入口
  // 也一样（helpFirst=true / helpAfterEsc=false），而帮助走的是同一条
  // ActionChip.onClick，所以这是夹具在浮层关闭后的鼠标节奏问题，不是内核入口
  // 特有的缺陷；上面的 V 段同样用这个 550ms 停顿规避。照既有做法，不把夹具的
  // 脾气写成产品 bug，也不放宽断言——这里点的仍然是**一次**单击。
  await new Promise(resolve => setTimeout(resolve, 550))
  await clickChip(chat, '内核')
  check('X7 关闭后能再次打开选择器（同一个入口可重复用）',
    await settled(() => chat.screen().includes('选择内核'), { timeoutMs: 1200 }),
    chat.screen().slice(0, 360))
  check('X7b 未安装的 Claude 行写明原因（未安装）',
    await settled(() => chat.screen().includes('未安装')),
    chat.screen().slice(0, 360))
  // 键盘路径：↓ 移到不可选行 + Enter = 只提示原因，绝不切换（选择器留在屏上）。
  // 步数按 ID 从目录推导（P0 §1.2）：写死一次会在新增后端插到前面时落到别的行。
  const downsToClaude = Math.max(0, KERNEL_ENTRIES.findIndex(entry => entry.id === 'claude'))
  const beforeKeys = chat.screen().slice(-300)
  for (let step = 0; step < downsToClaude; step += 1) await chat.send('\x1b[B')
  const afterDown = chat.screen().slice(-300)
  await chat.send('\r')
  const afterEnter = chat.screen().slice(-300)
  check('X8a ↓/Enter 之后选择器仍在屏上（不可选行不吃掉 Enter）',
    chat.screen().includes('选择内核'),
    'before=' + JSON.stringify(beforeKeys) + '\n      down=' + JSON.stringify(afterDown)
      + '\n      enter=' + JSON.stringify(afterEnter))
  check('X8 在不可选行上 Enter：提示原因、不切换、选择器不收起',
    await settled(() => chat.notifications.some(text => text.includes('未安装')))
      && switches.length === 0 && chat.screen().includes('选择内核'),
    'before=' + JSON.stringify(beforeKeys) + '\n      down=' + JSON.stringify(afterDown)
      + '\n      enter=' + JSON.stringify(afterEnter) + '\n      notes=' + JSON.stringify(chat.notifications))
  await chat.send('\x1b')
  await chat.unmount()
}
{
  // 回合运行中（例如后台任务唤醒了模型）切内核会杀掉这个回合：只提示，不切换。
  const switches: string[] = []
  const chat = await mountChat({ launchpadOnBoot: true }, { working: true }, {
    onSwitchBackend: (id: string) => { switches.push(id) },
    onProbeKernels: async () => ({ claude: { installed: true, auth: 'ok' as const, version: '2.1.284' } }),
  })
  await settled(() => chat.screen().includes('说点什么'))
  await clickChip(chat, '内核')
  await settled(() => chat.screen().includes('选择内核') && chat.screen().includes('claude-code v2.1.284'))
  await chat.click('Claude Agent')
  check('X9 回合运行中选 Claude：提示不能切换，不调用 onSwitchBackend',
    await settled(() => chat.notifications.includes('回合运行中，无法切换内核')) && switches.length === 0,
    JSON.stringify({ switches, notes: chat.notifications }))
  await chat.send('\x1b')
  await chat.unmount()
}
{
  // /channel 打开后回合开始了（后台任务唤醒模型）：换到连接不同的渠道要以新
  // 会话重启，会打断这个回合，所以只提示，不写渠道、不重启。
  const sets: string[] = []
  const restarts: string[] = []
  const conn = (url: string) => ({ baseUrl: url, hasToken: true, envKeys: [], fingerprint: url })
  const channels = [
    { id: 'alpha', name: 'alpha', models: [], tiers: [], connection: conn('https://alpha.example') },
    { id: 'beta', name: 'beta', models: [], tiers: [], connection: conn('https://beta.example') },
  ]
  const chat = await mountChat({}, {
    commandList: [...LOCAL_COMMANDS, { name: 'channel', description: 'channel' }],
    backendChannels: () => ({
      snapshot: () => ({ channels, activeId: 'alpha' }),
      activate: (id: string) => {
        if (chat.channel.working) {
          chat.channel.notify('回合运行中，无法切换或改动渠道')
          return { ok: false, restart: true }
        }
        sets.push(id)
        return { ok: true, restart: true }
      },
      importFromSettings: () => undefined,
      save: () => undefined,
      remove: () => false,
      peekImport: () => undefined,
    }),
  }, { onRestartFreshSession: (notice: string) => { restarts.push(notice) } })
  await chat.type('/channel')
  await chat.send('\r')
  check('X10 /channel 打开渠道选择器',
    await settled(() => chat.screen().includes('渠道档案') && chat.screen().includes('beta')),
    chat.screen().slice(-600))
  ;(chat.channel as { working: boolean }).working = true
  await chat.send('\x1b[B')
  // 固定窗:墙钟 Chat 吞掉上一次 Enter 后 80ms 内的回车（防连按），等过这个窗口。
  await new Promise(resolve => setTimeout(resolve, 120))
  await chat.send('\r')
  check('X10b 回合运行中切到连接不同的渠道：提示、不写渠道、不重启',
    await settled(() => chat.notifications.includes('回合运行中，无法切换或改动渠道'))
      && sets.length === 0 && restarts.length === 0,
    JSON.stringify({ sets, restarts, notes: chat.notifications }))
  ;(chat.channel as { working: boolean }).working = false
  // 固定窗:墙钟 同上，越过回车防连按窗口。
  await new Promise(resolve => setTimeout(resolve, 120))
  await chat.send('\r')
  check('X10c 空闲后同一操作：写渠道并以新会话重启',
    await settled(() => sets.join() === 'beta' && restarts.length === 1),
    JSON.stringify({ sets, restarts, notes: chat.notifications }))
  await chat.unmount()
}

// ── Y. claude 内核的启动页编排（用户实测：kernel.json 记住 claude 后全新启动
//      直接进聊天页、没有启动页。修复后 launchpadOnBoot 不再看后端——claude
//      启动同样先落启动页、Enter 才进聊天；带 resume 目标仍直达）─────────────
{
  // 桩口径与真机 claude 会话一致：backendCapabilities.backendId = 'claude'
  // （Chat 的 kernelCurrentId 只认这一处——右下角内核区的 ▸ 与入口名都跟着它）。
  const claudeCaps = { backendId: 'claude', backendLabel: 'Claude', commands: [] }
  // 真机 claude 会话的 listPresets 是拒绝桩（action-readiness 的
  // 「当前内核不支持：preset」提示）：记下调用，Y1b 断言启动页不去碰它。
  const presetReads: string[] = []
  const chat = await mountChat({ launchpadOnBoot: true }, {
    backendCapabilities: claudeCaps,
    listPresets: async () => { presetReads.push('listPresets'); return [] },
  })
  check('Y1 claude 内核全新启动先落启动页（Launchpad 盖在最上层）',
    await settled(() => chat.screen().includes('说点什么')), chat.screen().slice(0, 200))
  check('Y1b 内核不提供 /preset 时启动页不预读 preset 名册（否则每次启动都弹不支持）',
    presetReads.length === 0, JSON.stringify(presetReads))
  check('Y2 内核角标把 claude 记为当前内核（▸ 在 Claude 行，不在 DSH 行）',
    await settled(() => /▸\s*Claude/.test(chat.screen()) && !/▸\s*DSH/.test(chat.screen())),
    chat.screen().slice(-320))
  await chat.type('你好')
  await chat.send('\r')
  check('Y3 Enter 发首条消息才进聊天页（与 dsh 路径同一条 submit）',
    await settled(() => !chat.screen().includes('说点什么')) && chat.calls.includes('submit:你好'),
    JSON.stringify(chat.calls))
  await chat.unmount()
}
{
  // resume 目标（DSH_TUI_RESUME_SESSION / --resume <id>，plugin 侧同源的
  // launchSessionId）仍直达会话：noResume 门保留，与后端无关。
  const chat = await mountChat({}, { backendCapabilities: { backendId: 'claude', backendLabel: 'Claude', commands: [] } })
  check('Y4 resume 启动直达聊天页（没有启动页盖屏）',
    await settled(() => !chat.screen().includes('说点什么')),
    chat.screen().slice(0, 200))
  await chat.unmount()
}



// ── R. 错误边界恢复重挂的落点矩阵：recovery 标志会压下所有启动入口，恢复后回到对话页且只消费一次。 ──
/**
 * 固定窗:探针 观察窗内不得出现任何启动入口屏。会话管理屏的内容（工作区/会话
 * 列表）是异步解析后才上屏的，一次读屏会跑到它前面——坏基线上假绿（实测）。
 * 轮询整窗，任一标记出现即判失败，窗内未现才算通过。
 */
async function noBootSurfaceFor(chat: { screen: () => string }, windowMs: number): Promise<string | null> {
  const deadline = Date.now() + windowMs
  for (;;) {
    const screen = chat.screen()
    for (const mark of ['说点什么', WIZARD_MARK, '新建会话']) {
      if (screen.includes(mark)) return mark
    }
    if (Date.now() >= deadline) return null
    await new Promise(resolve => setTimeout(resolve, 100))
  }
}

{
  const combos: Array<[boolean, boolean, boolean]> = [
    [false, false, false],
    [true, false, false],
    [false, true, false],
    [true, true, false],
    [false, false, true],
    [true, false, true],
    [false, true, true],
    [true, true, true],
  ]
  let matrixOk = true
  let note = ''
  let index = 0
  for (const [openHome, launchpad, onboarding] of combos) {
    index += 1
    noteBoundaryRecoveryRemount()
    const chat = await mountChat({ openHomeOnBoot: openHome, launchpadOnBoot: launchpad, onboardingOnBoot: onboarding })
    const offender = await noBootSurfaceFor(chat, 1200)
    await chat.unmount()
    if (offender !== null) {
      matrixOk = false
      note = 'combo #' + index + ' openHome=' + openHome + ' launchpad=' + launchpad + ' onboarding=' + onboarding + ' -> ' + offender
      break
    }
  }
  check('R1 recovery × 全部 8 种启动组合：恢复落点都是对话页（无启动页/向导/会话管理）', matrixOk, note)

  // 标志只消费一次：恢复挂载吃掉标记后，紧接着的普通挂载回到正常语义
  // （openHome=true × launchpad=false 仍预开会话管理屏）。
  noteBoundaryRecoveryRemount()
  const recoveryChat = await mountChat({ openHomeOnBoot: true, launchpadOnBoot: false })
  const recoveryOffender = await noBootSurfaceFor(recoveryChat, 1200)
  check('R2 恢复挂载本身落在对话页（观察窗内无任何启动入口）', recoveryOffender === null, String(recoveryOffender))
  await recoveryChat.unmount()
  const plainChat = await mountChat({ openHomeOnBoot: true, launchpadOnBoot: false })
  await settled(() => plainChat.screen().includes('新建会话'))
  check('R3 标志只消费一次：下一个普通挂载仍按 openHome 预开会话管理屏', plainChat.screen().includes('新建会话'), plainChat.screen().slice(0, 160))
  await plainChat.unmount()
}
// ── R. AC-4 的真集成面：Chat 挂的那层 TooltipLayer 真的把卡片画出来 ──────────
// REVIEW F-01：S 组（verify-launchpad）是**孤立夹具自挂单例层**，本脚本此前 0 处
// tooltip 断言 ⇒ 把 `Chat.tsx` 落地页分支末尾的 `<TooltipLayer />` 删掉，
// `verify:build` 4/4 + 258 + 77 仍全绿（覆盖率幻觉）。这一组钉**真 Chat 树**上的
// 端到端面：长名 preset 载荷（参数行装不下 ⇒ preset 段真的被尾部截断）→ 真 SGR
// mode-1003 motion 悬停到**被截断的 preset 段**（列号按显示宽度算，与 S 组同法）
// → 轮询到屏上出现**完整 preset 名** → 指针移开卡片消失。
const AC4_FULL_PRESET = 'Standard (Git Bash · official tooling)'
/** 被截断的 preset 段在屏上的前缀（`truncateToWidth` 之后的头部，卡片出现前屏上只有它）。 */
const AC4_CUT_PRESET = 'Standard (Git Bash'
{
  const chat = await mountChat({ launchpadOnBoot: true }, {
    // 名册是异步预热的（Chat 的 effect 读 listPresets）：把当前 preset 的显示名
    // 换成 AC-1 同款 38 格长名，参数行（预算 70 格）就装不下它。
    agentPreset: 'standard',
    listPresets: async () => [
      { id: 'standard', name: AC4_FULL_PRESET, isDefault: true },
      { id: 'ptc', name: 'PTC', isDefault: false },
    ],
  } as never)
  // 名册落定：被截断的 preset 段上屏（带 `…`），且**完整名还不在屏上**——
  // 后者是这一组的基线：卡片出现之前，完整名不可能靠别的路径上屏。
  const cutOnScreen = await settled(() => {
    const line = viewportLines(chat.term).find(l => l.includes(AC4_CUT_PRESET))
    return line !== undefined && line.includes('…')
  })
  const beforeHover = chat.screen()
  const cell = findParamCell(chat.term, AC4_CUT_PRESET)
  if (cell === null) throw new Error('truncated preset segment not on screen')
  // 真 SGR mode-1003 motion（无按键）：ParamChip 的 onMouseEnter 臂上 600ms dwell，
  // 卡片由 Chat 树尾的单例层画——删掉那一行，这里永远等不到完整名（R1 变红）。
  chat.stdin.write(`\u001b[<35;${cell.col};${cell.row}M`)
  const cardShown = await settled(() => chat.screen().includes(AC4_FULL_PRESET))
  check('R1 真 Chat 树：悬停被截断的 preset 段 → 单例层画出卡片、完整 preset 名上屏（AC-4①，钉 Chat 的 <TooltipLayer />）',
    cutOnScreen && !beforeHover.includes(AC4_FULL_PRESET) && cardShown,
    `cut=${cutOnScreen} beforeHasFull=${beforeHover.includes(AC4_FULL_PRESET)} after=${cardShown} `
      + `cell=${JSON.stringify(cell)} :: ${chat.screen().slice(0, 240)}`)
  // 移开指针（屏角空白）→ 卡片立即撤掉。
  chat.stdin.write('\u001b[<35;1;1M')
  const cardGone = await settled(() => !chat.screen().includes(AC4_FULL_PRESET))
  check('R2 真 Chat 树：指针移开后卡片撤掉（AC-4②：屏上不再有完整名）',
    cardShown && cardGone,
    `wasShown=${cardShown} gone=${cardGone} :: ${chat.screen().slice(0, 240)}`)
  await chat.unmount()
}

{
  // R4 · 复核场景（CodeRabbit 2026-10-05，`Chat.tsx` 落地页分支的 `<TooltipLayer />`）：
  // 悬停被截断的 preset 段把卡片画出来之后，**指针不动**、用键盘把焦点移到权限段并按
  // Enter 打开选择器——落地页仍然挂载（选择器是盖在它之上的浮层），所以"切屏时 ParamChip
  // 卸载"的假设不成立：不给单例层 invalidationKey，旧卡片会继续画在选择器上方。
  // 判据 = 选择器打开后屏上不再有完整 preset 名（卡片被撤）。
  const chat = await mountChat({ launchpadOnBoot: true }, {
    agentPreset: 'standard',
    listPresets: async () => [
      { id: 'standard', name: AC4_FULL_PRESET, isDefault: true },
      { id: 'ptc', name: 'PTC', isDefault: false },
    ],
  } as never)
  const cutOnScreen = await settled(() => {
    const line = viewportLines(chat.term).find(l => l.includes(AC4_CUT_PRESET))
    return line !== undefined && line.includes('…')
  })
  const cell = findParamCell(chat.term, AC4_CUT_PRESET)
  if (cell === null) throw new Error('truncated preset segment not on screen')
  chat.stdin.write(`\u001b[<35;${cell.col};${cell.row}M`)
  const cardShown = await settled(() => chat.screen().includes(AC4_FULL_PRESET))
  // 指针留在原地：Tab 把焦点从被悬停的 preset 段（-4）推到权限段（-5），Enter 开 /permission。
  await chat.send('\t')
  await chat.send('\r')
  const pickerOpen = await settled(() => chat.screen().includes('权限预设'))
  const cardStillThere = chat.screen().includes(AC4_FULL_PRESET)
  check('R4 真 Chat 树：选择器打开时撤掉仍悬停的卡片（落地页分支的 invalidationKey = overlay.kind）',
    cutOnScreen && cardShown && pickerOpen && !cardStillThere,
    `cut=${cutOnScreen} card=${cardShown} picker=${pickerOpen} cardStill=${cardStillThere} `
      + `:: ${chat.screen().slice(0, 260)}`)
  await chat.unmount()
}

// ── S. 启动自动展开侧栏时，落地页仍走整屏命令路由 ──
{
  const previousOpen = getSidePanelOpen()
  const previousPanels = getSidePanelPanels()
  const job = {
    id: 'boot-job', kind: 'bash', label: 'boot-sidebar-job', status: 'running',
    startedAt: Date.now(), outputLines: [],
  }
  try {
    applySidePanelOpen(true)
    applySidePanelPanels('workspace,jobs')
    for (const [mode, fullscreen, columns] of [
      ['fullscreen', true, 120], ['inline', false, 120], ['narrow', true, 80],
    ] as const) {
      for (const command of ['resume', 'home', 'jobs']) {
        const chat = await mountChat({ launchpadOnBoot: true, columns }, { backgroundJobs: [job] }, { fullscreen })
        try {
          await settle(() => chat.screen().includes('说点什么'))
          await chat.type('/' + command)
          await chat.send('\r')
          const marker = command === 'jobs' ? job.label : '新建会话'
          const opened = await settled(() => chat.screen().includes(marker) && !chat.screen().includes('⌘'))
          check(`S1[${mode} /${command}] 自动展开侧栏时，启动页命令打开可见整屏`,
            opened && !chat.calls.some(call => call.startsWith('submit:')), chat.screen())
          if (opened) {
            await chat.send('\x1b')
            check(`S2[${mode} /${command}] Esc 返回启动页，命令已清空且保留侧栏设置`,
              await settled(() => chat.screen().includes('说点什么') && !chat.screen().includes('⌘')
                && !chat.screen().includes('/' + command)
                && !chat.screen().includes(marker)) && getSidePanelOpen(), chat.screen())
          }
        } finally {
          await chat.unmount()
        }
      }
    }

    const summary = {
      id: 'boot-resume', kind: { kind: 'root' }, title: { text: 'boot-resume-session', source: 'renamed' },
      cwd: 'C:/code/demo-project', createdAt: 1, updatedAt: 9, bytes: 10, hasPrompt: true,
    }
    const calls: string[] = []
    const chat = await mountChat({ launchpadOnBoot: true }, {
      cachedSessions: () => [summary], listSessions: async () => [summary],
      listWorkspaceRegistry: async () => [], backgroundJobs: [job],
      resumeTo: async (id: string) => { calls.push(id); return { ok: true } },
    }, { fullscreen: true })
    try {
      await settle(() => chat.screen().includes('说点什么'))
      await chat.type('/resume')
      await chat.send('\r')
      const opened = await settled(() => chat.screen().includes(summary.title.text) && !chat.screen().includes('⌘'))
      check('S3 启动页 /resume 展示可选择的历史会话', opened, chat.screen())
      if (opened) {
        await chat.click(summary.title.text)
        check('S4 选择会话后进入聊天，侧栏仍按启动设置展开',
          await settled(() => calls.includes(summary.id) && (findCell(chat.term, '当前工作区')?.col ?? 0) > 64),
          chat.screen())
        await chat.type('/jobs')
        await chat.send('\r')
        check('S5 聊天页 /jobs 恢复侧栏路由',
          await settled(() => (findCell(chat.term, job.label)?.col ?? 0) > 64), chat.screen())
        await chat.send('\x1b')
        await chat.type('after-resume')
        await chat.send('\r')
        check('S6 侧栏 Esc 交还输入焦点，恢复后的会话可以继续发送',
          await settled(() => chat.calls.includes('submit:after-resume')) && getSidePanelOpen(), JSON.stringify(chat.calls))
      }
    } finally {
      await chat.unmount()
    }
  } finally {
    applySidePanelOpen(previousOpen)
    applySidePanelPanels(previousPanels)
  }
}


// ── Z. 启动页图片：真实粘贴输入、附件随首句提交与草稿生命周期 ──
{
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
  const imagePath = join(fakeHome, 'launchpad image.png')
  writeFileSync(imagePath, png)
  const pastePath = `\x1b[200~"${imagePath}"\x1b[201~`
  const imageHarness = (waitForStage?: () => Promise<void>) => {
    const staged = new Set<string>()
    const discarded: string[] = []
    const inputs: StagedImageInput[] = []
    const submissions: { text: string; images: readonly ComposerImageRef[] }[] = []
    const patch = {
      stagedImageGeneration: () => 0,
      stagedImageLimits: () => ({ maxImageBytes: 4096, maxImagesPerMessage: 2 }),
      async stageComposerImage(input: StagedImageInput) {
        inputs.push(input)
        await waitForStage?.()
        const stageId = `launchpad-stage-${inputs.length}`
        staged.add(stageId)
        return { stageId }
      },
      hasStagedImage: (stageId: string) => staged.has(stageId),
      discardStagedImage(stageId: string) { staged.delete(stageId); discarded.push(stageId) },
      submit(text: string, images: readonly ComposerImageRef[] = []) { submissions.push({ text, images }) },
    }
    return { patch, staged, discarded, inputs, submissions }
  }
  for (const fullscreen of [false, true]) {
    for (const columns of [120, 48]) {
      const fixture = imageHarness()
      const chat = await mountChat({ launchpadOnBoot: true, columns }, fixture.patch, { fullscreen })
      try {
        await settle(() => chat.screen().includes('说点什么'))
        await chat.type('描述')
        await chat.send(pastePath)
        check(`Z1[${fullscreen ? 'fullscreen' : 'inline'} ${columns}] 图片路径在启动页暂存，粘贴不自动提交`,
          await settled(() => chat.screen().includes('[Image #1]')) && fixture.submissions.length === 0
            && fixture.inputs.length === 1 && Buffer.from(fixture.inputs[0]!.data).equals(png), chat.screen())
        if (columns === 120) {
          for (let i = 0; i < 5; i++) await chat.send('\x1b[B')
          await chat.send('\r')
          check('Z2 带图片草稿可打开会话管理', await settled(() => chat.screen().includes('新建会话')), chat.screen())
          await chat.send('\x1b')
          check('Z3 返回启动页保留图片绑定', await settled(() => chat.screen().includes('[Image #1]')) && fixture.staged.size === 1, chat.screen())
        }
        await chat.type('图') // 返回后将焦点交还输入框。
        await chat.send('\r')
        check(`Z4[${fullscreen ? 'fullscreen' : 'inline'} ${columns}] 首句携带正确附件，仅提交一次`,
          await settled(() => fixture.submissions.length === 1)
            && fixture.submissions[0]!.text === '描述[Image #1] 图'
            && fixture.submissions[0]!.images[0]?.stageId === 'launchpad-stage-1'
            && fixture.submissions[0]!.images[0]?.token === '[Image #1]'
            && fixture.staged.size === 1, JSON.stringify(fixture.submissions))
      } finally { await chat.unmount() }
    }
  }
  for (const fullscreen of [false, true]) {
    const fixture = imageHarness()
    const controller = React.createRef<PromptController>()
    const chat = await mountChat({ launchpadOnBoot: true, columns: 48 }, fixture.patch, { fullscreen, promptControllerRef: controller })
    try {
      await settle(() => chat.screen().includes(LAUNCHPAD_MARK))
      await chat.send(pastePath)
      await settle(() => fixture.staged.size === 1 && chat.screen().includes('[Image #1]'))
      await chat.send('\x1b[13;2u\x1b[13;2u描述\r')
      check(`NL batch image [${fullscreen ? 'fullscreen' : 'inline'}] 连续换行后同批发送保留图片绑定`,
        await settled(() => fixture.submissions.length === 1)
          && fixture.submissions[0]!.text === '[Image #1] \n\n描述'
          && fixture.submissions[0]!.images.length === 1
          && fixture.submissions[0]!.images[0]?.stageId === 'launchpad-stage-1'
          && fixture.discarded.length === 0, JSON.stringify(fixture.submissions))
    } finally { await chat.unmount() }
  }
  {
    const fixture = imageHarness()
    const controller = React.createRef<PromptController>()
    const chat = await mountChat({ launchpadOnBoot: true, columns: 48 }, fixture.patch, { fullscreen: true, promptControllerRef: controller })
    try {
      await settle(() => chat.screen().includes(LAUNCHPAD_MARK))
      await chat.send(pastePath)
      await settle(() => fixture.staged.size === 1 && chat.screen().includes('[Image #1]'))
      await chat.send('\x1b[13;2u')
      check('NL6 Shift+Enter 交接图片绑定，保留附件且不提交',
        await settled(() => controller.current?.text() === '[Image #1] \n')
          && fixture.staged.size === 1 && fixture.discarded.length === 0 && fixture.submissions.length === 0, chat.screen())
      await chat.type('描述')
      await chat.send('\r')
      check('NL7 聊天页 Enter 携带换行后的文字与原图片，只提交一次',
        await settled(() => fixture.submissions.length === 1)
          && fixture.submissions[0]!.text === '[Image #1] \n描述'
          && fixture.submissions[0]!.images.length === 1
          && fixture.submissions[0]!.images[0]?.stageId === 'launchpad-stage-1', JSON.stringify(fixture.submissions))
    } finally { await chat.unmount() }
  }
  {
    const fixture = imageHarness()
    const chat = await mountChat({ launchpadOnBoot: true }, fixture.patch)
    await chat.send(pastePath)
    await settle(() => chat.screen().includes('[Image #1]'))
    await chat.send('\x1b')
    check('Z5 Esc 清空图片草稿并释放附件', await settled(() => fixture.staged.size === 0 && chat.screen().includes('说点什么')))
    await chat.send(pastePath)
    await settle(() => fixture.staged.size === 1)
    await chat.unmount()
    check('Z6 Chat 卸载释放未发送图片', fixture.staged.size === 0 && fixture.discarded.length === 2)
  }
  {
    let releaseStage!: () => void
    const stageWait = new Promise<void>(resolve => { releaseStage = resolve })
    const fixture = imageHarness(() => stageWait)
    const chat = await mountChat({ launchpadOnBoot: true }, fixture.patch)
    await chat.type('待清空')
    await chat.send(pastePath)
    await settle(() => fixture.inputs.length === 1)
    await chat.send('\x1b')
    releaseStage()
    check('Z7 在途图片不复活已清空草稿，完成后释放附件',
      await settled(() => fixture.discarded.length === 1) && fixture.staged.size === 0 && !chat.screen().includes('[Image #1]'))
    await chat.unmount()
  }

  for (const action of ['submit', 'switch', 'typing']) {
    let releaseStage!: () => void
    const stageWait = new Promise<void>(resolve => { releaseStage = resolve })
    const fixture = imageHarness(() => stageWait)
    const chat = await mountChat({ launchpadOnBoot: true }, fixture.patch)
    try {
      await chat.type('原文')
      await chat.send(pastePath)
      await settle(() => fixture.inputs.length === 1)
      if (action === 'submit') await chat.send('\r')
      else if (action === 'switch') {
        chat.channel.agentBindingGeneration = 1
        await (chat.channel.setEffort as (id: string) => Promise<boolean>)('max')
      } else await chat.type('继续输入')
      releaseStage()
      if (action === 'typing') {
        check('Z11 异步暂存期间的新文字保留，图片落在最新光标处',
          await settled(() => chat.screen().includes('原文继续输入[Image #1]')))
      } else {
        check(`Z12[${action}] 提交或会话替换后，旧图片完成时释放且不插入`,
          await settled(() => fixture.discarded.length === 1) && fixture.staged.size === 0
            && (action !== 'submit' || (fixture.submissions.length === 1 && fixture.submissions[0]!.images.length === 0)))
      }
    } finally { releaseStage(); await chat.unmount() }
  }
  {
    const fixture = imageHarness()
    const chat = await mountChat({ launchpadOnBoot: true }, fixture.patch)
    try {
      await chat.send(pastePath)
      await settle(() => chat.screen().includes('[Image #1]'))
      await chat.send(pastePath)
      check('Z13 连续粘贴图片按顺序绑定到不同占位符',
        await settled(() => chat.screen().includes('[Image #1] [Image #2]')) && fixture.inputs.length === 2)
      await chat.send(pastePath)
      check('Z14 累计附件数达到上限后拒绝继续暂存',
        await settled(() => chat.screen().includes('图片数量超过当前配置的单条消息上限')) && fixture.inputs.length === 2, chat.screen())
    } finally { await chat.unmount() }
  }

  {
    let releaseStage!: () => void
    const stageWait = new Promise<void>(resolve => { releaseStage = resolve })
    let stages = 0
    const fixture = imageHarness(() => ++stages === 2 ? stageWait : Promise.resolve())
    const chat = await mountChat({ launchpadOnBoot: true }, fixture.patch)
    try {
      await chat.type('/help ')
      await chat.send(pastePath)
      await settle(() => chat.screen().includes('[Image #1]'))
      await chat.send(pastePath)
      await settle(() => fixture.inputs.length === 2)
      await chat.send('\r')
      await settle(() => chat.screen().includes('/help 不接受图片；草稿已保留'))
      releaseStage()
      check('Z18 命令拒绝不取消同一草稿正在暂存的图片',
        await settled(() => chat.screen().includes('/help [Image #1] [Image #2]'))
          && fixture.staged.size === 2 && fixture.discarded.length === 0 && fixture.submissions.length === 0,
        chat.screen())
    } finally { releaseStage(); await chat.unmount() }
  }
  // 命令拒绝图片时，草稿仍可编辑并作为普通消息重新发送。
  for (const name of ['help', 'plaincmd', 'deepseek']) {
    const fixture = imageHarness()
    const commandCalls: string[] = []
    const chat = await mountChat({ launchpadOnBoot: true }, {
      ...fixture.patch,
      commandList: [...LOCAL_COMMANDS, { name: 'plaincmd', description: 'Fixture command without images', external: true }],
      async runExternalCommandOutcome(command: string) {
        commandCalls.push(command)
        return { kind: 'success', text: '', consumeDraft: true }
      },
    })
    try {
      await chat.type(`/${name} `)
      await chat.send(pastePath)
      await settle(() => chat.screen().includes('[Image #1]'))
      await chat.send('\r')
      const refused = await settled(() => chat.screen().includes(`/${name} 不接受图片；草稿已保留`))
      check(`Z15[${name}] 不接受图片的命令显示提示，并保留草稿和附件`,
        refused && chat.screen().includes(`/${name} [Image #1]`)
          && fixture.staged.size === 1 && fixture.discarded.length === 0
          && fixture.submissions.length === 0 && commandCalls.length === 0
          && !chat.screen().includes(HELP_MARK), chat.screen())
      if (refused) {
        await chat.send('\x1b[H')
        for (let i = 0; i < name.length + 2; i++) await chat.send('\x1b[3~')
        await chat.send('\r')
        check(`Z16[${name}] 删除命令前缀后仍能提交原图片`,
          await settled(() => fixture.submissions.length === 1)
            && fixture.submissions[0]!.text === '[Image #1]'
            && fixture.submissions[0]!.images[0]?.stageId === 'launchpad-stage-1',
          JSON.stringify(fixture.submissions))
      }
    } finally { await chat.unmount() }
  }
  for (const route of ['external', 'skill', 'unknown']) {
    const fixture = imageHarness()
    const commandCalls: { name: string; input: string; images: readonly ComposerImageRef[] }[] = []
    const descriptor = route === 'external'
      ? { name: 'vision', description: 'Fixture image command', external: true, acceptsImages: true }
      : { name: 'vision', description: 'Fixture model skill', skill: true }
    const chat = await mountChat({ launchpadOnBoot: true }, {
      ...fixture.patch,
      commandList: route === 'unknown' ? LOCAL_COMMANDS : [...LOCAL_COMMANDS, descriptor],
      async runExternalCommandOutcome(name: string, input: string, images: readonly ComposerImageRef[]) {
        commandCalls.push({ name, input, images })
        return { kind: 'success', text: '', consumeDraft: true }
      },
    })
    try {
      await chat.type('/vision ')
      await chat.send(pastePath)
      await settle(() => chat.screen().includes('[Image #1]'))
      await chat.send('\r')
      const delivered = route === 'external'
        ? await settled(() => commandCalls.length === 1)
          && commandCalls[0]!.name === 'vision' && commandCalls[0]!.input.trim() === '[Image #1]'
          && commandCalls[0]!.images[0]?.stageId === 'launchpad-stage-1' && fixture.submissions.length === 0
        : await settled(() => fixture.submissions.length === 1)
          && fixture.submissions[0]!.text === '/vision [Image #1]'
          && fixture.submissions[0]!.images[0]?.stageId === 'launchpad-stage-1' && commandCalls.length === 0
      check(`Z17[${route}] 支持图片的命令及模型路由携带原附件发送`, delivered,
        JSON.stringify({ commandCalls, submissions: fixture.submissions }))
    } finally { await chat.unmount() }
  }

  for (const fullscreen of [false, true]) {
    for (const columns of [120, 48]) {
      const fixture = imageHarness()
      const chat = await mountChat({ launchpadOnBoot: true, columns }, fixture.patch, { fullscreen })
      const mode = `${fullscreen ? 'fullscreen' : 'inline'} ${columns}`
      const prefix = '中😀 ' + (columns === 48 ? '字 '.repeat(18) : '')
      const token = '[Image #1]'
      // Match actual cells: xterm's default emoji width differs from stringWidth.
      const findToken = (): { col: number; row: number } | null => {
        const buffer = chat.term.buffer.active
        for (let row = 0; row < chat.term.rows; row++) {
          const line = buffer.getLine(buffer.baseY + row)
          for (let col = 0; col <= chat.term.cols - token.length; col++) {
            if (Array.from(token).every((char, i) => line?.getCell(col + i)?.getChars() === char)) {
              return { col: col + 1, row: row + 1 }
            }
          }
        }
        return null
      }
      const cellAt = (pos: { col: number; row: number }, offset = 0) =>
        chat.term.buffer.active.getLine(chat.term.buffer.active.baseY + pos.row - 1)?.getCell(pos.col - 1 + offset)
      const caretAt = (pos: { col: number; row: number }, offset = 0) =>
        chat.term.buffer.active.cursorX === pos.col - 1 + offset && chat.term.buffer.active.cursorY === pos.row - 1
      const wholeInverse = (pos: { col: number; row: number }) =>
        Array.from({ length: token.length }, (_, i) => (cellAt(pos, i)?.isInverse() ?? 0) !== 0).every(Boolean)
      const paste = async () => {
        await chat.send(pastePath)
        if (!await settled(() => chat.screen().includes(token))) throw new Error('atomic image fixture did not stage')
      }
      try {
        await chat.type(prefix)
        await paste()
        await chat.type('尾')
        const pos = findToken()!
        check(`Z19[${mode}] 图片 token 使用聊天页相同的 chip 颜色`,
          cellAt(pos)?.getFgColor() !== cellAt(pos, -1)?.getFgColor() && !cellAt(pos)?.isFgDefault(), chat.screen())
        await chat.send('\x1b[D')
        await chat.send('\x1b[D')
        check(`Z20[${mode}] 光标到图片末端时保持 token 完整`,
          await settled(() => caretAt(findToken()!, token.length)), chat.screen())
        await chat.send('\x1b[D')
        check(`Z21[${mode}] ← 一次跨过图片，整段高亮`,
          await settled(() => {
            const current = findToken()
            return current !== null && caretAt(current) && wholeInverse(current)
          }), chat.screen())
        await chat.send('\x1b[C')
        check(`Z22[${mode}] → 一次跨到图片末端`,
          await settled(() => caretAt(findToken()!, token.length)), chat.screen())
        await chat.send('\t')
        await chat.send('\x7f')
        check(`Z23[${mode}] Tab 后 Backspace 删除整张图片并释放附件`,
          await settled(() => !chat.screen().includes('Image #') && fixture.staged.size === 0 && fixture.discarded.length === 1), chat.screen())
        await paste()
        await chat.send('\x1b[D')
        await chat.send('\x1b[D')
        await chat.send('\t')
        await chat.send('\x1b[3~')
        check(`Z24[${mode}] Tab 后 Delete 删除整张图片并释放附件`,
          await settled(() => !chat.screen().includes('Image #') && fixture.staged.size === 0 && fixture.discarded.length === 2), chat.screen())
        await paste()
        await chat.send('\x17')
        check(`Z25[${mode}] Ctrl+W 不拆开图片 token`,
          await settled(() => !chat.screen().includes('Image #') && fixture.staged.size === 0 && fixture.discarded.length === 3), chat.screen())
        for (const seq of ['\x1b\x7f', '\x1b[127;3u']) {
          await paste()
          const discarded = fixture.discarded.length
          await chat.send(seq)
          check(`Z25a[${mode}] Option+Backspace ${JSON.stringify(seq)} 整体删除图片并释放附件`,
            await settled(() => !chat.screen().includes('Image #') && fixture.staged.size === 0 && fixture.discarded.length === discarded + 1), chat.screen())
        }
        await chat.type('[Image #9]')
        await chat.send('\x7f')
        check(`Z26[${mode}] 没有附件绑定的字面 token 仍逐字编辑`,
          await settled(() => chat.screen().includes('[Image #9') && !chat.screen().includes('[Image #9]')), chat.screen())
        await chat.send('\r')
        check(`Z27[${mode}] 普通文字保留，删除的图片不会随消息提交`,
          await settled(() => fixture.submissions.length === 1)
            && fixture.submissions[0]!.text.startsWith(prefix) && fixture.submissions[0]!.text.endsWith('尾')
            && fixture.submissions[0]!.images.length === 0, JSON.stringify(fixture.submissions))
      } finally { await chat.unmount() }
    }
  }
  if (process.platform === 'linux') {
    const stubDir = mkdtempSync(join(fakeHome, 'launchpad-clipboard-'))
    const offerPath = join(stubDir, 'offer.json')
    writeFileSync(join(stubDir, 'wl-paste'), `#!${process.execPath}\n` + `
const fs = require('node:fs')
const offer = JSON.parse(fs.readFileSync(${JSON.stringify(offerPath)}, 'utf8'))
const mime = offer.kind === 'image' ? 'image/png' : 'text/uri-list'
if (process.argv.includes('--version')) process.stdout.write('stub')
else if (process.argv.includes('--list-types')) process.stdout.write(mime + '\\n')
else process.stdout.write(offer.kind === 'image' ? Buffer.from(offer.png, 'base64') : offer.uris)
`, { mode: 0o755 })
    const savedEnv = { PATH: process.env.PATH, WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY, DISPLAY: process.env.DISPLAY }
    process.env.PATH = stubDir
    process.env.WAYLAND_DISPLAY = 'launchpad-test'
    delete process.env.DISPLAY
    try {
      for (const kind of ['image', 'files']) {
        writeFileSync(offerPath, JSON.stringify({ kind, png: png.toString('base64'), uris: pathToFileURL(imagePath).href + '\n' }))
        const fixture = imageHarness()
        const chat = await mountChat({ launchpadOnBoot: true }, fixture.patch)
        try {
          await settle(() => chat.screen().includes('说点什么'))
          await chat.send('\x16')
          check(`Z8[${kind}] Ctrl+V 在启动页附加图片`, await settled(() => chat.screen().includes('[Image #1]')) && fixture.submissions.length === 0, chat.screen())
          if (kind === 'image') {
            check('Z9 剪贴板位图暂存后删除临时文件', await settled(() => fixture.inputs.length === 1 && !existsSync(fixture.inputs[0]!.path!)))
          }
          await chat.send('\r')
          check(`Z10[${kind}] 仅图片首句带附件提交`, await settled(() => fixture.submissions.length === 1)
            && fixture.submissions[0]!.text === '[Image #1]' && fixture.submissions[0]!.images.length === 1, JSON.stringify(fixture.submissions))
        } finally { await chat.unmount() }
      }
    } finally {
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      rmSync(stubDir, { recursive: true, force: true })
    }
  }
}

if (failures === 0) console.log(`\nverify-launchpad-onboarding-chat: ${checks} checks, all passed`)
else console.error(`\nverify-launchpad-onboarding-chat: ${failures} of ${checks} checks FAILED`)
process.exit(failures === 0 ? 0 : 1)
