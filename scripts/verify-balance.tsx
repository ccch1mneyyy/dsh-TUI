/**
 * /balance 与状态栏花费估算回归。
 *
 * Part A —— 两个纯函数模块（不发真实网络请求）：
 *  - fetchBalance（src/deepseekBalance.ts）：余额接口响应解析（多币种、
 *    字符串数字、is_available）、失败分类（401 / HTTP / 网络 / 非法响应 /
 *    空 key）、baseUrl 拼接、超时；
 *  - deepseekPricing（src/deepseekPricing.ts）：官方单价表匹配（最长前缀）、
 *    高峰/空闲时段（北京时间边界）、缓存命中计价、未知模型与零 token 不估算、
 *    官方 provider 判定。
 *
 * Part B —— 真实 Chat 中的 /balance 交互（xterm headless）：
 *  - 输入 /balance 触发恰好一次 balanceInfo，摘要行出现；
 *  - hover 摘要行展开明细（币种拆分、token/花费估算、刷新与关闭 chip）；
 *  - 点击摘要行重新查询；点击 × 关闭报告；
 *  - 失败态（认证失败）摘要与 hover 原因展示。
 *
 * Run: node --import tsx/esm scripts/verify-balance.tsx
 */
import './lib/fake-home.mjs' // must stay first: DATA_DIR resolves at import time
process.env.FORCE_COLOR = '3'
process.env.DSH_TUI_THEME = 'dark'
process.env.DSH_TUI_LANG = 'zh'

const [
  { PassThrough, Writable },
  React,
  { Terminal: XTerm },
  { render, AlternateScreen },
  { Chat },
  { setLang },
  { settle, screenHas, findText, viewportLines, sleep },
  { stringWidth },
  { fetchBalance },
  { estimateSessionCostCny, estimateSessionCostSplitCny, estimateCostFromBucketsCny, isDeepSeekOfficialProvider, isPeakHour, priceForModel },
] = await Promise.all([
  import('node:stream'),
  import('react'),
  import('@xterm/headless'),
  import('../src/ui.js'),
  import('../src/screens/Chat.js'),
  import('../src/i18n.js'),
  import('./lib/term-test.mjs'),
  import('../src/ink/stringWidth.js'),
  import('../src/deepseekBalance.js'),
  import('../src/deepseekPricing.js'),
])

let failures = 0
function check(name: string, condition: boolean, detail = ''): void {
  console.log(`${condition ? 'PASS' : 'FAIL'}: ${name}${detail === '' ? '' : `  (${detail})`}`)
  if (!condition) failures += 1
}

// ═══════════════════════════ Part A：纯函数逻辑 ═══════════════════════════

// --- fetchBalance：响应解析 ---

{
  const result = await fetchBalance('sk-test', {
    fetchImpl: async () => new Response(JSON.stringify({
      is_available: true,
      balance_infos: [
        { currency: 'CNY', total_balance: '110.00', granted_balance: '10.00', topped_up_balance: '100.00' },
        { currency: 'USD', total_balance: '5.5', granted_balance: '0', topped_up_balance: '5.5' },
      ],
    }), { status: 200, headers: { 'content-type': 'application/json' } }),
  })
  check('fetchBalance 成功解析多币种', result.ok, JSON.stringify(result))
  if (result.ok) {
    check('fetchBalance is_available=true', result.isAvailable === true)
    check('fetchBalance 币种数量', result.balances.length === 2)
    const cny = result.balances[0]
    check('fetchBalance 字符串数字转数值', cny?.total === 110 && cny?.granted === 10 && cny?.toppedUp === 100, JSON.stringify(cny))
    check('fetchBalance 币种名', cny?.currency === 'CNY')
  }
}

{
  const result = await fetchBalance('sk-test', {
    fetchImpl: async () => new Response(JSON.stringify({
      is_available: false,
      balance_infos: [{ currency: 'CNY', total_balance: '0.00', granted_balance: '0.00', topped_up_balance: '0.00' }],
    }), { status: 200 }),
  })
  check('fetchBalance is_available=false', result.ok && !result.isAvailable, JSON.stringify(result))
}

