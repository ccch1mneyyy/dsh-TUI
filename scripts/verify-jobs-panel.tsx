/**
 * 后台任务（ctx.jobs）UI 投影回归：/jobs 面板、转录任务卡、状态栏角标、完成 toast。
 *
 * Group A — BackgroundJobStore 单元（无渲染）：
 *   注册/转换/名册消失合成 killed/removed 整条丢弃、onSettled 恰好一次、输出镜像过滤与有界、时长格式化。
 * Group B — channel 集成（真实 cordis Context + 假 agents/jobs 服务）：
 *   任务注册建卡、job_output 结果镜像进瀑布、落定 toast、存活任务消失冻结、
 *   jobControl.kill 权限传递、无 jobs 服务降级、/new 重置投影；
 *   内核事件总线（B2）：registered/output/readAt 增量、gap、awaited 落定不报 toast、
 *   removed 让前台 shell 的任务卡随记录离场；会话换绑见 B3。
 *   B10：前台 shell 不闪卡——有调用在飞时卡挂起，调用返回后才现；同名双调用等全部返回；
 *   名册上界逐出只约束面板，卡作为历史留在转录（B11：换绑时台账从会话日志重建）。
 * Group C — 渲染冒烟（headless xterm）：
 *   JobCard 运行态三行瀑布（有输出时）/仅头行（无输出时）、settled 折叠、JobsPanel 标题/行/提示。
 * Group D — 按键归属（Chat 整屏 + 假 channel）：
 *   面板打开时 Esc 关面板而非中断对话；面板关闭后 Esc 仍能中断（防假通过）。
 *
 * 运行：node --import tsx/esm scripts/verify-jobs-panel.tsx
 */
process.env.DSH_TUI_LANG = 'en'
process.env.FORCE_COLOR = '3'

// 家目录隔离：channel 构造路径会 touch 用户目录，先切临时目录再 import。
const { mkdtempSync, mkdirSync } = await import('node:fs')
const { tmpdir } = await import('node:os')
const { join: joinPath } = await import('node:path')
const isolatedHome = mkdtempSync(joinPath(tmpdir(), 'dshtui-jobs-panel-'))
process.env.HOME = isolatedHome
process.env.USERPROFILE = isolatedHome
mkdirSync(joinPath(isolatedHome, '.dsh-tui'), { recursive: true })

const [
  { Context },
  { createChannel },
  { BackgroundJobStore, formatJobDuration, JOBS_MAX_TRACKED, JOBS_MAX_OUTPUT_LINES },
  { settled, settle, sleep },
  React,
  { render },
  { JobCard },
  { JobsPanel, resolveJobsRowColumns },
  { Chat },
  { QuestionStore },
  { createJobProjection },
] = await Promise.all([
  import('@deepseek-ai/cordis'),
  import('../src/dsh-adapter/channel.js'),
  import('../src/dsh-adapter/jobs.js'),
  import('./lib/term-test.mjs'),
  import('react'),
  import('../src/ui.js'),
  import('../src/components/Chat/JobCard.js'),
  import('../src/components/JobsPanel.js'),
  import('../src/screens/Chat.js'),
  import('../src/dsh-adapter/questions.js'),
  import('../src/dsh-adapter/channel/job-projection.js'),
])
const { Writable, PassThrough } = await import('node:stream')
const { Terminal: XTerm } = (await import('@xterm/headless')) as unknown as {
  Terminal: typeof import('@xterm/headless').Terminal
}

