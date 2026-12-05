/**
 * Subagent token scope regression.
 *
 * The card, embedded card and detail summary read TWO different numbers from
 * TWO different sources:
 *   - cumulative — the host `tokenUsage` projection for the child Session,
 *     live via its change feed + bind snapshot, historical via
 *     sessionPersistence.stat -> sessionProjectionCache.cachedSnapshot;
 *   - last request — the last settled `assistant/message|attempt` usage,
 *     folded by the store (turn/step replacement, retry clear, seq dedupe)
 *     and, for history, replayed from the child log's bounded tail.
 *
 * A real cordis Context + createChannel runs over fake agents / subagents /
 * sessionProjections / sessionProjectionCache / sessionPersistence services;
 * the side-panel block mounts the real SidePanelColumn + AgentsPanelAdapter
 * so requestTokens forwarding cannot hide behind a component-level test.
 *
 * Run: node --import tsx/esm scripts/verify-subagent-token-scope.tsx
 */
process.env.FORCE_COLOR = '3'
// Assertions are locale-pinned; the zh/en pass switches explicitly.
process.env.DSH_TUI_LANG = 'zh'
process.env.DSH_TUI_DISABLE_TERMINAL_IMAGES = '1'

// Home isolation: channel construction and side-panel prefs touch ~/.dsh-tui.
const { mkdtempSync, mkdirSync } = await import('node:fs')
const { tmpdir } = await import('node:os')
const { join: joinPath } = await import('node:path')
const isolatedHome = mkdtempSync(joinPath(tmpdir(), 'dshtui-subagent-token-'))
process.env.HOME = isolatedHome
process.env.USERPROFILE = isolatedHome
mkdirSync(joinPath(isolatedHome, '.dsh-tui'), { recursive: true })

const [
  { Context },
  { createChannel },
  { PassThrough, Writable },
  React,
  { Terminal: XTerm },
  uiMod,
  termTest,
  i18n,
  { formatCumulativeTokens },
  { CHILD_TOKEN_TAIL_EVENTS },
] = await Promise.all([
  import('@deepseek-ai/cordis'),
  import('../src/dsh-adapter/channel.js'),
  import('node:stream'),
  import('react'),
  import('@xterm/headless'),
  import('../src/ui.js'),
  import('./lib/term-test.mjs'),
  import('../src/i18n.js'),
  import('../src/components/subagentTokens.js'),
  import('../src/dsh-adapter/channel/subagent-transcript.js'),
])

const { render, AlternateScreen, useInput, Box, Text } = uiMod as unknown as {
  render: typeof import('../src/ui.js').render
  AlternateScreen: React.ComponentType<{ children?: React.ReactNode }>
  useInput: (handler: (input: string, key: unknown) => void, options?: { isActive?: boolean }) => void
  Box: React.ComponentType<Record<string, unknown>>
  Text: React.ComponentType<Record<string, unknown>>
}
const { settled, sleep } = termTest as unknown as {
  settled: (pred: () => boolean, opts?: { timeoutMs?: number }) => Promise<boolean>
  sleep: (ms: number) => Promise<void>
}
const { setLang, t } = i18n
setLang('zh')