// --- fetchBalance：失败分类 ---

{
  const result = await fetchBalance('sk-test', {
    fetchImpl: async () => new Response('unauthorized', { status: 401 }),
  })
  check('fetchBalance 401 → unauthorized', !result.ok && result.reason === 'unauthorized' && result.status === 401, JSON.stringify(result))
}

{
  const result = await fetchBalance('sk-test', {
    fetchImpl: async () => new Response('boom', { status: 500 }),
  })
  check('fetchBalance 500 → http', !result.ok && result.reason === 'http' && result.status === 500, JSON.stringify(result))
}

{
  const result = await fetchBalance('sk-test', {
    fetchImpl: async () => { throw new TypeError('ECONNREFUSED') },
  })
  check('fetchBalance 网络异常 → network', !result.ok && result.reason === 'network', JSON.stringify(result))
}

{
  const result = await fetchBalance('sk-test', {
    fetchImpl: async () => new Response('<html>not json</html>', { status: 200 }),
  })
  check('fetchBalance 非 JSON → invalid', !result.ok && result.reason === 'invalid', JSON.stringify(result))
}

{
  const result = await fetchBalance('sk-test', {
    fetchImpl: async () => new Response(JSON.stringify({ is_available: true }), { status: 200 }),
  })
  check('fetchBalance 缺 balance_infos → invalid', !result.ok && result.reason === 'invalid', JSON.stringify(result))
}

{
  const result = await fetchBalance('sk-test', {
    fetchImpl: async () => new Response(JSON.stringify({
      is_available: true,
      balance_infos: [{ currency: 'CNY', total_balance: 'abc', granted_balance: '1', topped_up_balance: '2' }],
    }), { status: 200 }),
  })
  check('fetchBalance 非法数字 → invalid', !result.ok && result.reason === 'invalid', JSON.stringify(result))
}

{
  const result = await fetchBalance('', { fetchImpl: async () => new Response('{}', { status: 200 }) })
  check('fetchBalance 空 key → no-key（不发请求）', !result.ok && result.reason === 'no-key', JSON.stringify(result))
}

{
  let calledUrl = ''
  const result = await fetchBalance('sk-test', {
    baseUrl: 'https://mirror.example.com/',
    fetchImpl: async (url) => {
      calledUrl = String(url)
      return new Response(JSON.stringify({ is_available: true, balance_infos: [] }), { status: 200 })
    },
  })
  check('fetchBalance baseUrl 拼接去尾斜杠', result.ok && calledUrl === 'https://mirror.example.com/user/balance', calledUrl)
}

{
  // 永不 resolve 的 fetch + 50ms 超时 → network。fake fetch 与真实
  // fetch 一样尊重 AbortSignal：abort 时 reject（AbortError）。
  const result = await fetchBalance('sk-test', {
    timeoutMs: 50,
    fetchImpl: (_url, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        reject(new DOMException('Aborted', 'AbortError'))
      })
    }),
  })
  check('fetchBalance 超时 → network', !result.ok && result.reason === 'network', JSON.stringify(result))
}

// --- deepseekPricing：时段判断（北京时间） ---

// 北京 = UTC+8：北京 2026-08-17（周一）10:00 = UTC 02:00
const mondayPeak = new Date('2026-08-17T02:00:00Z')
check('isPeakHour 周一北京 10:00 → 高峰', isPeakHour(mondayPeak))
check('isPeakHour 周一北京 13:00 → 空闲', !isPeakHour(new Date('2026-08-17T05:00:00Z')))
check('isPeakHour 周一北京 08:00 → 空闲', !isPeakHour(new Date('2026-08-17T00:00:00Z')))
check('isPeakHour 周一北京 15:00 → 高峰', isPeakHour(new Date('2026-08-17T07:00:00Z')))
check('isPeakHour 周五北京 17:59 → 高峰', isPeakHour(new Date('2026-08-21T09:59:00Z')))
check('isPeakHour 周五北京 18:00 → 空闲', !isPeakHour(new Date('2026-08-21T10:00:00Z')))
check('isPeakHour 周六北京 10:00 → 空闲', !isPeakHour(new Date('2026-08-22T02:00:00Z')))
check('isPeakHour 周六北京 15:00 → 空闲', !isPeakHour(new Date('2026-08-22T07:00:00Z')))
check('isPeakHour 周日北京 10:00 → 空闲', !isPeakHour(new Date('2026-08-23T02:00:00Z')))