let failed = 0
function check(name: string, ok: boolean, extra = ''): void {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? `  (${extra})` : ''}`)
  if (!ok) failed += 1
}

// ---------------------------------------------------------------------------
// Group A — BackgroundJobStore 单元
// ---------------------------------------------------------------------------
console.log('--- A: BackgroundJobStore units ---')
{
  const settledJobs: string[] = []
  let changes = 0
  const store = new BackgroundJobStore({
    onSettled: job => settledJobs.push(`${job.id}:${job.status}`),
    onChanged: () => { changes += 1 },
  })
  const snap = (id: string, status: 'running' | 'completed' | 'killed', extra: Record<string, unknown> = {}) =>
    ({ id, kind: 'pwsh', label: `cmd ${id}`, status, startedAt: 1000, ...extra })

  store.replace([snap('pwsh-1', 'running'), snap('pwsh-2', 'running')])
  check('A1 注册两个任务', store.snapshot().length === 2 && changes === 1)
  const changesAfterNoop = changes
  store.replace([snap('pwsh-1', 'running'), snap('pwsh-2', 'running')])
  check('A1 无变化 replace 不触发事件', changes === changesAfterNoop)

  store.replace([snap('pwsh-1', 'completed', { detail: 'exit code: 0', finishedAt: 5000 }), snap('pwsh-2', 'running')])
  check('A2 running→completed 触发一次 onSettled', settledJobs.join(',') === 'pwsh-1:completed', settledJobs.join(','))
  store.replace([snap('pwsh-1', 'completed', { detail: 'exit code: 0', finishedAt: 5000 }), snap('pwsh-2', 'running')])
  check('A2 重复终态不重复触发', settledJobs.length === 1)

  // 存活任务从 list 消失（owner 处置/会话切换）→ 冻结为 killed 并保留为历史。
  store.replace([snap('pwsh-1', 'completed', { detail: 'exit code: 0', finishedAt: 5000 })])
  check('A3 存活任务消失合成 killed', settledJobs.join(',') === 'pwsh-1:completed,pwsh-2:killed', settledJobs.join(','))
  check('A3 消失任务冻结保留在快照', store.get('pwsh-2')?.status === 'killed')

  store.onOutputSeen('pwsh-1', 'line A\n\nline B  \n[status: completed, exit code: 0]')
  const job1 = store.get('pwsh-1')
  check(
    'A4 镜像输出去空行 + 去 [status:] 尾缀',
    (job1?.outputLines ?? []).map(line => line.text).join('|') === 'line A|line B',
    JSON.stringify(job1?.outputLines),
  )
  store.onOutputSeen('pwsh-1', Array.from({ length: 40 }, (_, i) => `tail ${i}`).join('\n'))
  check(
    'A4 输出尾部有界',
    job1?.outputLines.length === JOBS_MAX_OUTPUT_LINES && job1?.outputLines.at(-1)?.text === 'tail 39',
    `len=${job1?.outputLines.length}`,
  )
  store.onOutputSeen('unknown-job', 'x')
  check('A4 未知任务镜像被忽略', store.get('unknown-job') === undefined)

  // A7 内核 output 环摄取：通道标签、跨 chunk 行拼接、gap 标记、游标推进。
  {
    const kernelStore = new BackgroundJobStore()
    kernelStore.replace([{
      id: 'pwsh-9', kind: 'pwsh', label: 'stream cmd', status: 'running', startedAt: 0,
      output: { total: 0, earliest: 0 },
    }])
    kernelStore.onKernelOutput('pwsh-9', {
      chunks: [
        { at: 0, text: 'partial without new', channel: 'stdout' },
        { at: 21, text: 'line end\n', channel: 'stdout' },
      ],
      next: 29,
    })
    check(
      'A7 跨 chunk 行拼接（无换行尾暂存）',
      kernelStore.get('pwsh-9')?.outputLines.length === 1
        && kernelStore.get('pwsh-9')?.outputLines[0]?.text === 'partial without newline end',
      JSON.stringify(kernelStore.get('pwsh-9')?.outputLines),
    )
    check('A7 游标推进到 next', kernelStore.kernelCursorOf('pwsh-9') === 29, String(kernelStore.kernelCursorOf('pwsh-9')))
    check('A7 总字节跟踪', kernelStore.get('pwsh-9')?.outputTotalBytes === 29, String(kernelStore.get('pwsh-9')?.outputTotalBytes))
    kernelStore.onKernelOutput('pwsh-9', {
      chunks: [
        { at: 29, text: 'warn line\n', channel: 'stderr', gapBefore: true },
        { at: 39, text: 'narration\n', channel: 'log' },
      ],
      next: 49,
    })
    const klines = kernelStore.get('pwsh-9')?.outputLines ?? []
    check(
      'A7 通道标签落行（stderr/log）',
      klines.some(line => line.channel === 'stderr' && line.text === 'warn line')
        && klines.some(line => line.channel === 'log' && line.text === 'narration'),
      JSON.stringify(klines),
    )
    check(
      'A7 gapBefore 标记在丢失后首行',
      klines.find(line => line.channel === 'stderr')?.gapBefore === true,
      JSON.stringify(klines),
    )
    check('A7 丢失标记置位 outputDropped', kernelStore.get('pwsh-9')?.outputDropped === true)
    kernelStore.onKernelOutput('pwsh-9', { chunks: [], next: 49, lossy: true })
    check('A7 空增量 lossy 不清丢失标记', kernelStore.get('pwsh-9')?.outputDropped === true)
  }

  const big = new BackgroundJobStore()
  big.replace(
    Array.from({ length: JOBS_MAX_TRACKED + 10 }, (_, i) => ({
      id: `bash-${i}`, kind: 'bash', label: 'x', status: i < 5 ? 'running' as const : 'completed' as const, startedAt: i, finishedAt: i + 1,
    })),
  )
  const remaining = big.snapshot()
  check(
    'A5 终态有界且存活全保留',
    remaining.length <= JOBS_MAX_TRACKED && remaining.filter(job => job.status === 'running').length === 5,
    `len=${remaining.length}`,
  )

  check(
    'A6 时长格式化',
    formatJobDuration({ startedAt: 0, finishedAt: 3000 }) === '3s'
      && formatJobDuration({ startedAt: 0, finishedAt: 192_000 }) === '3m12s'
      && formatJobDuration({ startedAt: 0, finishedAt: 3_720_000 }) === '1h02m',
    `${formatJobDuration({ startedAt: 0, finishedAt: 192_000 })}`,
  )

  // A8 内核 removed：调用方自己 wait 收走终态后丢弃记录（前台 shell）。
  // 记录必须整条离场，而非像「名册消失」那样冻结成 killed 历史。
  const changesBeforeDrop = changes
  store.drop('pwsh-1')
  check('A8 drop 移除记录并通知一次', store.get('pwsh-1') === undefined && changes === changesBeforeDrop + 1)
  const changesAfterDrop = changes
  store.drop('pwsh-1')
  check('A8 drop 未跟踪 id 无事发生', changes === changesAfterDrop)

  // A9 description 保留并参与变更对比；attached 前台任务只跟踪、不计入运行中。
  {
    let descriptionChanges = 0
    const descriptionStore = new BackgroundJobStore({ onChanged: () => { descriptionChanges += 1 } })
    descriptionStore.replace([
      { ...snap('bash-d1', 'running'), description: 'Build workspace packages' },
      { ...snap('bash-d2', 'running'), description: '   ' },
      { ...snap('bash-attached', 'running'), attached: true, description: 'Foreground probe' },
    ])
    check(
      'A9 description 与 attached 字段保留在状态中',
      descriptionStore.get('bash-d1')?.description === 'Build workspace packages'
        && descriptionStore.get('bash-d2')?.description === '   '
        && descriptionStore.get('bash-attached')?.attached === true
        && descriptionStore.get('bash-attached')?.description === 'Foreground probe',
      JSON.stringify(descriptionStore.snapshot()),
    )
    check('A9 runningCount 不计入 attached 前台任务', descriptionStore.runningCount() === 2, String(descriptionStore.runningCount()))

    const stableChanges = descriptionChanges
    descriptionStore.replace([
      { ...snap('bash-d1', 'running'), description: 'Build workspace packages' },
      { ...snap('bash-d2', 'running'), description: '   ' },
      { ...snap('bash-attached', 'running'), attached: true, description: 'Foreground probe' },
    ])
    check('A9 相同 description/attached 不触发变更', descriptionChanges === stableChanges)

    descriptionStore.replace([
      { ...snap('bash-d1', 'running'), description: 'Rebuild packages' },
      { ...snap('bash-d2', 'running'), description: '   ' },
      // detach(): attached disappears, the job becomes visible to the roster.
      { ...snap('bash-attached', 'running'), description: 'Foreground probe' },
    ])
    check(
      'A9 description 变更与 attached→detached 都触发 onChanged 并刷新状态',
      descriptionChanges === stableChanges + 1
        && descriptionStore.get('bash-d1')?.description === 'Rebuild packages'
        && descriptionStore.get('bash-attached')?.attached === undefined,
      `changes=${descriptionChanges} d1=${descriptionStore.get('bash-d1')?.description} attached=${String(descriptionStore.get('bash-attached')?.attached)}`,
    )

    // A vanished attached foreground job was collected/removed by its caller:
    // it leaves the store instead of freezing as a killed background record.
    const removalStore = new BackgroundJobStore()
    removalStore.replace([{ ...snap('bash-gone', 'running'), attached: true }])
    removalStore.replace([])
    check('A9 消失的 attached 前台任务不冻结成历史', removalStore.get('bash-gone') === undefined, JSON.stringify(removalStore.snapshot()))

    // R3: an attached foreground job settling directly (completed/killed)
    // never notifies onSettled; once detached, a later settle does.
    const settledCalls: string[] = []
    const settleStore = new BackgroundJobStore({ onSettled: job => settledCalls.push(`${job.id}:${job.status}`) })
    settleStore.replace([
      { ...snap('bash-fg-complete', 'running'), attached: true },
      { ...snap('bash-fg-killed', 'running'), attached: true },
      { ...snap('bash-fg-detached', 'running'), attached: true },
    ])
    settleStore.replace([
      { ...snap('bash-fg-complete', 'completed', { detail: 'exit code: 0', finishedAt: 5000 }), attached: true },
      { ...snap('bash-fg-killed', 'killed', { detail: 'killed', finishedAt: 5000 }), attached: true },
      { ...snap('bash-fg-detached', 'running') },
    ])
    check('A9 attached 任务直接收敛不触发 onSettled',
      settledCalls.length === 0
        && settleStore.get('bash-fg-complete')?.status === 'completed'
        && settleStore.get('bash-fg-killed')?.status === 'killed'
        && settleStore.get('bash-fg-detached')?.attached === undefined,
      JSON.stringify({ settledCalls, states: settleStore.snapshot().map(job => ({ id: job.id, status: job.status, attached: job.attached })) }))
    settleStore.replace([
      { ...snap('bash-fg-complete', 'completed', { detail: 'exit code: 0', finishedAt: 5000 }), attached: true },
      { ...snap('bash-fg-killed', 'killed', { detail: 'killed', finishedAt: 5000 }), attached: true },
      { ...snap('bash-fg-detached', 'completed', { detail: 'exit code: 0', finishedAt: 6000 }) },
    ])
    check('A9 detach 后再收敛正常触发 onSettled',
      JSON.stringify(settledCalls) === JSON.stringify(['bash-fg-detached:completed']),
      JSON.stringify(settledCalls))
  }
}

// ---------------------------------------------------------------------------
// Group B — channel 集成
// ---------------------------------------------------------------------------
console.log('--- B: channel integration ---')
interface FakeAgent {
  id: string
  status: string
  options: Record<string, unknown>
  ctx: unknown
  session: { id: string; seq: number; events: unknown[]; header: Record<string, unknown> }
  steered: string[]
  followup(message: unknown): void
  steer(message: unknown): void
  inbox: { remove(): boolean }
  cancel(): void
  whenIdle(): Promise<void>
}
function makeAgent(id: string, sessionId: string): FakeAgent {
  const steered: string[] = []
  return {
    id,
    status: 'idle',
    options: {},
    ctx: { on: () => () => {} },
    session: { id: sessionId, seq: 0, events: [], header: {} },
    steered,
    followup() {},
    steer(message) { steered.push(JSON.stringify((message as { content?: unknown }).content)) },
    inbox: { remove: () => true },
    cancel() {},
    whenIdle: () => Promise.resolve(),
  } as FakeAgent
}
const makeHandle = (agent: FakeAgent) => ({ agent, dispose: () => Promise.resolve() })

function makeFakeJobs(currentOwner: () => string | undefined = () => undefined): {
  runtime: Record<string, unknown>
  register(snap: Record<string, unknown>): void
  update(snap: Record<string, unknown>): void
  remove(id: string): void
  kills: string[]
} {
  const snapshots = new Map<string, Record<string, unknown>>()
  // 内核口径：`list(caller)` 只返回 `owner === undefined || owner.id === caller`
  // 的任务。假注册表原先忽略 caller 一律全返，于是「切会话后按新会话重读」
  // 这条路在夹具里永远看不到为空——真实内核会过滤掉上一个会话的任务。
  const owners = new Map<string, string | undefined>()
  const changed = new Set<(owner: unknown) => void>()
  const done = new Set<(snap: unknown, owner: unknown) => void>()
  const kills: string[] = []
  const fire = (): void => { for (const listener of changed) listener(undefined) }
  return {
    kills,
    runtime: {
      list: (caller?: string) => [...snapshots.values()].filter(snap => owners.get(String(snap.id)) === undefined || owners.get(String(snap.id)) === caller),
      kill: (id: string) => { kills.push(id); return 'requested' },
      onJobsChanged: (listener: (owner: unknown) => void) => { changed.add(listener); return () => changed.delete(listener) },
      onJobDone: (listener: (snap: unknown, owner: unknown) => void) => { done.add(listener); return () => done.delete(listener) },
    },
    register(snap) { snapshots.set(snap.id as string, snap); owners.set(String(snap.id), currentOwner()); fire() },
    update(snap) { snapshots.set(snap.id as string, snap); fire() },
    remove(id) { snapshots.delete(id); fire() },
  }
}

const jobRows = (channel: { rows: Array<{ kind: string }> }) => channel.rows.filter(row => row.kind === 'job')
const NOW = Date.now()

{
  const ctx = new Context()
  const provide = (ctx as unknown as { provide(name: string, value: unknown): void }).provide.bind(ctx)
  const emit = (event: string, ...args: unknown[]) =>
    (ctx as unknown as { emit(event: string, ...args: unknown[]): void }).emit(event, ...args)
  const initial = makeAgent('agent-a', 'sess-a')
  provide('agents', {
    get: () => undefined,
    create: () => Promise.resolve(makeHandle(makeAgent('agent-b', 'sess-b'))),
  })
  // 本组所有注册都发生在 /new 之前，归属于初始 agent。
  const fake = makeFakeJobs(() => initial.id)
  provide('jobs', fake.runtime)
  const channel = createChannel(ctx as never, initial as never, {
    model: 'm0', cwd: '/tmp/demo', provider: 'p0', activity: false,
  })

  fake.register({ id: 'pwsh-1', kind: 'pwsh', label: 'gh run watch 42', status: 'running', startedAt: NOW - 3000 })
  check('B1 任务注册进快照', await settled(() => channel.backgroundJobs.length === 1))
  check('B1 转录出现任务卡行', await settled(() => jobRows(channel).length === 1))
  check('B1 卡行初态 running', jobRows(channel)[0]?.job?.status === 'running', String(jobRows(channel)[0]?.job?.status))

  // job_output 工具结果流经事件流 → 镜像进瀑布（去掉 [status:] 尾缀）。
  emit('session/event', initial.session, {
    type: 'tool/call',
    data: { callId: 'cj1', name: 'job_output', arguments: JSON.stringify({ job_id: 'pwsh-1' }) },
  })
  emit('session/event', initial.session, {
    type: 'tool/result',
    data: {
      message: {
        source: { callId: 'cj1' },
        content: [{ type: 'tool-result', content: [{ type: 'text', text: 'build step 1 ok\nbuild step 2 ok\n[status: running]' }] }],
      },
    },
  })
  check(
    'B2 job_output 结果镜像进卡行',
    await settled(() => (jobRows(channel)[0]?.job?.outputLines ?? []).map(line => line.text).join('|') === 'build step 1 ok|build step 2 ok'),
    JSON.stringify(jobRows(channel)[0]?.job?.outputLines),
  )
  check(
    'B2 镜像记录输出更新时间',
    await settled(() => typeof channel.backgroundJobs[0]?.lastOutputAt === 'number'),
    String(channel.backgroundJobs[0]?.lastOutputAt),
  )

  const noticesBefore = channel.notifications.length
  fake.update({ id: 'pwsh-1', kind: 'pwsh', label: 'gh run watch 42', status: 'completed', detail: 'exit code: 0', startedAt: NOW - 3000, finishedAt: NOW })
  check('B3 落定后卡行 completed + exit detail', await settled(() =>
    jobRows(channel)[0]?.job?.status === 'completed' && jobRows(channel)[0]?.job?.detail === 'exit code: 0',
  ))
  check(
    'B3 完成 toast 送达（含任务 id）',
    await settled(() => channel.notifications.length > noticesBefore
      && channel.notifications.some(item => item.text.includes('pwsh-1'))),
    JSON.stringify(channel.notifications.map(item => item.text)),
  )

  // 第二个任务：存活中消失（owner 处置）→ 卡行冻结为 killed，随后移出面板。
  fake.register({ id: 'bash-2', kind: 'bash', label: 'sleep 99', status: 'running', startedAt: NOW })
  check('B4 第二个任务注册', await settled(() => channel.backgroundJobs.length === 2))
  fake.remove('bash-2')
  check('B4 存活任务消失→卡行冻结 killed', await settled(() => {
    const row = jobRows(channel).find(r => r.job?.id === 'bash-2')
    return row?.job?.status === 'killed'
  }), String(jobRows(channel).find(r => r.job?.id === 'bash-2')?.job?.status))
  check('B4 面板快照冻结为 killed 保留', await settled(() =>
    channel.backgroundJobs.find(job => job.id === 'bash-2')?.status === 'killed',
  ))

  check('B5 jobControl.kill 调用注册表并带 owner', channel.jobControl.kill('pwsh-1') === true && fake.kills.join(',') === 'pwsh-1', fake.kills.join(','))
  await sleep(150) // 固定窗:探针 终态任务 kill 后观察窗内不得发出 steer
  check('B5 终态任务 kill 不触发 steer', initial.steered.length === 0, initial.steered.join('|'))

  // 存活任务被用户 kill → steer 通知模型（kill 会抑制 harness 完成通知）。
  fake.register({ id: 'bash-3', kind: 'bash', label: 'sleep 100', status: 'running', startedAt: NOW })
  check('B8 存活任务注册', await settled(() => channel.backgroundJobs.some(job => job.id === 'bash-3')))
  check('B8 存活 kill 返回 true', channel.jobControl.kill('bash-3') === true)
  check(
    'B8 kill 后 steer 送达模型（含任务 id）',
    await settled(() => initial.steered.some(text => text.includes('bash-3'))),
    initial.steered.join('|'),
  )

  // 启动 ack（started background job <id>）先于注册到达：命令暂存，注册后挂上。
  emit('session/event', initial.session, {
    type: 'tool/call',
    data: { callId: 'cj9', name: 'pwsh', arguments: JSON.stringify({ command: 'gh pr checks --watch 42', description: 'watch ci' }) },
  })
  emit('session/event', initial.session, {
    type: 'tool/result',
    data: {
      message: {
        source: { callId: 'cj9' },
        content: [{ type: 'tool-result', content: [{ type: 'text', text: 'started background job pwsh-9' }] }],
      },
    },
  })
  fake.register({ id: 'pwsh-9', kind: 'pwsh', label: 'watch ci', status: 'running', startedAt: NOW })
  check(
    'B9 启动 ack 捕获完整命令（注册后挂上）',
    await settled(() => channel.backgroundJobs.find(job => job.id === 'pwsh-9')?.command === 'gh pr checks --watch 42'),
    String(channel.backgroundJobs.find(job => job.id === 'pwsh-9')?.command),
  )

  check('B6 /new 成功', (await channel.newSession()) === true)
  check('B6 切换后面板快照清空', channel.backgroundJobs.length === 0)
  check('B6 切换后任务卡行清空', jobRows(channel).length === 0)
}

// 无 jobs 服务：功能静默降级，kill 返回 false。
{
  const ctx = new Context()
  const provide = (ctx as unknown as { provide(name: string, value: unknown): void }).provide.bind(ctx)
  provide('agents', {
    get: () => undefined,
    create: () => Promise.resolve(makeHandle(makeAgent('agent-b', 'sess-b'))),
  })
  const channel = createChannel(ctx as never, makeAgent('agent-a', 'sess-a') as never, {
    model: 'm0', cwd: '/tmp/demo', provider: 'p0', activity: false,
  })
  await sleep(50) // 固定窗:探针 无 jobs 服务时快照必须始终为空（轮询空条件会立即返回）
  check('B7 无 jobs 服务：快照为空', channel.backgroundJobs.length === 0)
  check('B7 无 jobs 服务：kill 安全返回 false', channel.jobControl.kill('pwsh-9') === false)
}

// ---------------------------------------------------------------------------
// Group B2 — 内核事件总线集成（events.subscribe + readAt 非消费增量）
// ---------------------------------------------------------------------------
console.log('--- B2: kernel event bus integration ---')
{
  const ctx2 = new Context()
  const provide2 = (ctx2 as unknown as { provide(name: string, value: unknown): void }).provide.bind(ctx2)
  provide2('agents', {
    get: () => undefined,
    create: () => Promise.resolve(makeHandle(makeAgent('agent-k', 'sess-k'))),
  })

  /** 内核形状的假注册表：events 总线 + 环形 readAt（字节偏移切片）。 */
  const ring: string[] = []
  const listeners = new Set<(event: Record<string, unknown>) => void>()
  const shots = new Map<string, Record<string, unknown>>()
  let nextByte = 0
  const append = (text: string, channel?: string, gapBefore?: boolean): void => {
    ring.push((gapBefore ? '\u0000' : '') + JSON.stringify({ at: nextByte, text, ...(channel ? { channel } : {}), ...(gapBefore ? { gapBefore: true } : {}) }))
    nextByte += text.length
    for (const listener of listeners) listener({ type: 'output', id: 'pwsh-7', total: nextByte })
  }
  const kernelRuntime = {
    list: (caller?: string) => {
      if (caller !== 'agent-k-id') throw new Error('fence: caller must be the session id string')
      return [...shots.values()]
    },
    kill: (id: string, caller?: string) => {
      if (caller !== 'agent-k-id') throw new Error('fence: caller must be the session id string')
      return 'requested'
    },
    events: {
      subscribe: (_filter: unknown, listener: (event: Record<string, unknown>) => void) => {
        listeners.add(listener as (event: Record<string, unknown>) => void)
        return () => { listeners.delete(listener as (event: Record<string, unknown>) => void) }
      },
    },
    readAt: (id: string, from: number) => {
      if (id !== 'pwsh-7') throw new Error('unknown job')
      const chunks: Array<{ at: number; text: string; channel?: string; gapBefore?: true }> = []
      let next = from
      for (const raw of ring) {
        const gap = raw.startsWith('\u0000')
        const chunk = JSON.parse(gap ? raw.slice(1) : raw) as { at: number; text: string; channel?: string }
        if (chunk.at < from) continue
        chunks.push({ ...chunk, ...(gap ? { gapBefore: true } : {}) })
        next = chunk.at + chunk.text.length
      }
      return { chunks, next }
    },
  }
  provide2('jobs', kernelRuntime)
  const kernelAgent = makeAgent('agent-k', 'sess-k')
  // 会话 id 字符串才是围栏口径（Agent.id）；FakeAgent.id 字段直接充当。
  ;(kernelAgent as unknown as { id: string }).id = 'agent-k-id'
  const channel2 = createChannel(ctx2 as never, kernelAgent as never, {
    model: 'm0', cwd: '/tmp/demo', provider: 'p0', activity: false,
  })

  shots.set('pwsh-7', {
    id: 'pwsh-7', kind: 'pwsh', label: 'kernel stream', status: 'running', startedAt: NOW,
    progress: '2/5', output: { total: 0, earliest: 0 },
  })
  for (const listener of listeners) listener({ type: 'registered', job: shots.get('pwsh-7') })
  check('B2a 内核 registered 事件建卡', await settled(() => channel2.backgroundJobs.length === 1))
  check(
    'B2a roster 携带 progress 进度行',
    await settled(() => channel2.backgroundJobs[0]?.progress === '2/5'),
    String(channel2.backgroundJobs[0]?.progress),
  )

  append('kernel line 1\n', 'stdout')
  append('kernel warn\n', 'stderr')
  check(
    'B2b output 事件拉取增量（通道落行）',
    await settled(() => {
      const lines = channel2.backgroundJobs[0]?.outputLines ?? []
      return lines.some(line => line.text === 'kernel line 1')
        && lines.some(line => line.text === 'kernel warn' && line.channel === 'stderr')
    }),
    JSON.stringify(channel2.backgroundJobs[0]?.outputLines),
  )
  check(
    'B2b 非消费游标推进（cursor 跟踪字节）',
    await settled(() => channel2.backgroundJobs[0]?.outputTotalBytes === 'kernel line 1\nkernel warn\n'.length),
    String(channel2.backgroundJobs[0]?.outputTotalBytes),
  )

  append('after gap\n', 'stdout', true)
  check(
    'B2c gapBefore → 丢失标记 + 行级 gap 标记',
    await settled(() => channel2.backgroundJobs[0]?.outputDropped === true
      && (channel2.backgroundJobs[0]?.outputLines ?? []).some(line => line.text === 'after gap' && line.gapBefore === true)),
    JSON.stringify(channel2.backgroundJobs[0]?.outputLines),
  )

  shots.set('pwsh-7', {
    id: 'pwsh-7', kind: 'pwsh', label: 'kernel stream', status: 'completed', detail: 'exit code: 0',
    startedAt: NOW, finishedAt: Date.now(), output: { total: nextByte, earliest: 0 },
  })
  const notices2 = channel2.notifications.length
  for (const listener of listeners) listener({ type: 'settled', job: shots.get('pwsh-7'), cause: 'producer', awaited: false })
  check(
    'B2d settled 事件 → 完成 toast',
    await settled(() => channel2.notifications.length > notices2
      && channel2.notifications.some(item => item.text.includes('pwsh-7'))),
    JSON.stringify(channel2.notifications.map(item => item.text)),
  )
  check(
    'B2d 未 removed 的落定卡留在转录（面板与状态栏继续跟踪）',
    jobRows(channel2).some(row => row.job?.id === 'pwsh-7' && row.job?.status === 'completed'),
    JSON.stringify(jobRows(channel2).map(row => row.job?.status)),
  )

  check(
    'B2e kill 以会话 id 字符串过围栏',
    channel2.jobControl.kill('pwsh-7') === true,
  )

  // 前台 shell：内核给每次 bash 调用都注册 job，工具自己 wait 收走终态后
  // remove（模型从未拿到 id）。转录里只该留 Bash 工具卡——任务卡要随记录
  // 离场，且这次落定不该再报「后台任务完成」。
  const foreground = () => ({
    id: 'bash-16', kind: 'bash', label: 'grep -rn Launchpad src', startedAt: NOW,
    output: { total: 0, earliest: 0 },
  })
  shots.set('bash-16', { ...foreground(), status: 'running' })
  for (const listener of listeners) listener({ type: 'registered', job: shots.get('bash-16') })
  check(
    'B2f 前台 shell 注册时建卡（记录此刻仍在可见集）',
    await settled(() => jobRows(channel2).some(row => row.job?.id === 'bash-16')),
  )

  const noticesBeforeForeground = channel2.notifications.length
  shots.set('bash-16', { ...foreground(), status: 'completed', detail: 'exit code: 0', finishedAt: Date.now() })
  for (const listener of listeners) listener({ type: 'settled', job: shots.get('bash-16'), cause: 'producer', awaited: true })
  await sleep(150) // 固定窗:探针 已由调用方 wait 收走的落定不得发完成 toast
  check(
    'B2f awaited 落定不发完成 toast',
    channel2.notifications.length === noticesBeforeForeground,
    JSON.stringify(channel2.notifications.slice(noticesBeforeForeground).map(item => item.text)),
  )

  shots.delete('bash-16')
  for (const listener of listeners) listener({ type: 'removed', job: { ...foreground(), status: 'completed', detail: 'exit code: 0', finishedAt: Date.now() } })
  check(
    'B2g removed → 任务卡与面板快照一并离场',
    await settled(() => !jobRows(channel2).some(row => row.job?.id === 'bash-16')
      && !channel2.backgroundJobs.some(job => job.id === 'bash-16')),
    JSON.stringify({ rows: jobRows(channel2).map(row => row.job?.id), jobs: channel2.backgroundJobs.map(job => job.id) }),
  )

  // R3: an attached foreground job settling directly through the kernel bus
  // (awaited:false) is not a background toast; after detach() it notifies.
  const attachedJob = {
    id: 'bash-17', kind: 'bash', label: 'sleep 30', description: 'Foreground attached probe',
    attached: true, status: 'running' as const, startedAt: NOW, output: { total: 0, earliest: 0 },
  }
  shots.set('bash-17', attachedJob)
  for (const listener of listeners) listener({ type: 'registered', job: shots.get('bash-17') })
  check('B2h attached 前台任务不进名册',
    await settled(() => !channel2.backgroundJobs.some(job => job.id === 'bash-17')))
  const noticesBeforeAttached = channel2.notifications.length
  shots.set('bash-17', { ...attachedJob, status: 'completed', detail: 'exit code: 0', finishedAt: Date.now() })
  for (const listener of listeners) listener({ type: 'settled', job: shots.get('bash-17'), cause: 'producer', awaited: false })
  await Promise.resolve()
  check('B2h attached 直接收敛（awaited:false）不弹 toast',
    channel2.notifications.length === noticesBeforeAttached
      && !channel2.backgroundJobs.some(job => job.id === 'bash-17'),
    JSON.stringify(channel2.notifications.slice(noticesBeforeAttached).map(item => item.text)))

  const detachedJob = { ...attachedJob, id: 'bash-18', label: 'sleep 31', description: 'Foreground detached probe' }
  shots.set('bash-18', detachedJob)
  for (const listener of listeners) listener({ type: 'registered', job: shots.get('bash-18') })
  shots.set('bash-18', { ...detachedJob, attached: undefined })
  for (const listener of listeners) listener({ type: 'detached', job: shots.get('bash-18') })
  check('B2h detach 后任务出现在名册',
    await settled(() => channel2.backgroundJobs.some(job => job.id === 'bash-18' && job.attached === undefined)),
    JSON.stringify(channel2.backgroundJobs.map(job => ({ id: job.id, attached: job.attached }))))
  const noticesBeforeDetached = channel2.notifications.length
  shots.set('bash-18', { ...detachedJob, attached: undefined, status: 'completed', detail: 'exit code: 0', finishedAt: Date.now() })
  for (const listener of listeners) listener({ type: 'settled', job: shots.get('bash-18'), cause: 'producer', awaited: false })
  check('B2h detach 后收敛正常弹 toast 且标题用 description',
    await settled(() => channel2.notifications.length > noticesBeforeDetached
      && channel2.notifications.some(item => item.text.includes('bash-18') && item.text.includes('Foreground detached probe'))),
    JSON.stringify(channel2.notifications.slice(noticesBeforeDetached).map(item => item.text)))
}

// ---------------------------------------------------------------------------
// Group B10 — 前台 shell 不得先闪一张卡再撤（注册调用未返回时挂起）
// ---------------------------------------------------------------------------
console.log('--- B10: a card is held until the call that registered it returns ---')
{
  // 现场（标准模式，官方 dsh-tool-bash）：每次 bash 调用都先注册 job，工具自己
  // wait 收走终态后 remove。若在 registered 时立刻建卡，前台命令运行期间转录里
  // 就有两张同内容卡（Bash 工具卡 + 任务卡），随后任务卡又消失。前台与后台在
  // JobView 上无从区分，但「注册它的那次工具调用还没返回」是可判定的事实：卡
  // 挂起，调用返回（模型的 id 若存在就在这条工具结果里）时再出现；前台命令在
  // 调用返回前记录就被 remove 了，于是这张卡从头到尾不存在。
  const ctx10 = new Context()
  const provide10 = (ctx10 as unknown as { provide(name: string, value: unknown): void }).provide.bind(ctx10)
  const emit10 = (event: string, ...args: unknown[]) =>
    (ctx10 as unknown as { emit(event: string, ...args: unknown[]): void }).emit(event, ...args)
  provide10('agents', {
    get: () => undefined,
    create: () => Promise.resolve(makeHandle(makeAgent('agent-h', 'sess-h'))),
  })

  const shots10 = new Map<string, Record<string, unknown>>()
  const listeners10 = new Set<(event: Record<string, unknown>) => void>()
  let rosterReads = 0
  provide10('jobs', {
    list: () => { rosterReads += 1; return [...shots10.values()] },
    kill: () => 'requested',
    events: {
      subscribe: (_filter: unknown, listener: (event: Record<string, unknown>) => void) => {
        listeners10.add(listener)
        return () => { listeners10.delete(listener) }
      },
    },
  })
  const agent10 = makeAgent('agent-h', 'sess-h')
  const channel10 = createChannel(ctx10 as never, agent10 as never, {
    model: 'm0', cwd: '/tmp/demo', provider: 'p0', activity: false,
  })
  // 首绑的 afterBind 会 reanchor（清行 + 重读名册），在飞调用台账随之一并清空；
  // 先等它落地，后面的原始事件才落在稳定的绑定上。
  await settle(() => rosterReads >= 2)
  const fire10 = (event: Record<string, unknown>): void => { for (const listener of listeners10) listener(event) }
  const job10 = (id: string, label: string, status = 'running') =>
    ({ id, kind: 'bash', label, status, startedAt: NOW, output: { total: 0, earliest: 0 } })
  const rawCall = (callId: string, command: string): Record<string, unknown> =>
    ({ type: 'tool/call', data: { callId, name: 'bash', arguments: JSON.stringify({ command, description: 'x' }) } })
  const rawResult = (callId: string): Record<string, unknown> =>
    ({ type: 'tool/result', data: { message: { source: { callId }, content: [] } } })
  const hasRow10 = (id: string) => jobRows(channel10).some(row => row.job?.id === id)

  emit10('session/event', agent10.session, rawCall('cb1', 'grep -rn hold src'))
  shots10.set('bash-90', job10('bash-90', 'grep -rn hold src'))
  fire10({ type: 'registered', job: shots10.get('bash-90') })
  check('B10a 注册调用未返回：卡挂起，名册照收', await settled(() =>
    channel10.backgroundJobs.some(job => job.id === 'bash-90') && !hasRow10('bash-90')))

  shots10.set('bash-91', job10('bash-91', 'unrelated background work'))
  fire10({ type: 'registered', job: shots10.get('bash-91') })
  check('B10b 对不上任何在飞调用：立即建卡（不过度挂起）', await settled(() => hasRow10('bash-91')))

  emit10('session/event', agent10.session, rawResult('cb1'))
  check('B10c 调用返回：挂起的卡出现（后台 id 就在这条结果里）', await settled(() => hasRow10('bash-90')))

  // 前台命令：调用未返回期间内核就 remove 了记录 → 卡一次都不出现。
  emit10('session/event', agent10.session, rawCall('cb2', 'sleep 30'))
  shots10.set('bash-92', job10('bash-92', 'sleep 30'))
  fire10({ type: 'registered', job: shots10.get('bash-92') })
  check('B10d 前台命令注册：卡挂起', await settled(() =>
    channel10.backgroundJobs.some(job => job.id === 'bash-92') && !hasRow10('bash-92')))
  shots10.delete('bash-92')
  fire10({ type: 'removed', job: job10('bash-92', 'sleep 30', 'completed') })
  emit10('session/event', agent10.session, rawResult('cb2'))
  check('B10d removed 先到：卡从头到尾没出现，名册也清空', !hasRow10('bash-92')
    && !channel10.backgroundJobs.some(job => job.id === 'bash-92'),
  JSON.stringify({ rows: jobRows(channel10).map(row => row.job?.id), jobs: channel10.backgroundJobs.map(job => job.id) }))

  // 兜底：调用结果始终没来，但任务自己落定且无人 wait（模型会收到完成通知）
  // → 卡不再等调用。
  emit10('session/event', agent10.session, rawCall('cb4', 'no result ever'))
  shots10.set('bash-94', job10('bash-94', 'no result ever'))
  fire10({ type: 'registered', job: shots10.get('bash-94') })
  check('B10e 无结果的在飞调用：卡先挂起', await settled(() => !hasRow10('bash-94')))
  shots10.set('bash-94', { ...job10('bash-94', 'no result ever', 'completed'), detail: 'exit code: 0', finishedAt: Date.now() })
  fire10({ type: 'settled', job: shots10.get('bash-94'), cause: 'producer', awaited: false })
  check('B10e 无人收走的落定：卡出现（完成通知已把它交给模型）', await settled(() => hasRow10('bash-94')))

  // 同一命令的两个在飞调用：卡要等两个都返回（前者返回不代表它就是后台活）。
  emit10('session/event', agent10.session, rawCall('cc1', 'twin cmd'))
  emit10('session/event', agent10.session, rawCall('cc2', 'twin cmd'))
  shots10.set('bash-95', job10('bash-95', 'twin cmd'))
  fire10({ type: 'registered', job: shots10.get('bash-95') })
  check('B10f 同名双调用：卡挂起', await settled(() => !hasRow10('bash-95')))
  emit10('session/event', agent10.session, rawResult('cc1'))
  check('B10f 只返回一个：卡继续挂起', !hasRow10('bash-95'))
  emit10('session/event', agent10.session, rawResult('cc2'))
  check('B10f 两个都返回：卡出现', await settled(() => hasRow10('bash-95')))

  // 换会话：上一个会话没返回的调用不得继续按住新会话的同名命令。
  emit10('session/event', agent10.session, rawCall('cb3', 'stale cmd'))
  check('B10g /new 成功', (await channel10.newSession()) === true)
  shots10.set('bash-93', job10('bash-93', 'stale cmd'))
  fire10({ type: 'registered', job: shots10.get('bash-93') })
  check('B10g 换会话后旧的在飞调用不再挂起新卡', await settled(() => hasRow10('bash-93')))

  // 裁剪只能由注册表的 removed 驱动：store 自己的 JOBS_MAX_TRACKED 有界逐出
  // 只约束面板名册，被逐出的终态卡仍以冻结快照留在转录里。
  shots10.set('bash-96', { ...job10('bash-96', 'ancient done'), status: 'completed', detail: 'exit code: 0', finishedAt: NOW })
  fire10({ type: 'registered', job: shots10.get('bash-96') })
  check('B10h 旧终态卡先建卡', await settled(() => hasRow10('bash-96')))
  for (let i = 0; i < 40; i++) shots10.set(`bash-${100 + i}`, job10(`bash-${100 + i}`, `bulk ${i}`))
  fire10({ type: 'registered', job: shots10.get('bash-139') })
  check(
    'B10h 名册超上界逐出最旧终态：卡作为历史留在转录',
    await settled(() => !channel10.backgroundJobs.some(job => job.id === 'bash-96') && hasRow10('bash-96')),
    JSON.stringify({ roster: channel10.backgroundJobs.length, row: hasRow10('bash-96') }),
  )
}

// ---------------------------------------------------------------------------
// Group B3 — 会话换绑：订阅不得冻结在启动会话上
// ---------------------------------------------------------------------------
console.log('--- B3: session rebind (the roster must follow the binding) ---')
{
  // 现场：dsh-tui 启动先建一个全新会话，随后才恢复用户会话。jobs 投影在
  // 「服务注入」时 attach——那一刻若把订阅过滤器钉死成启动会话，内核之后会按
  // owner 丢弃全部事件，refresh 永不触发，面板永远停在 attach 时的空名册。
  const bootJob = { id: 'boot-job', kind: 'bash', label: 'boot work', status: 'running' as const, startedAt: 1 }
  const userJob = { id: 'user-job', kind: 'pwsh', label: 'user work', status: 'running' as const, startedAt: 2 }
  const calls: string[] = []
  const subs: Array<{ filter: Record<string, unknown>; listener: (event: Record<string, unknown>) => void }> = []
  const kernelJobs = {
    list(caller?: string) {
      calls.push(String(caller))
      if (caller === 'sess-boot') return [bootJob]
      if (caller === 'sess-user') return [userJob]
      return []
    },
    kill() {},
    readAt() { return { chunks: [], next: 0 } },
    events: {
      subscribe(filter: Record<string, unknown>, listener: (event: Record<string, unknown>) => void) {
        subs.push({ filter, listener })
        return () => {}
      },
    },
  }
  /** 内核投递口径：`ownerId !== filter.owner` 的事件直接丢弃。 */
  const emit = (event: Record<string, unknown>, ownerId: string): void => {
    for (const sub of subs) {
      if ('owner' in sub.filter && sub.filter.owner !== ownerId) continue
      sub.listener(event)
    }
  }
  let bound: { id: string } = { id: 'sess-boot' }
  const state = { backgroundJobs: [], rows: [], emit() {} }
  const projection = createJobProjection(
    () => state as never,
    {
      owner: { current: () => true, own: () => () => {} },
      notify: () => {},
      rowIds: { value: 0 },
      agent: () => bound as never,
      steer: () => {},
    },
  )
  const ids = (): string => projection.store.snapshot().map(job => job.id).join(',')
  projection.attach(kernelJobs as never)
  check('B3a 订阅不带 owner 过滤（带则换绑后事件全被内核丢弃）',
    subs.length === 1 && !('owner' in (subs[0]?.filter ?? {})), JSON.stringify(subs.map(sub => sub.filter)))
  check('B3b 挂载即按当前会话读名册', calls.length === 1 && calls[0] === 'sess-boot', calls.join(','))
  projection.reanchor()
  check('B3c 会话未变时 reanchor 不重复读（挂载只读一次）', calls.length === 1, calls.join(','))

  bound = { id: 'sess-user' }
  projection.reanchor()
  check('B3d 换绑后按新会话重读且旧名册被替换',
    calls.at(-1) === 'sess-user' && ids() === 'user-job', `${calls.join(',')} → ${ids()}`)

  const beforeEvent = calls.length
  emit({ type: 'registered', job: userJob }, 'sess-user')
  check('B3e 换绑后本会话事件仍能触发刷新（反证：订阅没被冻结）',
    calls.length === beforeEvent + 1 && calls.at(-1) === 'sess-user', calls.join(','))
  emit({ type: 'output', id: 'boot-job', total: 10 }, 'sess-other')
  check('B3f 他人会话的输出事件被围栏挡住（不崩、不污染名册）',
    calls.length === beforeEvent + 1 && ids() === 'user-job', `${calls.join(',')} → ${ids()}`)
}

// ---------------------------------------------------------------------------
// Group B11 — 换绑继承在飞调用：挂起台账从会话日志重建
// ---------------------------------------------------------------------------
console.log('--- B11: a rebind re-seeds the in-flight call ledger from the log ---')
{
  // 现场：会话 B 在后台跑着前台命令时被切回来（adopt/park 的活会话接管）。原始
  // 事件订阅是 per-bind 的，接管那一刻台账是空的，而 B 的名册里就有那个 job；
  // 若不从 B 自己的日志重建，卡会立刻建出来再等 removed 剪掉——就是被修掉的闪烁。
  const liveCall = {
    type: 'tool/call',
    data: { callId: 'adopt-1', name: 'bash', arguments: JSON.stringify({ command: 'adopted foreground' }) },
  }
  const jobOf = (id: string, label: string) => ({ id, kind: 'bash', label, status: 'running' as const, startedAt: 1 })
  const rosters: Record<string, ReturnType<typeof jobOf>[]> = {
    'sess-a': [jobOf('bash-201', 'session A work')],
    'sess-b': [jobOf('bash-200', 'adopted foreground')],
    'sess-c': [jobOf('bash-202', 'malformed log check')],
  }
  const subs: Array<(event: Record<string, unknown>) => void> = []
  let bound: { id: string } = { id: 'sess-a' }
  const kernelJobs = {
    list: () => [...rosters[bound.id] ?? []],
    kill() {},
    readAt() { return { chunks: [], next: 0 } },
    events: {
      subscribe(_filter: unknown, listener: (event: Record<string, unknown>) => void) {
        subs.push(listener)
        return () => {}
      },
    },
  }
  let log: unknown[] = []
  const state = { backgroundJobs: [], rows: [] as Array<{ kind: string; job?: { id?: string } }>, emit() {} }
  const projection = createJobProjection(
    () => state as never,
    {
      owner: { current: () => true, own: () => () => {} },
      notify: () => {},
      rowIds: { value: 0 },
      agent: () => bound as never,
      steer: () => {},
      history: () => log as never,
    },
  )
  projection.attach(kernelJobs as never)
  const jobRowIds = (): string => state.rows.filter(row => row.kind === 'job').map(row => row.job?.id).join(',')
  check('B11a 绑定会话 A：名册里的 job 正常建卡', jobRowIds() === 'bash-201', jobRowIds())

  bound = { id: 'sess-b' }
  log = [liveCall]
  projection.reanchor()
  check(
    'B11b 换绑到在跑前台命令的会话：日志种子让卡继续挂起（不建新行）',
    !jobRowIds().includes('bash-200') && projection.store.snapshot().some(job => job.id === 'bash-200'),
    `rows=[${jobRowIds()}] roster=${projection.store.snapshot().map(job => job.id).join(',')}`,
  )

  projection.onSessionEvent({ type: 'tool/result', data: { message: { source: { callId: 'adopt-1' } } } })
  check('B11c 该调用的结果到达：卡出现', jobRowIds().includes('bash-200'), jobRowIds())

  // 日志里的事件形状不合契约时不得抛出，也不得凭空挂起（收窄后当无调用处理）。
  bound = { id: 'sess-c' }
  log = [{ type: 'tool/call', data: { arguments: '{"command":"no id"}' } }, { nope: true }]
  projection.reanchor()
  check('B11d 畸形日志事件被忽略且照常建卡', jobRowIds().includes('bash-202'), jobRowIds())
}

// Group B12 — description priority data and attached→detached lifecycle.
console.log('--- B12: description propagation and attached foreground lifecycle ---')
{
  const ctx = new Context()
  const provide = (ctx as unknown as { provide(name: string, value: unknown): void }).provide.bind(ctx)
  const initial = makeAgent('agent-desc', 'sess-desc')
  provide('agents', { get: () => undefined, create: () => Promise.resolve(makeHandle(makeAgent('agent-desc-b', 'sess-desc-b'))) })
  const fake = makeFakeJobs(() => initial.id)
  provide('jobs', fake.runtime)
  const channel = createChannel(ctx as never, initial as never, {
    model: 'm0', cwd: '/tmp/demo', provider: 'p0', activity: false,
  })
  const jobIds = (): string => channel.backgroundJobs.map(job => job.id).join(',')
  const cardIds = (): string => jobRows(channel).map(row => row.job?.id ?? '').join(',')

  fake.register({
    id: 'bash-desc', kind: 'bash', label: 'pnpm build',
    description: 'Build workspace packages', status: 'running', startedAt: NOW,
  })
  check('B12 description 随快照投影到 backgroundJobs 与卡片',
    await settled(() => channel.backgroundJobs[0]?.description === 'Build workspace packages'
      && jobRows(channel)[0]?.job?.description === 'Build workspace packages'),
    JSON.stringify({ state: channel.backgroundJobs, card: jobRows(channel)[0]?.job }))
  check('B12 卡片文本摘要使用 description', jobRows(channel)[0]?.text === 'Build workspace packages', String(jobRows(channel)[0]?.text))

  fake.update({
    id: 'bash-desc', kind: 'bash', label: 'pnpm build',
    description: 'Rebuild workspace packages', status: 'running', startedAt: NOW,
  })
  check('B12 description 变化刷新卡片与状态',
    await settled(() => jobRows(channel)[0]?.job?.description === 'Rebuild workspace packages'),
    JSON.stringify(jobRows(channel)[0]?.job))

  // A foreground job registered as attached stays out of the roster and cards
  // until detach() drops the flag; then one refresh makes it appear.
  fake.register({
    id: 'bash-fg', kind: 'bash', label: 'sleep 1', description: 'Foreground probe',
    attached: true, status: 'running', startedAt: NOW + 1,
  })
  check('B12 attached 前台任务在 detach 前不出现在名册与转录卡',
    await settled(() => !jobIds().includes('bash-fg') && !cardIds().includes('bash-fg')),
    `roster=[${jobIds()}] cards=[${cardIds()}]`)

  fake.update({
    id: 'bash-fg', kind: 'bash', label: 'sleep 1', description: 'Foreground probe',
    status: 'running', startedAt: NOW + 1,
  })
  check('B12 attached→detached 后任务出现在名册与转录卡',
    await settled(() => jobIds().includes('bash-fg') && cardIds().includes('bash-fg')
      && channel.backgroundJobs.some(job => job.id === 'bash-fg' && job.attached === undefined)),
    `roster=[${jobIds()}] cards=[${cardIds()}]`)

  // R3: an attached foreground job settling directly never toasts; after
  // detach() its settlement notifies with the description title (Q2).
  const noticesBeforeAttached = channel.notifications.length
  fake.register({
    id: 'bash-fg-settle', kind: 'bash', label: 'true', description: 'Foreground settle probe',
    attached: true, status: 'running', startedAt: NOW + 2,
  })
  await Promise.resolve()
  fake.update({
    id: 'bash-fg-settle', kind: 'bash', label: 'true', description: 'Foreground settle probe',
    attached: true, status: 'completed', detail: 'exit code: 0', startedAt: NOW + 2, finishedAt: NOW + 3,
  })
  await Promise.resolve()
  check('B12 attached 前台任务直接完成不弹 toast',
    channel.notifications.length === noticesBeforeAttached,
    JSON.stringify(channel.notifications.slice(noticesBeforeAttached).map(item => item.text)))

  fake.register({
    id: 'bash-fg-done', kind: 'bash', label: 'pnpm test', description: 'Run foreground tests',
    attached: true, status: 'running', startedAt: NOW + 4,
  })
  await Promise.resolve()
  fake.update({
    id: 'bash-fg-done', kind: 'bash', label: 'pnpm test', description: 'Run foreground tests',
    status: 'running', startedAt: NOW + 4,
  })
  check('B12 detach 后任务出现在名册与转录卡',
    await settled(() => jobIds().includes('bash-fg-done') && cardIds().includes('bash-fg-done')),
    `roster=[${jobIds()}] cards=[${cardIds()}]`)
  fake.update({
    id: 'bash-fg-done', kind: 'bash', label: 'pnpm test', description: 'Run foreground tests',
    status: 'completed', detail: 'exit code: 0', startedAt: NOW + 4, finishedAt: NOW + 5,
  })
  check('B12 detach 后完成正常弹 toast 且标题用 description',
    await settled(() => channel.notifications.some(item => item.text.includes('bash-fg-done')
      && item.text.includes('Run foreground tests'))),
    JSON.stringify(channel.notifications.map(item => item.text)))
}

// ---------------------------------------------------------------------------
// Group C — 渲染冒烟
// ---------------------------------------------------------------------------
console.log('--- C: render smoke ---')
const COLS = 70
const ROWS = 24
class FakeStdout extends Writable {
  columns = COLS
  rows = ROWS
  isTTY = true
  constructor(private term: InstanceType<typeof XTerm>, columns = COLS) { super(); this.columns = columns }
  _write(chunk: unknown, _encoding: BufferEncoding, callback: () => void): void {
    this.term.write(String(chunk), callback)
  }
}
class Input extends PassThrough {
  isTTY = true
  setRawMode(): this { return this }
  ref(): this { return this }
  unref(): this { return this }
}
async function withTerminal(
  make: () => React.ReactNode,
  run: (screen: () => string, rerender: (node: React.ReactNode) => void, stdin: Input) => Promise<void>,
  cols = COLS,
): Promise<void> {
  const term = new XTerm({ cols, rows: ROWS, scrollback: 0, allowProposedApi: true })
  const stdout = new FakeStdout(term, cols) as unknown as NodeJS.WriteStream
  const stdin = new Input()
  const instance = await render(make(), {
    stdout,
    stdin: stdin as unknown as NodeJS.ReadStream,
    exitOnCtrlC: false,
    patchConsole: false,
  })
  const screen = (): string =>
    Array.from({ length: ROWS }, (_, y) => term.buffer.active.getLine(y)?.translateToString(true) ?? '').join('\n')
  try {
    await run(screen, node => instance.rerender(node), stdin)
  } finally {
    await instance.unmount()
    term.dispose()
  }
}

const runningJob = {
  id: 'pwsh-1', kind: 'pwsh', label: 'gh run watch 42', status: 'running' as const,
  command: 'gh pr checks --watch 42',
  startedAt: Date.now() - 65_000, outputLines: [{ text: 'build step 1 ok' }, { text: 'build step 2 ok' }],
}
await withTerminal(
  () => React.createElement(JobCard, { job: runningJob, marginTopOnTurn: false }),
  async screen => {
    // 固定窗:待迁移 一个 sleep 服务同一快照上的多条正/负混合断言，
    // 迁移需把全部条件合进一个 settled 谓词并在其中捕获快照，非平凡改写。
    await sleep(150)
    const text = screen()
    check('C1 运行卡头含 id/label', text.includes('pwsh-1') && text.includes('gh run watch 42'))
    check('C1 瀑布呈现镜像输出', text.includes('build step 1 ok') && text.includes('build step 2 ok'))
  },
)
await withTerminal(
  () => React.createElement(JobCard, {
    job: { ...runningJob, outputLines: [] },
    marginTopOnTurn: false,
  }),
  async screen => {
    // 固定窗:待迁移 一个 sleep 服务同一快照上的多条正/负混合断言，
    // 迁移需把全部条件合进一个 settled 谓词并在其中捕获快照，非平凡改写。
    await sleep(150)
    const text = screen()
    check(
      'C1 无输出时仅保留任务头和命令行',
      text.includes('gh run watch 42') && text.split('\n').filter(line => line.trim() !== '').length === 2,
      text.split('\n').slice(0, 3).join('|'),
    )
  },
)
await withTerminal(
  () => React.createElement(JobCard, {
    job: { ...runningJob, status: 'completed' as const, detail: 'exit code: 0', finishedAt: Date.now() },
    marginTopOnTurn: false,
  }),
  async screen => {
    // 固定窗:待迁移 一个 sleep 服务同一快照上的多条正/负混合断言，
    // 迁移需把全部条件合进一个 settled 谓词并在其中捕获快照，非平凡改写。
    await sleep(150)
    const text = screen()
    check('C2 落定卡仍保留尾两行输出', text.includes('build step 1 ok') && text.includes('build step 2 ok'))
    check('C2 落定卡头含 exit detail', text.includes('exit code: 0'))
  },
)
await withTerminal(
  () => React.createElement(JobsPanel, {
    jobs: [
      runningJob,
      { id: 'bash-2', kind: 'bash', label: 'pnpm build', status: 'completed' as const, detail: 'exit code: 0', startedAt: NOW - 90_000, finishedAt: NOW - 1000, outputLines: [] },
    ],
    onClose: () => {},
    onKill: () => {},
  }),
  async screen => {
    // 固定窗:待迁移 一个 sleep 服务同一快照上的多条正/负混合断言，
    // 迁移需把全部条件合进一个 settled 谓词并在其中捕获快照，非平凡改写。
    await sleep(150)
    const text = screen()
    check('C3 面板标题与两行任务', text.includes('Background Jobs') && text.includes('pwsh-1') && text.includes('bash-2'))
    check('C3 面板含操作提示', text.includes('press k twice'), text.split('\n').at(-3) ?? '')
    // 聚焦第一行（默认）→ 详情块展开：完整任务名 + 开始时间 + 输出尾巴。
    check('C3 聚焦行详情含完整任务名与开始时间', text.includes('gh run watch 42') && text.includes('started'), text.split('\n').slice(0, 8).join('|'))
    check('C3 聚焦行详情含完整命令', text.split('\n').some(line => line.includes('│ ') && line.includes('gh pr checks --watch 42')), text.split('\n').slice(0, 8).join('|'))
    check('C3 聚焦行详情含镜像输出尾巴', text.includes('build step 1 ok') && text.includes('build step 2 ok'))
    // 非聚焦行不展开详情（bash-2 无输出 → 其无输出提示也不应出现）。
    check('C3 非聚焦行无详情块', !text.includes('no mirrored output yet'))
  },
)

await withTerminal(
  () => React.createElement(JobsPanel, {
    jobs: [
      runningJob,
      { id: 'bash-2', kind: 'bash', label: 'pnpm build', status: 'completed' as const, detail: 'exit code: 0', startedAt: NOW - 90_000, finishedAt: NOW - 1000, outputLines: [] },
      { id: 'subagent-3', kind: 'subagent', label: 'review the regressions', status: 'running' as const, startedAt: NOW - 10_000, outputLines: [] },
    ],
    initialFocusId: 'subagent-3',
    onClose: () => {},
    onKill: () => {},
  }),
  async screen => {
    await sleep(150) // 固定窗:探针 C4 渲染落定（initialFocusId 聚焦行渲染）
    const text = screen()
    const rows = text.split('\n')
    check(
      'C4 initialFocusId 聚焦指定任务（非首行）',
      rows.some(line => line.includes('review the regressions') && line.includes('❯')),
      rows.filter(line => line.includes('❯') || line.includes('subagent-3')).join('|'),
    )
    check(
      'C4 默认首行不被聚焦',
      !rows.some(line => line.includes('pwsh-1') && line.includes('❯')),
      rows.filter(line => line.includes('pwsh-1')).join('|'),
    )
  },
)

await withTerminal(
  () => React.createElement(JobsPanel, {
    jobs: [runningJob],
    initialFocusId: 'gone-job',
    onClose: () => {},
    onKill: () => {},
  }),
  async screen => {
    await sleep(150) // 固定窗:探针 C4 渲染落定（回退首行用例）
    const text = screen()
    check('C4 未知 initialFocusId 回退首行', text.includes('❯') && text.includes('pwsh-1'))
  },
)

// C5 — description 优先摘要 + 原始命令退居展开/次行；空白回退既有 label 行为。
console.log('--- C5: job description priority and blank fallback ---')
{
  const described = {
    ...runningJob,
    label: 'gh run watch 42',
    description: 'Watch CI checks',
    command: 'gh pr checks --watch 42',
    outputLines: [] as Array<{ text: string }>,
  }
  await withTerminal(
    () => React.createElement(JobCard, { job: described, marginTopOnTurn: false }),
    async screen => {
      check('C5 折叠任务卡显示 description，原始命令退居展开详情',
        await settled(() => screen().includes('Watch CI checks'))
          && !screen().includes('gh pr checks --watch 42'),
        screen().split('\n').slice(0, 4).join('|'))
    },
  )
  await withTerminal(
    () => React.createElement(JobCard, { job: described, expanded: true, marginTopOnTurn: false }),
    async screen => {
      check('C5 展开任务卡同时给出 description 与原始命令',
        await settled(() => screen().includes('Watch CI checks') && screen().includes('gh pr checks --watch 42')),
        screen().split('\n').slice(0, 5).join('|'))
    },
  )
  await withTerminal(
    () => React.createElement(JobCard, {
      job: { ...described, description: '   ' },
      expanded: true,
      marginTopOnTurn: false,
    }),
    async screen => {
      await settled(() => screen().includes('gh run watch 42'))
      const text = screen()
      check('C5 空白 description 完全回退既有 label 行为（不显示原始命令）',
        text.includes('gh run watch 42') && !text.includes('gh pr checks --watch 42')
          && !text.includes('Watch CI checks'),
        text.split('\n').slice(0, 5).join('|'))
    },
  )

  await withTerminal(
    () => React.createElement(JobsPanel, {
      jobs: [described, { id: 'bash-2', kind: 'bash', label: 'pnpm build', status: 'completed' as const, startedAt: NOW - 10_000, outputLines: [] }],
      onClose: () => {},
      onKill: () => {},
    }),
    async screen => {
      await settled(() => screen().includes('Watch CI checks'))
      const text = screen()
      check('C5 全屏面板行标题显示 description，聚焦详情保留原始命令',
        text.includes('Watch CI checks')
          && text.split('\n').some(line => line.includes('│ ') && line.includes('gh pr checks --watch 42')),
        text.split('\n').slice(0, 8).join('|'))
    },
  )
  await withTerminal(
    () => React.createElement(JobsPanel, {
      jobs: [described, { id: 'bash-2', kind: 'bash', label: 'pnpm build', status: 'completed' as const, startedAt: NOW - 10_000, outputLines: [] }],
      variant: 'panel',
      initialFocusId: 'bash-2',
      onKill: () => {},
    }),
    async screen => {
      await settled(() => screen().includes('Watch CI checks'))
      const lines = screen().split('\n')
      const title = lines.findIndex(line => line.includes('Watch CI checks'))
      const command = lines.findIndex(line => line.includes('gh pr checks'))
      check('C5 侧栏面板非聚焦行：行标题为 description，原始命令在次行',
        title >= 0 && command > title && lines[command]?.trimStart().startsWith('│ '),
        lines.slice(0, 8).join('|'))
    },
    48,
  )
  await withTerminal(
    () => React.createElement(JobsPanel, {
      jobs: [{ ...described, description: '   ' }],
      onClose: () => {},
      onKill: () => {},
    }),
    async screen => {
      await settled(() => screen().includes('gh run watch 42'))
      const text = screen()
      check('C5 空白 description 的面板回退既有 label 标题与命令详情',
        text.includes('gh run watch 42')
          && text.split('\n').some(line => line.includes('│ ') && line.includes('gh pr checks --watch 42')),
        text.split('\n').slice(0, 8).join('|'))
    },
  )
}

// G16 — side-panel rows put each command under its fixed id/status header.
console.log('--- G16: panel commands wrap below the job header ---')
{
  const tail = 'PANEL-COMMAND-TAIL'
  const label = 'pwsh -Command ' + 'Write-Output long-command-segment; '.repeat(3) + tail
  for (const cols of [28, 34]) {
    await withTerminal(
      () => React.createElement(JobsPanel, {
        jobs: [{ ...runningJob, label, command: label }],
        variant: 'panel',
        onClose: (): void => {},
        onKill: (): void => {},
      }),
      async (screen, _rerender, stdin) => {
        await sleep(150) // 固定窗:探针 G16 面板行布局落定
        check('G16 ' + cols + ' columns: command folds by default', !screen().includes(tail) && screen().includes('Write-Output'), screen().split('\n').slice(0, 7).join('|'))
        stdin.write('e')
        await settled(() => screen().includes(tail))
        const lines = screen().split('\n')
        const header = lines.findIndex(line => line.includes('pwsh-1'))
        const command = lines.findIndex(line => line.includes('Write-Output'))
        check('G16 ' + cols + ' columns: command tail remains visible', screen().includes(tail), lines.slice(0, 8).join('|'))
        check('G16 ' + cols + ' columns: command starts below its id row', command > header && lines[command]?.trimStart().startsWith('│ ') && !screen().includes('⎿'), JSON.stringify(lines.slice(header, command + 2)))
      },
      cols,
    )
  }
}

console.log('--- G17: the job panel keeps all twenty-five script rows ---')
{
  const command = 'pwsh -Command "' + Array.from({ length: 25 }, (_, index) => 'PANEL-SCRIPT-' + String(index + 1).padStart(2, '0')).join('\n') + '"'
  await withTerminal(
    () => React.createElement(JobsPanel, { jobs: [{ ...runningJob, label: 'long script', command, outputLines: [] }], variant: 'panel', onKill: () => {} }),
    async (screen, _rerender, stdin) => {
      check('G17 panel: script begins folded at its first statement', await settled(() => screen().includes('PANEL-SCRIPT-01')) && !screen().includes('PANEL-SCRIPT-02'))
      stdin.write('e')
      await settle(() => screen().includes('PANEL-SCRIPT-02'))
      for (let row = 0; row < 16; row++) {
        stdin.write('\x1b[B')
        await sleep(30) // 固定窗:pacing 逐次滚动，按键和渲染不合并
      }
      check('G17 panel: expanded script remains complete after scrolling', await settled(() => screen().includes('PANEL-SCRIPT-25')) && !screen().includes('open jobs for all'), screen().split('\n').slice(-14).join('|'))
    },
  )
}

// ---------------------------------------------------------------------------
// Group D — 按键归属：/jobs 面板打开时 Esc 关面板，不得同时中断对话
// ---------------------------------------------------------------------------
console.log('--- D: /jobs panel owns Esc ---')
{
  const cancelled: string[] = []
  const panelJob = {
    id: 'pwsh-7', kind: 'pwsh', label: 'gh run watch 42', status: 'running' as const,
    command: 'gh pr checks --watch 42', startedAt: NOW - 5_000, outputLines: [],
  }
  const channel: Record<string, unknown> = {
    version: 0,
    rows: [],
    status: 'idle',
    sessionTitle: 'jobs esc probe',
    agentId: 'probe',
    provider: 'deepseek',
    model: 'deepseek-v4-pro',
    tokens: { input: 0, output: 0 },
    cwd: '/tmp/demo',
    displayCwd: '/tmp/demo',
    // /jobs 是 idle-only 的指挥行（working 时 Enter 走插话），所以初始为 idle：
    // 面板先打开，再让回合变成在跑（点转录任务卡进面板、或面板开着时回合起跑），
    // 这正是 bug 的现场——面板开着 + 回合在跑。
    working: false,
    spinnerMode: 'idle',
    responseChars: 0,
    activeToolCount: 0,
    mode: { id: 'default', plan: false },
    modeIndex: 0,
    cycleMode(): void {},
    turnStart: NOW,
    lastUserText: '',
    pending: [],
    commandList: [{ name: 'jobs', description: 'Show background jobs of this session' }],
    commandCompletions: () => [{
      name: 'jobs',
      description: 'Show background jobs of this session',
      replacement: '/jobs',
      commandLine: '/jobs',
    }],
    notifications: [],
    activityEnabled: false,
    activityFrames: [],
    backgroundJobs: [panelJob],
    jobControl: { kill: () => true },
    subscribe: () => () => {},
    submit: (): void => {},
    cancel: (): void => { cancelled.push('cancel') },
    clear: (): void => {},
    notify: (): void => {},
    listModels: () => Promise.resolve([]),
    listSessions: () => [],
    setResumeTarget: (): void => {},
    stageImage: () => Promise.resolve(''),
    listSubagents: () => Promise.resolve([]),
    lastUsage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
    contextWindow: 1_000_000,
    contextSegments: { system: 0, prompt: 0, assistant: 0, thinking: 0, tools: 0 },
    tps: undefined,
    tpsSamples: [],
    reasoningEffort: 'high',
    agentPreset: 'standard',
  }

  await withTerminal(
    () => React.createElement(Chat, {
      channel: channel as never,
      questionStore: new QuestionStore() as never,
      onExit: () => {},
      fullscreen: true,
      trajectorySeen: true,
    }),
    async (screen, _rerender, stdin) => {
      // 等首帧上屏（等待后操作 → settle）再发键。
      await settle(() => screen().includes('❯'))
      // 打开面板：整行一次写入 → PromptInput 直接派发 /jobs。
      stdin.write('/jobs\r')
      check('D1 /jobs 打开后台任务面板', await settled(() => screen().includes('Background Jobs')), screen().split('\n')[0] ?? '')
      // 面板开着时回合起跑（字段按 key 时实时读取，无需重渲染）。
      channel.working = true
      channel.status = 'working'
      channel.spinnerMode = 'working'
      check('D1 面板已打开时回合在跑且未被打断', cancelled.length === 0)
      // Esc：面板拥有键盘 → 只关面板（等待后断言 → settled 把终值直接交给 check）。
      stdin.write('\x1b')
      check('D2 面板打开时 Esc 关闭面板', await settled(() => !screen().includes('Background Jobs')), screen().split('\n')[0] ?? '')
      check('D2 同一次 Esc 不中断对话', cancelled.length === 0, JSON.stringify(cancelled))
      // 反证：无面板时同一个 Esc 仍需中断，证明 D2 不是"Esc 根本没送达"。
      const before = cancelled.length
      stdin.write('\x1b')
      check('D3 面板关闭后 Esc 恢复中断对话', await settled(() => cancelled.length === before + 1), JSON.stringify(cancelled))
    },
  )
}

// ---------------------------------------------------------------------------
// Group E — 侧栏形态的列宽分配纯函数（panel variant 的行网格契约）
// ---------------------------------------------------------------------------
console.log('--- E: panel-variant column allocation ---')
{
  const full = resolveJobsRowColumns(52)
  check('E1 宽面板（52）三列全开', full.showProgress && full.showDuration && full.showStatus && full.idWidth === 9 && full.statusWidth === 9 && !full.labelWrap)
  const mid46 = resolveJobsRowColumns(46)
  check('E1 中宽面板（46）无进度列、有时长与状态', !mid46.showProgress && mid46.showDuration && mid46.showStatus)
  if (false) { const full2 = resolveJobsRowColumns(46)
  check('E1 宽面板旧断言已迁移', false) }
  const mid = resolveJobsRowColumns(38)
  check('E1 中等面板（38）无进度列、有时长与状态', !mid.showProgress && mid.showDuration && mid.showStatus)
  const narrow = resolveJobsRowColumns(30)
  check('E1 窄面板（30）省略时长列、保留状态列', !narrow.showProgress && !narrow.showDuration && narrow.showStatus)
  const min = resolveJobsRowColumns(28)
  check('E1 minColumns=28 仍有状态列', min.showStatus && !min.showProgress && !min.showDuration)
}

if (failed > 0) {
  console.error(`\n${failed} check(s) failed`)
  process.exit(1)
}
console.log('\nALL PASS')