let failed = 0
function check(name: string, ok: boolean, extra = ''): void {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? `  (${extra})` : ''}`)
  if (!ok) failed += 1
}

// ── terminal harness (same shape as verify-agent-workbench) ───────────────
class FakeStdout extends Writable {
  columns: number
  rows = 40
  isTTY = true
  constructor(private term: InstanceType<typeof XTerm>, cols: number, rows = 40) { super(); this.columns = cols; this.rows = rows }
  _write(chunk: unknown, _e: BufferEncoding, cb: () => void): void { this.term.write(String(chunk), cb) }
}
class FakeStdin extends PassThrough {
  isTTY = true
  setRawMode(): this { return this }
  ref(): this { return this }
  unref(): this { return this }
}
/** Keep the input pipeline alive (DetailScene always calls useInput). */
function RawMode(): null { useInput((): void => {}, { isActive: true }); return null }

interface Frame {
  screen(): string
  lines(): string[]
  stdin: FakeStdin
}
async function withTerminal(
  make: () => React.ReactNode,
  run: (frame: Frame) => Promise<void>,
  cols = 100,
  rows = 40,
): Promise<void> {
  const term = new XTerm({ cols, rows, scrollback: 0, allowProposedApi: true })
  const stdout = new FakeStdout(term, cols, rows) as unknown as NodeJS.WriteStream
  const stdin = new FakeStdin()
  const instance = await render(
    React.createElement(AlternateScreen, null, React.createElement(RawMode, null), make()),
    { stdout, stdin: stdin as unknown as NodeJS.ReadStream, exitOnCtrlC: false, patchConsole: false },
  )
  const lines = (): string[] => {
    const buffer = term.buffer.active
    const out: string[] = []
    for (let y = 0; y < rows; y += 1) out.push(buffer.getLine(y)?.translateToString(false) ?? '')
    return out
  }
  try {
    await run({
      screen: () => lines().join('\n'),
      lines,
      stdin,
    })
  } finally {
    await instance.unmount()
    term.dispose()
  }
}

/** Render a node and return the frame after the settled screen flushes. */
async function screenAfter(node: () => React.ReactNode, anchor: string, cols = 240, rows = 50): Promise<string> {
  let screen = ''
  await withTerminal(node, async frame => {
    await settled(() => frame.screen().includes(anchor))
    await sleep(20) // 固定窗:pacing 等 settled 后末帧 flush，无独立可轮询锚点
    screen = frame.screen()
  }, cols, rows)
  return screen
}

// ── fake services ─────────────────────────────────────────────────────────
const wire = (input: number, output: number, cacheRead: number, cacheWrite: number): Record<string, number> => ({
  uncachedInputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite,
})
type Wire = ReturnType<typeof wire>
interface Counter { stat: number; open: number; cache: number; range: number; rangeEvents: number }
const emptyCounter = (): Counter => ({ stat: 0, open: 0, cache: 0, range: 0, rangeEvents: 0 })

interface FakeLog { header: Record<string, unknown>; events: Array<Record<string, unknown>> }

const parentSession = { id: 'parent-session', seq: 0, events: [], header: {} }
const counters = new Map<string, Counter>()
const bump = (id: string, kind: keyof Counter, amount = 1): void => {
  let entry = counters.get(id)
  if (entry === undefined) { entry = emptyCounter(); counters.set(id, entry) }
  entry[kind] += amount
}
const counterOf = (id: string): Counter => counters.get(id) ?? emptyCounter()
const totalCounter = (): Counter => {
  const total = emptyCounter()
  for (const entry of counters.values()) for (const key of Object.keys(total) as Array<keyof Counter>) total[key] += entry[key]
  return total
}

const logs = new Map<string, FakeLog>()
const cacheRows = new Map<string, unknown>()
const projectionsBySession = new Map<string, unknown>()
const projectionListeners = new Set<(session: unknown, key: string, value: unknown) => void>()

const persistence = {
  async stat(id: string): Promise<{ eventCount?: number; header?: unknown } | undefined> {
    bump(id, 'stat')
    const log = logs.get(id)
    return log === undefined ? undefined : { eventCount: log.events.length, header: log.header }
  },
  async open(id: string): Promise<{
    id: string
    header: Record<string, unknown>
    read(offset?: number, length?: number): Promise<{ events: Array<Record<string, unknown>> }>
    close(): Promise<void>
  }> {
    bump(id, 'open')
    const log = logs.get(id)
    if (log === undefined) throw new Error('dsh-tui fixture: no stored child ' + id)
    return {
      id,
      header: log.header,
      async read(offset = 0, length = Number.MAX_SAFE_INTEGER) {
        bump(id, 'range')
        const events = log.events.slice(offset, offset + length)
        bump(id, 'rangeEvents', events.length)
        return { events }
      },
      async close() { /* nothing to release in the fixture */ },
    }
  },
}
const projectionCache = {
  cachedSnapshot(header: unknown): { values?: Record<string, unknown> } {
    const id = String((header as { id?: unknown } | undefined)?.id ?? '')
    bump(id, 'cache')
    const value = cacheRows.get(id)
    return { values: value === undefined ? {} : { tokenUsage: value } }
  },
}
const sessionProjections = {
  snapshot(session: { id: unknown }, keys: readonly string[]) {
    const value = projectionsBySession.get(String(session.id))
    return { values: keys.includes('tokenUsage') && value !== undefined ? { tokenUsage: value } : {} }
  },
  onChanged(listener: (session: unknown, key: string, value: unknown) => void): () => void {
    projectionListeners.add(listener)
    return () => { projectionListeners.delete(listener) }
  },
}
const pushTotals = (session: { id: unknown }, value: Wire): void => {
  projectionsBySession.set(String(session.id), value)
  for (const listener of [...projectionListeners]) listener(session, 'tokenUsage', value)
}

// ── real channel over the fakes ───────────────────────────────────────────
const catalogIds: string[] = []
const liveSessions = new Map<string, { id: string; seq: number; events: unknown[]; header: Record<string, unknown> }>()
const ctx = new Context()
const provide = (name: string, value: unknown): void => { (ctx as unknown as { provide(name: string, value: unknown): void }).provide(name, value) }
provide('agents', { get: (id: string) => liveSessions.get(id) })
provide('sessionProjections', sessionProjections)
provide('sessionProjectionCache', projectionCache)
provide('sessionPersistence', persistence)
provide('subagents', { listChildren: async () => catalogIds.map(id => ({ id, mode: 'continuable' })) })

const parent = {
  id: 'parent-agent', status: 'idle', options: {}, ctx, session: parentSession,
  followup() {}, steer() {}, inbox: { remove() {} },
}
const channel = createChannel(ctx as never, parent as never, {
  model: 'model-00', cwd: '/tmp/demo', provider: 'fake-provider', activity: false,
})
const emit = (name: string, ...args: unknown[]): void =>
  (ctx as unknown as { emit(name: string, ...args: unknown[]): void }).emit(name, ...args)
const parentEvent = (event: unknown): void => emit('session/event', parentSession, event)
const childEvent = (session: unknown, event: unknown): void => emit('session/event', session, event)
const panel = (id: string) => channel.subagents.find(entry => entry.agentId === id)
const rowOf = (id: string) => channel.rows.find(entry => entry.kind === 'subagent' && entry.subagent?.agentId === id)?.subagent
const requestTokens = (id: string, scope?: 'cumulative' | 'last' | 'all'): void =>
  channel.subagentControl?.requestTokens?.(id, scope)

// A resume with many historical children must not read anything: catalog
// discovery only births rows. The 98 fillers stand in for the 100-child case.
const HIST = 'hist-child'
const MISSING = 'missing-child'
catalogIds.push(HIST, MISSING)
for (let index = 0; index < 98; index += 1) catalogIds.push('filler-' + index)
const catalog = (childId: string): Record<string, unknown> => ({
  type: 'subagent/catalog', seq: 0, time: Date.now() - 60_000,
  data: { version: 3, childId, childCreatedAt: Date.now() - 60_000, mode: 'continuable', label: 'task ' + childId },
})
for (const id of catalogIds) parentEvent(catalog(id))
await settled(() => channel.subagents.length === catalogIds.length)
check('a resumed 100-child catalog is discovered without any persistence or cache read',
  totalCounter().stat === 0 && totalCounter().cache === 0 && totalCounter().open === 0,
  JSON.stringify(totalCounter()))
check('an untouched historical row carries no reading until a view asks',
  panel(HIST)?.cumulativeTokens === undefined && panel(HIST)?.tokens === undefined
  && formatCumulativeTokens(panel(HIST)!) === undefined)

// ── live cumulative comes from the host wire, not the last sample ────────
const liveSession = { id: 'live-child', seq: 0, events: [], header: { parentSession: 'parent-session', origin: 'subagent' } }
liveSessions.set('live-child', { status: 'running', session: liveSession, options: { provider: 'fake-provider', model: 'model-00' } } as never)
const liveBaseline = wire(1_000, 500, 2_000, 1_000) // total 4,500
projectionsBySession.set(liveSession.id, liveBaseline)
emit('subagent/start', { id: 'live-child', runId: 'live-run-1', provider: 'fake-provider' })
await settled(() => panel('live-child') !== undefined)
check('the live start takes the host bind snapshot as the baseline',
  panel('live-child')?.cumulativeTokens?.total === 4_500,
  String(panel('live-child')?.cumulativeTokens?.total))

// Host cumulative for 75 requests; the last request is only 240.
const liveWire = wire(1_000_000, 500_000, 9_000_000, 253_345) // 10,753,345 -> 10.8m
pushTotals(liveSession, liveWire)
// A sibling session's value must not land on this child.
pushTotals({ id: 'peer-session' }, wire(9, 9, 9, 9))
await settled(() => panel('live-child')?.cumulativeTokens?.total === 10_753_345)
check('the host feed replaces the baseline and ignores a foreign session',
  panel('live-child')?.cumulativeTokens?.total === 10_753_345,
  JSON.stringify(panel('live-child')?.cumulativeTokens))

// Two settled steps; a live chunk sample arrives first and must be replaced
// by the durable settlement (the last-request wiring).
childEvent(liveSession, { type: 'assistant/chunk', data: { chunk: { type: 'usage', usage: { inputTokens: 999, outputTokens: 111 } } } })
childEvent(liveSession, { type: 'assistant/message', seq: 10, data: { turn: 1, step: 1, usage: { inputTokens: 100, outputTokens: 20 } } })
childEvent(liveSession, { type: 'assistant/message', seq: 11, data: { turn: 1, step: 2, usage: { inputTokens: 200, outputTokens: 40 } } })
await settled(() => panel('live-child')?.tokens?.total === 240)
const live = panel('live-child')!
check('the cumulative is the whole session; the last reading is the settled request, not the live chunk',
  live.cumulativeTokens?.total === 10_753_345 && live.tokens?.input === 200 && live.tokens?.output === 40,
  JSON.stringify({ cumulative: live.cumulativeTokens, last: live.tokens }))

const { SubagentCard } = await import('../src/components/SubagentCard.js') as unknown as { SubagentCard: React.ComponentType<Record<string, unknown>> }
const { SubagentMessage } = await import('../src/components/Chat/SubagentMessage.js') as unknown as { SubagentMessage: React.ComponentType<Record<string, unknown>> }
const { SubagentDetailScene } = await import('../src/components/SubagentDetailScene.js') as unknown as { SubagentDetailScene: React.ComponentType<Record<string, unknown>> }
const { AgentTranscriptScene } = await import('../src/screens/AgentTranscriptScene.js') as unknown as { AgentTranscriptScene: React.ComponentType<Record<string, unknown>> }

await withTerminal(
  () => React.createElement(SubagentCard, { subagent: live }),
  async frame => {
    check('the Ctrl+A card shows the compact cumulative reading',
      await settled(() => frame.screen().includes('10.8m tok')) && !frame.screen().includes('240 tok'),
      frame.lines().find(line => line.includes('tok')) ?? '')
  },
  100, 10,
)
await withTerminal(
  () => React.createElement(SubagentMessage, { subagent: rowOf('live-child')!, marginTopOnTurn: false, isExpanded: false }),
  async frame => {
    check('the embedded transcript card shows the compact cumulative reading',
      await settled(() => frame.screen().includes('10.8m tok')) && !frame.screen().includes('240 tok'),
      frame.lines().find(line => line.includes('tok')) ?? '')
  },
  120, 10,
)
await withTerminal(
  () => React.createElement(AgentTranscriptScene, { subagent: live, source: { kind: 'chat' }, onExit: () => {}, roster: [live] }),
  async frame => {
    check('the Agent View rail shows the compact cumulative reading',
      await settled(() => frame.screen().includes('10.8m tok')),
      frame.lines().find(line => line.includes('tok')) ?? '')
  },
  120, 40,
)

// ── detail cumulative + last, both locales ───────────────────────────────
const zhDetail = await screenAfter(
  () => React.createElement(SubagentDetailScene, { subagent: live, onBack: () => {} }),
  t('subagent-token-cumulative'),
)
check('the detail shows the cumulative four buckets and the last request separately',
  zhDetail.includes('10753345') && zhDetail.includes('未缓存输入 1000000')
  && zhDetail.includes('输出 500000') && zhDetail.includes('缓存读 9000000') && zhDetail.includes('缓存写 253345')
  && zhDetail.includes('最近一次请求') && zhDetail.includes('未缓存输入 200') && zhDetail.includes('输出 40'),
  zhDetail.split('\n').filter(line => line.includes('累计') || line.includes('最近一次请求')).join(' | '))

setLang('en')
const enDetail = await screenAfter(
  () => React.createElement(SubagentDetailScene, { subagent: live, onBack: () => {} }),
  'Cumulative',
)
check('the detail renders both rows in English with ASCII parentheses',
  enDetail.includes('Cumulative') && enDetail.includes('10753345 (uncached input 1000000 · output 500000 · cache read 9000000 · cache write 253345)')
  && enDetail.includes('Last request') && enDetail.includes('240 (uncached input 200 · output 40)'),
  enDetail.split('\n').filter(line => /Cumulative|Last request/.test(line)).join(' | '))
setLang('zh')

// ── the <44 / >=44 token visibility threshold is unchanged ───────────────
setLang('en')
const cardAt = (cols: number): Promise<string> =>
  screenAfter(() => React.createElement(SubagentCard, { subagent: live }), 'task', cols, 10)
const width43 = await cardAt(43)
const width44 = await cardAt(44)
const visibleLines = (screen: string): number => screen.split('\n').filter(line => line.trim() !== '').length
check('the token field is hidden below 44 columns',
  !width43.includes('tok') && !width43.includes('10.8m'), width43.split('\n').filter(Boolean).join(' | '))
check('44 columns show the compact cumulative at the same height',
  width44.includes('10.8m tok') && visibleLines(width44) === visibleLines(width43),
  `height=${visibleLines(width44)}/${visibleLines(width43)}`)
setLang('zh')

// ── historical cache + bounded tail backfill, missing -> — ───────────────
const header = { version: (await import('@deepseek-ai/dsh-session')).SESSION_FORMAT_VERSION, id: HIST, parentSession: 'parent-session' }
cacheRows.set(HIST, wire(100, 50, 25, 5)) // 180
const tail: Array<Record<string, unknown>> = []
for (let index = 0; index < 299; index += 1) {
  tail.push({ type: 'tool/call', seq: index, data: { callId: 'c' + index, name: 'Grep', arguments: '{}' } })
}
tail.push({ type: 'assistant/message', seq: 300, data: { turn: 4, step: 2, usage: { inputTokens: 7, outputTokens: 3 } } })
logs.set(HIST, { header, events: tail })

requestTokens(HIST, 'cumulative')
await settled(() => panel(HIST)?.cumulativeTokens !== undefined)
check('cumulative backfill reads one cache row, no log, and no other row',
  panel(HIST)?.cumulativeTokens?.total === 180 && counterOf(HIST).stat === 1 && counterOf(HIST).cache === 1
  && counterOf(HIST).open === 0 && counterOf('filler-0').stat === 0 && counterOf(MISSING).stat === 0,
  JSON.stringify({ totals: panel(HIST)?.cumulativeTokens, reads: counterOf(HIST), filler: counterOf('filler-0') }))

requestTokens(HIST, 'all')
await settled(() => panel(HIST)?.tokens !== undefined)
const histReads = counterOf(HIST)
check('the historical last request comes from the bounded log tail',
  panel(HIST)?.tokens?.total === 10 && panel(HIST)?.tokens?.input === 7 && panel(HIST)?.tokens?.output === 3,
  JSON.stringify(panel(HIST)?.tokens))
check('the tail read stays inside the bounded window instead of scanning the whole log',
  histReads.range === 2 && histReads.rangeEvents <= CHILD_TOKEN_TAIL_EVENTS
  && histReads.rangeEvents < tail.length && histReads.open === 1,
  JSON.stringify(histReads))
requestTokens(HIST, 'all')
await sleep(20) // 固定窗:探针 重复 ensure 不得新增读取，轮询会立即返回等于没测
check('a repeated request does not re-read (dedupe by agent and scope)',
  counterOf(HIST).stat === 2 && counterOf(HIST).cache === 1 && counterOf(HIST).open === 1,
  JSON.stringify(counterOf(HIST)))

setLang('en')
const histDetail = await screenAfter(
  () => React.createElement(SubagentDetailScene, { subagent: panel(HIST)!, onBack: () => {} }),
  'Cumulative',
)
check('the historical detail shows the cached cumulative and the tail last request',
  histDetail.includes('180 (uncached input 100 · output 50 · cache read 25 · cache write 5)')
  && histDetail.includes('10 (uncached input 7 · output 3)'),
  histDetail.split('\n').filter(line => /Cumulative|Last request/.test(line)).join(' | '))
setLang('zh')

// Missing stats + unreadable log: both stay —, no crash.
requestTokens(MISSING, 'all')
await sleep(80) // 固定窗:探针 缺 stats/日志时必须保持 undefined，不得被回填
const missingScreen = await screenAfter(
  () => React.createElement(SubagentCard, { subagent: panel(MISSING)! }), '— tok', 100, 10,
)
check('a card with no reading renders — tok, never 0 tok', missingScreen.includes('— tok') && !missingScreen.includes('0 tok'),
  missingScreen.split('\n').filter(Boolean).join(' | '))
const missingRail = await screenAfter(
  () => React.createElement(AgentTranscriptScene, { subagent: panel(MISSING)!, source: { kind: 'chat' }, onExit: () => {}, roster: [panel(MISSING)!] }),
  '— tok', 120, 40,
)
check('the Agent View shows — tok instead of hiding the row or faking 0',
  missingRail.includes('— tok') && !missingRail.includes('0 tok'),
  missingRail.split('\n').filter(line => line.includes('tok')).join(' | '))
setLang('en')
const missingDetail = await screenAfter(
  () => React.createElement(SubagentDetailScene, { subagent: panel(MISSING)!, onBack: () => {} }),
  'Cumulative',
)
const dashRow = (screen: string, label: string): string => screen.split('\n').find(line => line.trim().startsWith(label))?.trim() ?? ''
check('a detail with no readings shows — on both rows, not 0',
  dashRow(missingDetail, 'Cumulative').endsWith('—') && dashRow(missingDetail, 'Last request').endsWith('—')
  && !/\d$/.test(dashRow(missingDetail, 'Cumulative')) && !/\d$/.test(dashRow(missingDetail, 'Last request')),
  JSON.stringify([dashRow(missingDetail, 'Cumulative'), dashRow(missingDetail, 'Last request')]))
setLang('zh')

// ── a host-metered cache miss must not relabel the last request ──────────
// The cumulative read misses (no cache row), while the bounded tail holds a
// 240-token last request. That 240 may fill the last-request row and never
// the cumulative-labelled one.
const NO_CACHE = 'no-cache-child'
catalogIds.push(NO_CACHE)
parentEvent(catalog(NO_CACHE))
await settled(() => channel.subagents.length === catalogIds.length)
logs.set(NO_CACHE, {
  header: { version: (await import('@deepseek-ai/dsh-session')).SESSION_FORMAT_VERSION, id: NO_CACHE, parentSession: 'parent-session' },
  // No cacheRows entry: the projection cache views an empty tokenUsage row.
  events: [{ type: 'assistant/message', seq: 1, data: { turn: 1, step: 1, usage: { inputTokens: 200, outputTokens: 40 } } }],
})
requestTokens(NO_CACHE, 'all')
await settled(() => panel(NO_CACHE)?.tokens?.total === 240)
await sleep(40) // 固定窗:探针 累计 miss 是终态，等观察窗后断言不变量
const noCache = panel(NO_CACHE)!
const noCacheCard = await screenAfter(
  () => React.createElement(SubagentCard, { subagent: noCache }), 'tok', 100, 10,
)
check('the card shows — tok, not 240 tok', noCacheCard.includes('— tok') && !noCacheCard.includes('240 tok'),
  noCacheCard.split('\n').filter(Boolean).join(' | '))
setLang('en')
const noCacheDetail = await screenAfter(
  () => React.createElement(SubagentDetailScene, { subagent: noCache, onBack: () => {} }),
  'Cumulative',
)
check('the detail cumulative row is — while the last-request row keeps 240',
  dashRow(noCacheDetail, 'Cumulative').endsWith('—') && noCacheDetail.includes('240 (uncached input 200 · output 40)'),
  JSON.stringify([dashRow(noCacheDetail, 'Cumulative'), dashRow(noCacheDetail, 'Last request')]))
setLang('zh')

// The other direction: a generic backend (Claude/Codex) has no cumulative
// concept, so its last sample stays the compact reading.
const genericRow = {
  agentId: 'generic-child', description: 'generic task', status: 'completed' as const,
  startedAt: Date.now() - 1_000, durationMs: 1_000, outputLines: [], toolCalls: [],
  tokens: { input: 200, output: 40, total: 240 },
}
const genericCard = await screenAfter(
  () => React.createElement(SubagentMessage, { subagent: genericRow, marginTopOnTurn: false, isExpanded: false }),
  '240 tok', 120, 10,
)
check('a generic backend card still shows its own total reading', genericCard.includes('240 tok'),
  genericCard.split('\n').filter(Boolean).join(' | '))

// That backend never reports a per-request sample, so its detail must not
// repeat the same run total under a "Last request" label: the cumulative row
// (which falls back to the run total) is the only row with anything to say.
const genericChild = {
  agentId: 'generic-child', description: 'generic task', provider: 'claude-code', model: 'claude-x',
  status: 'completed' as const, startedAt: Date.now() - 8_000, completedAt: Date.now() - 1_000,
  output: [], outputEvents: [], toolCalls: [],
  tokens: { input: 200, output: 40, total: 240 },
}
setLang('en')
const genericDetail = await screenAfter(
  () => React.createElement(SubagentDetailScene, { subagent: genericChild, onBack: () => {} }),
  'Cumulative',
)
check('a generic backend detail shows its total once, with no last-request row',
  dashRow(genericDetail, 'Cumulative').endsWith('240') && !genericDetail.includes('Last request'),
  JSON.stringify({
    cumulative: dashRow(genericDetail, 'Cumulative'),
    lastRequest: genericDetail.split('\n').filter(line => line.includes('Last request')),
  }))
setLang('zh')

// ── a second runId keeps the cumulative and resets only last ─────────────
const runSession = { id: 'run-child', seq: 0, events: [], header: { parentSession: 'parent-session', origin: 'subagent' } }
liveSessions.set('run-child', { status: 'running', session: runSession, options: { provider: 'fake-provider', model: 'model-00' } } as never)
projectionsBySession.set(runSession.id, wire(600, 100, 200, 100)) // 1,000
emit('subagent/start', { id: 'run-child', runId: 'run-1', provider: 'fake-provider' })
childEvent(runSession, { type: 'assistant/message', seq: 10, data: { turn: 1, step: 1, usage: { inputTokens: 100, outputTokens: 20 } } })
await settled(() => panel('run-child')?.tokens?.total === 120)
emit('subagent/end', { id: 'run-child', runId: 'run-1', stopReason: 'completed' })
await settled(() => panel('run-child')?.status === 'completed')
pushTotals(runSession, wire(900, 200, 300, 100)) // 1,500 after run 1
await settled(() => panel('run-child')?.cumulativeTokens?.total === 1_500)
emit('subagent/start', { id: 'run-child', runId: 'run-2', provider: 'fake-provider' })
await settled(() => panel('run-child')?.status === 'running')
check('a new runId keeps the cumulative and clears only the last sample',
  panel('run-child')?.cumulativeTokens?.total === 1_500 && panel('run-child')?.tokens === undefined,
  JSON.stringify({ cumulative: panel('run-child')?.cumulativeTokens, last: panel('run-child')?.tokens }))
childEvent(runSession, { type: 'assistant/message', seq: 20, data: { turn: 2, step: 1, usage: { inputTokens: 200, outputTokens: 40 } } })
pushTotals(runSession, wire(2_000, 500, 1_200, 300)) // 4,000 across both runs
await settled(() => panel('run-child')?.cumulativeTokens?.total === 4_000 && panel('run-child')?.tokens?.total === 240)
check('the second run accumulates onto the first and the last stays run-2',
  panel('run-child')?.cumulativeTokens?.total === 4_000 && panel('run-child')?.tokens?.total === 240,
  JSON.stringify({ cumulative: panel('run-child')?.cumulativeTokens, last: panel('run-child')?.tokens }))

// ── failed/retried attempt and same-seq replay ───────────────────────────
const retrySession = { id: 'retry-child', seq: 0, events: [], header: { parentSession: 'parent-session', origin: 'subagent' } }
liveSessions.set('retry-child', { status: 'running', session: retrySession, options: { provider: 'fake-provider', model: 'model-00' } } as never)
projectionsBySession.set(retrySession.id, wire(300, 100, 50, 50)) // 500 for both attempts
emit('subagent/start', { id: 'retry-child', runId: 'retry-run', provider: 'fake-provider' })
await settled(() => panel('retry-child') !== undefined)
childEvent(retrySession, { type: 'assistant/attempt', seq: 10, data: { turn: 1, step: 1, stream: [{ type: 'chunk', chunk: { type: 'usage', usage: { inputTokens: 100, outputTokens: 10 } } }] } })
await settled(() => panel('retry-child')?.tokens?.total === 110)
check('a failed attempt is the last sample while it is the newest settled usage',
  panel('retry-child')?.tokens?.total === 110, JSON.stringify(panel('retry-child')?.tokens))
childEvent(retrySession, { type: 'llm/retry-started', seq: 11, data: { turn: 1, step: 1 } })
await settled(() => panel('retry-child')?.tokens === undefined)
check('llm/retry-started closes the abandoned sample',
  panel('retry-child')?.tokens === undefined, JSON.stringify(panel('retry-child')?.tokens))
childEvent(retrySession, { type: 'assistant/message', seq: 12, data: { turn: 1, step: 1, usage: { inputTokens: 80, outputTokens: 8 } } })
await settled(() => panel('retry-child')?.tokens?.total === 88)
check('the last reading is the retried request, not the abandoned attempt',
  panel('retry-child')?.tokens?.total === 88, JSON.stringify(panel('retry-child')?.tokens))
// Same durable event (same seq) re-delivered with a different sample: the
// seq guard must keep the settled reading.
childEvent(retrySession, { type: 'assistant/message', seq: 12, data: { turn: 1, step: 1, usage: { inputTokens: 9_999, outputTokens: 1 } } })
await sleep(30) // 固定窗:探针 同 seq 重投不得改写 last，等观察窗后断言不变量
check('a same-seq replay does not rewrite the last sample',
  panel('retry-child')?.tokens?.total === 88, JSON.stringify(panel('retry-child')?.tokens))
check('the host cumulative counts each billed request once',
  panel('retry-child')?.cumulativeTokens?.total === 500, JSON.stringify(panel('retry-child')?.cumulativeTokens))

// ── the side panel asks once per rendered historical row ──────────────────
// The agents dashboard is not virtualized: every restored row mounts a card,
// and a card with no cumulative reading asks once. So opening a panel with N
// historical rows costs N metadata reads. This fixture pins that committed
// cost (3 rows -> 3 reads, no repeats and no detail-only scope) and the
// forwarding itself over the real SidePanelColumn + AgentsPanelAdapter.
const prefs = await import('../src/tuiDisplayPrefs.js')
const { SidePanelColumn } = await import('../src/components/sidePanel/SidePanelColumn.js')
const { useSidePanel } = await import('../src/components/sidePanel/useSidePanel.js')
prefs.applySidePanelOpen(true)
prefs.applySidePanelRatio(0.68)
// Only the agents panel: the stub channel intentionally serves no other
// panel's data, and mounting them would only exercise error boundaries.
prefs.applySidePanelPanels('agents')
const forwarded: Array<[string, string | undefined]> = []
const histState = (agentId: string): Record<string, unknown> => ({
  agentId, runId: 'hist-run-' + agentId, description: 'hist-side-task',
  provider: 'fake-provider', model: 'fx-model', status: 'unknown',
  startedAt: Date.now() - 60_000, output: [], outputEvents: [], toolCalls: [],
})
const histRows = [histState('agent-hist-1'), histState('agent-hist-2'), histState('agent-hist-3')]
const panelListeners = new Set<() => void>()
const stubChannel = {
  get version() { return 0 },
  get subagents() { return histRows },
  backgroundJobs: [] as unknown[],
  sessionId: 'parent-session',
  sessionRef: { backendId: 'fake-provider', sessionId: 'parent-session' },
  subagentControl: {
    interrupt: () => true,
    requestTokens: (id: string, scope?: string) => { forwarded.push([id, scope]) },
  },
  notify: () => {},
  subscribe: (listener: () => void) => { panelListeners.add(listener); return () => { panelListeners.delete(listener) } },
}
function SidePanelHarness(): React.ReactNode {
  const controller = useSidePanel({ columns: 120, fullscreen: true, editorOpen: false })
  const [, bump] = React.useState(0)
  React.useEffect(() => { controller.openPanel('agents', { focus: true }) }, [])
  React.useEffect(() => stubChannel.subscribe(() => bump(previous => previous + 1)), [])
  useInput((input, key) => { controller.handleKey(input, key as never); bump(previous => previous + 1) })
  return React.createElement(Box, { flexDirection: 'row', width: 120, height: 22 },
    React.createElement(Box, { width: controller.split ? controller.chatColumns : 120 }, React.createElement(Text, null, 'chat')),
    controller.split ? React.createElement(SidePanelColumn, { width: controller.panelColumns, controller, channel: stubChannel as never }) : null,
  )
}
await withTerminal(
  () => React.createElement(SidePanelHarness),
  async frame => {
    await settled(() => forwarded.length >= histRows.length)
    check('opening the dashboard asks once per rendered historical row',
      forwarded.length === histRows.length
      && new Set(forwarded.map(([id]) => id)).size === histRows.length,
      JSON.stringify(forwarded))
    check('the dashboard asks only for cumulative, never the detail-only last reading',
      forwarded.every(([, scope]) => scope === 'cumulative'), JSON.stringify(forwarded))
    await sleep(80) // 固定窗:pacing 按键前等面板稳定，首帧无单一可轮询锚点
    frame.stdin.write('\r')
    const opened = await settled(() => forwarded.some(([, scope]) => scope === 'all'), { timeoutMs: 3000 })
    check('opening a row asks for both readings',
      opened && forwarded.filter(([, scope]) => scope === 'all').length === 1
      && forwarded.find(([, scope]) => scope === 'all')?.[0] === 'agent-hist-1',
      JSON.stringify(forwarded))
  },
  120, 22,
)


console.log(failed === 0 ? '\nALL PASS' : `\n${failed} 项失败`)
process.exit(failed === 0 ? 0 : 1)