// --- deepseekPricing：单价匹配 ---

{
  const flash = priceForModel('deepseek-v4-flash')
  check('priceForModel 精确匹配 flash（#857 Flash 价）', flash !== undefined && flash.output[1] === 8.0
    && flash.inputMiss[1] === 2.0 && flash.inputHit[1] === 0.04, JSON.stringify(flash))
  const vision = priceForModel('deepseek-v4-flash-vision-exp')
  check('priceForModel 最长前缀匹配 vision（flash 价）', vision !== undefined && vision.output[1] === 8.0
    && vision.inputMiss[1] === 2.0, JSON.stringify(vision))
  const pro = priceForModel('deepseek-v4-pro')
  check('priceForModel v4-pro 仍在售（官方现价）', pro !== undefined && pro.output[1] === 27.0
    && pro.inputMiss[1] === 9.0 && pro.inputHit[1] === 0.30, JSON.stringify(pro))
  check('priceForModel 未知模型', priceForModel('gpt-4o') === undefined)
}

// --- deepseekPricing：估算（高峰/空闲分桶） ---

/** 构造分桶 token 的快捷方式。 */
const buckets = (peak: Partial<import('../src/deepseekPricing.js').CostTokenTotals>, idle: Partial<import('../src/deepseekPricing.js').CostTokenTotals> = {}) => ({
  peak: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ...peak },
  idle: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ...idle },
})

{
  // 高峰桶 1M 输入（未命中）→ 2.0 元（#857 Flash 高峰未命中价）
  const cost = estimateSessionCostCny(buckets({ input: 1_000_000 }), 'deepseek-v4-flash')
  check('估算 高峰桶 1M 输入未命中 = 2.0', cost !== undefined && Math.abs(cost - 2.0) < 1e-9, `cost=${cost}`)
}
{
  // 空闲桶 1M 输入（未命中）→ 1.0 元（#857 Flash 空闲未命中价）
  const cost = estimateSessionCostCny(buckets({}, { input: 1_000_000 }), 'deepseek-v4-flash')
  check('估算 空闲桶 1M 输入未命中 = 1.0', cost !== undefined && Math.abs(cost - 1.0) < 1e-9, `cost=${cost}`)
}
{
  // 跨时段会话：高峰 0.2M + 空闲 0.8M 输入 → 0.2×2.0 + 0.8×1.0 = 1.2
  const cost = estimateSessionCostCny(buckets({ input: 200_000 }, { input: 800_000 }), 'deepseek-v4-flash')
  check('估算 跨时段分桶各按对应单价 = 1.2', cost !== undefined && Math.abs(cost - 1.2) < 1e-9, `cost=${cost}`)
}
{
  // 两段输入各自计价：未命中输入 1M×2.0 + 命中输入 0.8M×0.04 = 2.032
  // （DSH TokenUsage 契约：inputTokens 只是未命中输入，cacheReadTokens 另计）
  const cost = estimateSessionCostCny(buckets({ input: 1_000_000, cacheRead: 800_000 }), 'deepseek-v4-flash')
  check('估算 未命中输入与命中输入分别计价 = 2.032', cost !== undefined && Math.abs(cost - 2.032) < 1e-9, `cost=${cost}`)
}
{
  // 输出计价：空闲桶 0.5M 输出 → 0.5×4.0 = 2.0（vision 同 flash 价）
  const cost = estimateSessionCostCny(buckets({}, { output: 500_000 }), 'deepseek-v4-flash-vision-exp')
  check('估算 输出按输出价（vision 前缀）= 2.0', cost !== undefined && Math.abs(cost - 2.0) < 1e-9, `cost=${cost}`)
}
{
  // 拆分函数：高峰/空闲各自金额
  const split = estimateSessionCostSplitCny(buckets({ input: 1_000_000 }, { input: 1_000_000 }), 'deepseek-v4-flash')
  check('估算拆分 peak=2.0 idle=1.0 total=3.0', split !== undefined && Math.abs(split.peak - 2.0) < 1e-9 && Math.abs(split.idle - 1.0) < 1e-9 && Math.abs(split.total - 3.0) < 1e-9, `split=${JSON.stringify(split)}`)
}
{
  // cacheRead ≫ input 是真实形态而非异常值：两段各自计价 = (100×2.0 + 10_000×0.04)/1e6 = 0.0006
  const cost = estimateSessionCostCny(buckets({ input: 100, cacheRead: 10_000 }), 'deepseek-v4-flash')
  check('估算 cacheRead ≫ input 时分别计价 = 0.0006', cost !== undefined && Math.abs(cost - 0.0006) < 1e-9, `cost=${cost}`)
}
{
  const cost = estimateSessionCostCny(buckets({}, {}), 'deepseek-v4-flash')
  check('估算 零 token → undefined', cost === undefined, `cost=${cost}`)
}
{
  const cost = estimateSessionCostCny(buckets({ input: 1_000 }), 'gpt-4o')
  check('估算 未知模型 → undefined', cost === undefined, `cost=${cost}`)
}

// --- deepseekPricing：多模型桶计价（#1089 修复核心） ---

{
  // 主会话与子代理各自模型、各自峰谷/cache 分桶，金额按 scope 分侧求和。
  const estimate = estimateCostFromBucketsCny([
    { provider: 'deepseek', model: 'deepseek-v4-flash', buckets: buckets({ input: 1_000_000 }), scope: 'main' },
    {
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      buckets: buckets({}, { input: 500_000, output: 250_000, cacheRead: 100_000, cacheWrite: 50_000 }),
      scope: 'subagent',
    },
  ])
  // 主：1M×2.0 = 2.0；子：0.5M×1.0 + 0.1M×0.02 + 0.05M×1.0 + 0.25M×4.0 = 1.552
  check('多模型桶：main/subagent/total 分侧求和 = 2.0/1.552/3.552', estimate !== undefined
    && Math.abs(estimate.main - 2.0) < 1e-9 && Math.abs(estimate.subagent - 1.552) < 1e-9
    && Math.abs(estimate.total - 3.552) < 1e-9 && estimate.unpricedTokens === 0, JSON.stringify(estimate))
}
{
  // 非官方 provider / 未收录模型：金额为 0，但 token 计入 unpriced（AC-A6）。
  const unpriced = estimateCostFromBucketsCny([
    { provider: 'kimi-coding', model: 'kimi-k2', buckets: buckets({ input: 500, output: 100 }), scope: 'subagent' },
    { provider: 'deepseek-official', model: 'deepseek-v5-pro', buckets: buckets({ input: 300 }), scope: 'subagent' },
  ])
  check('多模型桶：未计价金额为 0、token 仍上报 900', unpriced !== undefined
    && unpriced.total === 0 && unpriced.main === 0 && unpriced.subagent === 0
    && unpriced.unpricedTokens === 900, JSON.stringify(unpriced))
}
{
  // 未计价统计与计价口径同构：inputTokens 只是未命中输入，cache 分项另计，
  // 未计价 token = 三段（未命中输入 + 命中输入 + 输出）之和。
  const unpriced = estimateCostFromBucketsCny([
    {
      provider: 'kimi-coding',
      model: 'kimi-k2',
      buckets: buckets({}, { input: 500, output: 100, cacheRead: 4_000, cacheWrite: 0 }),
      scope: 'subagent',
    },
  ])
  check('多模型桶：未计价 token 计入 cache 分项 = 4600', unpriced !== undefined
    && unpriced.total === 0 && unpriced.unpricedTokens === 500 + 100 + 4_000, JSON.stringify(unpriced))
}
{
  check('多模型桶：全零条目 → undefined', estimateCostFromBucketsCny([
    { provider: 'deepseek', model: 'deepseek-v4-flash', buckets: buckets({}, {}) },
  ]) === undefined)
}

// --- deepseekPricing：官方 provider 判定 ---

check('isDeepSeekOfficialProvider deepseek-official', isDeepSeekOfficialProvider('deepseek-official'))
check('isDeepSeekOfficialProvider deepseek', isDeepSeekOfficialProvider('deepseek'))
check('isDeepSeekOfficialProvider deepseek-vision', isDeepSeekOfficialProvider('deepseek-vision'))
check('isDeepSeekOfficialProvider kimi-coding 为 false', !isDeepSeekOfficialProvider('kimi-coding'))
check('isDeepSeekOfficialProvider 空串为 false', !isDeepSeekOfficialProvider(''))

// ═══════════════════════════ Part B：/balance 交互 ═══════════════════════════

const COLS = 100
const ROWS = 30
const term = new XTerm({ cols: COLS, rows: ROWS, scrollback: 0, allowProposedApi: true })

/** 视口纯文本（join 后做 includes 断言）。 */
function screenText(target: XTerm): string {
  return viewportLines(target, ROWS).join('\n')
}

class FakeStdout extends Writable {
  columns = COLS
  rows = ROWS
  isTTY = true
  _write(chunk: unknown, _encoding: BufferEncoding, callback: () => void) {
    term.write(String(chunk), callback)
  }
}

class FakeStderr extends Writable {
  isTTY = true
  _write(_chunk: unknown, _encoding: BufferEncoding, callback: () => void) { callback() }
}

class FakeStdin extends PassThrough {
  isTTY = true
  setRawMode() { return this }
  ref() { return this }
  unref() { return this }
}

/** SGR hover 注入（1-indexed）。 */
const hover = (col: number, row: number) => stdin.write(`\x1b[<35;${col};${row}M`)
/** SGR 点击注入：press+release 同一单元格（1-indexed）。 */
const clickCell = (col: number, row: number) => {
  stdin.write(`\x1b[<0;${col};${row}M`)
  stdin.write(`\x1b[<0;${col};${row}m`)
}

/**
 * findText 的 col 是 JS 字符索引；SGR 鼠标坐标按显示列（CJK 宽字符
 * 占 2 列）。把字符索引换算成显示列。
 */
function cellOf(target: XTerm, pos: { col: number; row: number }): { col: number; row: number } {
  const line = viewportLines(target)[pos.row] ?? ''
  return { col: stringWidth(line.slice(0, pos.col)), row: pos.row }
}

function makeChannel() {
  const listeners = new Set<() => void>()
  let balanceCalls = 0
  let nextRowId = 3
  const channel: any = {
    version: 0,
    rows: [
      { id: 1, kind: 'user', text: '检查这个问题' },
      { id: 2, kind: 'assistant', text: '已经检查。', streaming: false },
    ],
    status: 'idle',
    sessionTitle: '我的会话',
    sessionColor: '',
    autoRecapOnOpen: false,
    agentId: 'probe',
    model: 'deepseek-v4-flash',
    provider: 'deepseek',
    tokens: {
      input: 1234,
      output: 5678,
      cacheRead: 900,
      cacheWrite: 100,
      peak: { input: 400, output: 2000, cacheRead: 300, cacheWrite: 40 },
      idle: { input: 834, output: 3678, cacheRead: 600, cacheWrite: 60 },
    },
    // 多模型/子代理快照（#1089）：主会话与 tokens 同桶，子代理一条官方计价 +
    // 一条第三方未计价，hover 应给出拆分与 unpriced 标注。
    mainCost: {
      'deepseek-v4-flash': {
        peak: { input: 400, output: 2000, cacheRead: 300, cacheWrite: 40 },
        idle: { input: 834, output: 3678, cacheRead: 600, cacheWrite: 60 },
      },
    },
    subagentCost: [
      {
        provider: 'deepseek-official',
        model: 'deepseek-v4-flash',
        buckets: {
          peak: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 },
          idle: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        },
      },
      {
        provider: 'kimi-coding',
        model: 'kimi-k2',
        buckets: {
          peak: { input: 500, output: 100, cacheRead: 0, cacheWrite: 0 },
          idle: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        },
      },
    ],
    cwd: '/tmp',
    displayCwd: '/tmp',
    gitBranch: 'main',
    working: false,
    spinnerMode: 'requesting',
    responseChars: 0,
    activeToolCount: 0,
    turnStart: 0,
    lastUserText: '',
    pending: [],
    notifications: [],
    contextWindow: undefined,
    reasoningEffort: 'max',
    activityEnabled: false,
    contextBarEnabled: true,
    agentPreset: 'standard',
    goal: undefined,
    todos: [],
    commandList: [
      { name: 'balance', description: 'Show DeepSeek account balance' },
      { name: 'cost', description: 'Show session token usage' },
      { name: 'status', description: 'Show session status' },
    ],
    commandCompletions() { return [] },
    contextSegments: { system: 0, prompt: 0, assistant: 0, thinking: 0, tools: 0 },
    mode: { id: 'default', plan: false, sandbox: 'workspace-write', approval: 'ask' },
    modeIndex: 0,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    notify() {},
    pushLocal() {},
    renameSession() {},
    balanceInfo: async () => {
      balanceCalls += 1
      return balanceResult
    },
    emit() {
      channel.version += 1
      for (const listener of listeners) listener()
    },
    submit() {},
    steer() {},
    removePending: () => true,
    cancel() {},
    interruptAndDeliver: () => 0,
    clear() {},
    loadOlder: () => 0,
    listModels: async () => [],
    listFiles: async () => [],
    listSessions: async () => [],
    setResumeTarget() {},
    setActivityFrames: () => true,
    activityFrames: 'moon8',
    runExternalCommand: async () => '',
    mcpStatus: () => [],
    exportSession: () => null,
    initWorkspace: () => null,
    doctorInfo: () => [],
    pluginsInfo: () => Promise.resolve([]),
    listSubagents: async () => [],
    listPresets: async () => [],
    switchPreset: async () => false,
    switchModel: async () => false,
    rewindTo: async () => null,
    resumeTo: async () => ({ ok: false, reason: 'unavailable' }),
    newSession: async () => false,
    compact() {},
    traceEvents: () => [],
    settingsSections: () => [],
    subscribeSettingsSections: () => () => {},
    get balanceCalls() { return balanceCalls },
  }
  return channel
}

setLang('zh')
const stdin = new FakeStdin()
/** 可变的查询结果：主实例先跑成功态，再切失败态复测（避免双渲染实例）。 */
let balanceResult: import('../src/deepseekBalance.js').BalanceResult = {
  ok: true,
  isAvailable: true,
  balances: [{ currency: 'CNY', total: 110, granted: 10, toppedUp: 100 }],
}
const channel = makeChannel()
const questionStore = { subscribe: () => () => {}, getSnapshot: () => null, answerCurrent: () => {} }
const approvalStore = { subscribe: () => () => {}, getSnapshot: () => null }
await render(
  <AlternateScreen>
    <Chat
      fullscreen
      channel={channel}
      questionStore={questionStore as any}
      approvalStore={approvalStore as any}
    />
  </AlternateScreen>,
  {
    stdout: new FakeStdout(),
    stderr: new FakeStderr(),
    stdin,
    exitOnCtrlC: false,
    patchConsole: false,
  },
)

// ── 1. /balance 触发查询：摘要行出现，balanceInfo 恰好一次 ──────────────
// 输入分两步（同 verify-session-color-recap）：先写文本并等上屏确认，
// 再写回车——整块 `/balance\r` 在 prompt 就绪前写入会丢回车。
stdin.write('/balance')
await settle(() => screenText(term).includes('/balance'))
stdin.write('\r')
await settle(() => screenHas(term, 'DeepSeek 余额 ¥110.00'))
check('摘要行显示余额', screenHas(term, 'DeepSeek 余额 ¥110.00'))
check('触发恰好一次 balanceInfo', channel.balanceCalls === 1, String(channel.balanceCalls))
check('摘要行不可用标记未出现', !screenHas(term, '查询失败'))

// ── 2. hover 摘要行：明细与操作 chip 出现 ────────────────────────────────
const summaryPos = findText(term, 'DeepSeek 余额 ¥110.00')
check('摘要行在视口内', summaryPos !== null)
if (summaryPos !== null) {
  const cell = cellOf(term, summaryPos)
  hover(cell.col + 1, cell.row + 1)
}
await settle(() => screenHas(term, '总额 ¥110.00'))
check('hover 显示币种拆分', screenHas(term, '总额 ¥110.00') && screenHas(term, '赠送 ¥10.00') && screenHas(term, '充值 ¥100.00'))
check('hover 显示 token 与花费估算', screenHas(term, '本会话 tokens 1.2k in → 5.7k out · ≈¥'))
check('hover 显示主会话/子代理拆解', screenHas(term, '主会话 ¥') && screenHas(term, '子代理 ¥'))
check('hover 标注未计价 token', screenHas(term, '未计价 600 tok'))
check('hover 显示刷新 chip', screenHas(term, '点击刷新'))
check('hover 显示关闭 chip', screenHas(term, '×'))
check('hover 显示口径说明', screenHas(term, '余额查询免费'))

// ── 3. 点击 × 关闭报告（在 hover 状态新鲜时进行） ───────────────────────
{
  const closePos = findText(term, '×')
  check('关闭 chip 在视口内', closePos !== null)
  if (closePos !== null) {
    const cell = cellOf(term, closePos)
    clickCell(cell.col + 1, cell.row + 1)
  }
  await settle(() => !screenHas(term, 'DeepSeek 余额'))
  check('点击 × 关闭报告', !screenHas(term, 'DeepSeek 余额'))
}

// ── 4. 重新触发后点击摘要行：重新查询 ───────────────────────────────────
stdin.write('/balance')
await settle(() => screenText(term).includes('/balance'))
stdin.write('\r')
await settle(() => screenHas(term, 'DeepSeek 余额 ¥110.00'))
check('重新触发后摘要恢复', screenHas(term, 'DeepSeek 余额 ¥110.00'))
check('累计两次 balanceInfo', channel.balanceCalls === 2, String(channel.balanceCalls))
{
  const refreshPos = findText(term, 'DeepSeek 余额 ¥110.00')
  if (refreshPos !== null) {
    const cell = cellOf(term, refreshPos)
    hover(cell.col + 1, cell.row + 1)
    await settle(() => screenHas(term, '点击刷新'))
    clickCell(cell.col + 1, cell.row + 1)
  }
}
await settle(() => channel.balanceCalls >= 3)
check('点击摘要行重新查询', channel.balanceCalls === 3, String(channel.balanceCalls))
await settle(() => screenHas(term, 'DeepSeek 余额 ¥110.00'))
check('刷新后摘要仍在', screenHas(term, 'DeepSeek 余额 ¥110.00'))

// ── 5. 失败态：认证失败摘要与 hover 原因（复用主实例） ──────────────────
{
  balanceResult = { ok: false, reason: 'unauthorized', status: 401 }
  stdin.write('/balance')
  await settle(() => screenText(term).includes('/balance'))
  stdin.write('\r')
  await settle(() => screenHas(term, '查询失败'))
  check('失败态摘要', screenHas(term, 'DeepSeek 余额 · 查询失败'))
  const failPos = findText(term, 'DeepSeek 余额 · 查询失败')
  if (failPos !== null) {
    const cell = cellOf(term, failPos)
    // stale-hover 抑制：鼠标停在同一位置时新状态不触发 onMouseEnter，
    // 先移开再移回（verify-auto-recap 同款解药）。
    hover(1, 1)
    await sleep(100) // 固定窗:pacing 移开与移回两次 hover 事件之间的步间等待
    hover(cell.col + 1, cell.row + 1)
    await settle(() => screenHas(term, '认证失败'))
    check('失败态 hover 显示原因', screenHas(term, '认证失败'))
    check('失败态 hover 显示重试', screenHas(term, '点击重试'))
  } else {
    check('失败态 hover 显示原因', false, '摘要行不在视口')
  }
  // 收尾：鼠标移开，避免残留 hover。
  hover(1, 1)
}

if (failures > 0) {
  console.error(`\n${failures} failure(s)`)
  process.exit(1)
}
console.log('\nAll balance/cost checks passed')
