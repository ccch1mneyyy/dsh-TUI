/**
 * Subagent token scope regression.
 *
 * The card, embedded card and detail summary read TWO different numbers from
 * TWO different sources:
 *   - cumulative — the host `tokenUsage` projection for the child Session,
 *     live via its change feed + bind snapshot, historical via
 *     sessionPersistence.stat -> sessionProjections.getProjectionsFromCache
 *     (0.3.0+; the legacy cachedSnapshot shape is the fallback);
 *   - last request — the last settled `assistant/message|attempt` usage,
 *     folded by the store (turn/step replacement, retry clear, seq dedupe)
 *     and, for history, replayed from the child log's bounded tail.
 *
 * A real cordis Context + createChannel runs over fake agents / subagents /
 * sessionProjections / sessionProjectionCache (0.4.0 shape) / sessionPersistence services;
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

/** Gates that hold one read open, so a live delivery can land mid-read. */
const statGates = new Map<string, Promise<void>>()
const openGates = new Map<string, Promise<void>>()
const gateFor = (gates: Map<string, Promise<void>>, id: string): Promise<void> | undefined => {
  const gate = gates.get(id)
  if (gate === undefined) return undefined
  gates.delete(id)
  return gate
}
const persistence = {
  async stat(id: string): Promise<{ eventCount?: number; header?: unknown } | undefined> {
    bump(id, 'stat')
    const gate = gateFor(statGates, id)
    if (gate !== undefined) await gate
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
    const gate = gateFor(openGates, id)
    if (gate !== undefined) await gate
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
const sessionProjections = {
  getProjections(session: { id: unknown }, keys: readonly string[]) {
    const value = projectionsBySession.get(String(session.id))
    return { values: keys.includes('tokenUsage') && value !== undefined ? { tokenUsage: value } : {} }
  },
  getProjectionsFromCache(header: { id?: unknown } | undefined, keys: readonly string[]) {
    const id = String(header?.id ?? '')
    bump(id, 'cache')
    if (!keys.includes('tokenUsage') || !cacheRows.has(id)) return undefined
    return { values: { tokenUsage: cacheRows.get(id) } }
  },
  onChanged(listener: (session: unknown, key: string, value: unknown) => void): () => void {
    projectionListeners.add(listener)
    return () => { projectionListeners.delete(listener) }
  },
}
// 0.4.0 keeps only raw checkpoint row reads on the cache service; the
// projection registry decodes and views them. `cachedSnapshot` no longer
// exists, so the fixture must not define it.
const projectionCache = {
  checkpointRowsForHeader(): undefined { return undefined },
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
    check('the default card shows the compact cumulative reading',
      await settled(() => frame.screen().includes('10.8m tok')) && !frame.screen().includes('240 tok'),
      frame.lines().find(line => line.includes('tok')) ?? '')
  },
  100, 10,
)
// The panel variant hides the meta line, so the reading rides its second
// line: a reading must show there, and a missing one must still read `— tok`.
await withTerminal(
  () => React.createElement(SubagentCard, { subagent: live, variant: 'panel' }),
  async frame => {
    check('the Ctrl+A panel card shows the compact cumulative reading',
      await settled(() => frame.screen().includes('10.8m tok')) && !frame.screen().includes('240 tok'),
      frame.lines().join(' | '))
  },
  100, 10,
)
await withTerminal(
  () => React.createElement(SubagentCard, { subagent: panel(MISSING)!, variant: 'panel' }),
  async frame => {
    check('a Ctrl+A panel card with no reading shows — tok, never 0 tok',
      await settled(() => frame.screen().includes('— tok')) && !frame.screen().includes('0 tok'),
      frame.lines().join(' | '))
  },
  100, 10,
)
// A split sidebar is narrower than the chat column: a 120-column terminal
// leaves the panel ~38 columns at the default ratio. The one metadata row
// must carry model, effort, elapsed AND the reading there — a row count of
// two alone would also pass if the model and effort were gated away, and a
// wrapped long model still leaves the reading on a row of its own.
const splitRow = {
  ...live,
  model: 'deepseek-chat',
  effort: 'high',
  status: 'completed' as const,
  startedAt: Date.now() - 60_000,
  completedAt: Date.now(),
}
await withTerminal(
  () => React.createElement(SubagentCard, { subagent: splitRow, variant: 'panel' }),
  async frame => {
    const rows = (): string[] => frame.lines().map(line => line.trim()).filter(Boolean)
    const metaRow = (): string => rows().find(row => row.includes('tok')) ?? ''
    const reading = await settled(() => frame.screen().includes('10.8m tok'))
    // The model either fits whole or is cut to a prefix plus `…`; a missing
    // segment (gated behind 56 columns) leaves the effort first and fails.
    const shownModel = metaRow().split(' · ')[0] ?? ''
    const modelVisible = shownModel === 'deepseek-chat'
      || (shownModel.endsWith('…') && 'deepseek-chat'.startsWith(shownModel.slice(0, -1)))
    check('a split-width panel card keeps model, effort, elapsed and the reading on one row',
      reading && !frame.screen().includes('240 tok') && rows().length === 2
      && metaRow().includes('high') && metaRow().includes('1m0s') && modelVisible,
      rows().join(' | '))
  },
  38, 10,
)
await withTerminal(
  () => React.createElement(SubagentCard, { subagent: panel(MISSING)!, variant: 'panel' }),
  async frame => {
    check('a split-width panel card with no reading still shows — tok',
      await settled(() => frame.screen().includes('— tok')) && !frame.screen().includes('0 tok'),
      frame.lines().filter(Boolean).join(' | '))
  },
  38, 10,
)
// Every narrower panel width must keep the reading intact on ONE metadata
// row: a row wider than its box wraps, which splits `10.8m` from `tok`, and
// a row that gives the reading up loses the number altogether. Widths 30–32
// wrapped and split the unit, while 34, 43 and 44 dropped the reading.
for (const cols of [30, 32, 34, 43, 44]) {
  await withTerminal(
    () => React.createElement(SubagentCard, { subagent: splitRow, variant: 'panel' }),
    async frame => {
      const rows = (): string[] => frame.lines().map(line => line.trim()).filter(Boolean)
      const reading = await settled(() => frame.screen().includes('10.8m tok'))
      const readingRows = rows().filter(row => row.includes('tok'))
      check(`${cols}-column panel keeps 10.8m tok intact on one metadata row`,
        reading && readingRows.length === 1 && readingRows[0]?.includes('10.8m tok') && rows().length === 2,
        rows().join(' | '))
    },
    cols, 10,
  )
}
// A dash is the missing-reading placeholder, not a number: it must give way
// before the model, effort or elapsed do, so the row keeps its facts.
for (const cols of [28, 34]) {
  const unread = { ...splitRow, cumulativeTokens: undefined, tokens: undefined }
  await withTerminal(
    () => React.createElement(SubagentCard, { subagent: unread, variant: 'panel' }),
    async frame => {
      const rows = (): string[] => frame.lines().map(line => line.trim()).filter(Boolean)
      const metaRow = (): string => rows().find(row => row.includes('high')) ?? ''
      const settledRow = await settled(() => rows().some(row => row.includes('high')))
      const shownModel = metaRow().split(' · ')[0] ?? ''
      const modelVisible = shownModel === 'deepseek-chat'
        || (shownModel.endsWith('…') && 'deepseek-chat'.startsWith(shownModel.slice(0, -1)))
      check(`${cols}-column panel with a dash reading keeps model, effort and elapsed, dropping the dash first`,
        settledRow && rows().length === 2 && modelVisible && metaRow().includes('1m0s')
        && !frame.screen().includes('— tok'),
        rows().join(' | '))
    },
    cols, 10,
  )
}
// A restored workflow/team row folds back completed/failed/cancelled — never
// `unknown` — and still has to ask for the reading it is missing.
const restoredRow = {
  agentId: 'restored-child', runId: 'restored-run', description: 'restored task',
  provider: 'fake-provider', model: 'model-00', status: 'completed' as const,
  startedAt: Date.now() - 30_000, completedAt: Date.now() - 1_000,
  output: [], outputEvents: [], toolCalls: [],
}
const restoredCardAsks: string[] = []
await withTerminal(
  () => React.createElement(SubagentCard, {
    subagent: restoredRow,
    onRequestTokens: (id: string) => { restoredCardAsks.push(id) },
  }),
  async frame => {
    await settled(() => restoredCardAsks.length > 0)
    check('a restored completed card asks for its missing cumulative',
      restoredCardAsks.length === 1 && restoredCardAsks[0] === 'restored-child',
      JSON.stringify(restoredCardAsks))
  },
  100, 10,
)
const restoredDetailAsks: Array<[string, string | undefined]> = []
await withTerminal(
  () => React.createElement(SubagentDetailScene, {
    subagent: restoredRow, onBack: () => {},
    onRequestTokens: (id: string, scope?: string) => { restoredDetailAsks.push([id, scope]) },
  }),
  async frame => {
    await settled(() => restoredDetailAsks.length > 0)
    check('a restored completed detail asks for both readings once',
      restoredDetailAsks.length === 1 && restoredDetailAsks[0]?.[0] === 'restored-child'
      && restoredDetailAsks[0]?.[1] === 'all',
      JSON.stringify(restoredDetailAsks))
  },
  120, 40,
)
// Visibility gates: PanelHost keeps an enabled-but-hidden panel mounted with
// visible=false. Neither the detail nor the dashboard may start historical
// reads before the view is actually shown, and a missing callback must not
// consume the one-shot ref before a later render supplies it.
const hiddenDetailAsks: Array<[string, string | undefined]> = []
let showHiddenDetail: (visible: boolean) => void = () => {}
function HiddenDetailHarness(): React.ReactNode {
  const [visible, setVisible] = React.useState(false)
  showHiddenDetail = setVisible
  return React.createElement(SubagentDetailScene, {
    subagent: restoredRow, onBack: () => {}, visible,
    onRequestTokens: (id: string, scope?: string) => { hiddenDetailAsks.push([id, scope]) },
  })
}
await withTerminal(
  () => React.createElement(HiddenDetailHarness),
  async () => {
    await sleep(30) // 固定窗:探针 隐藏详情保持零读取，等观察窗
    check('a hidden detail panel does not request token backfill',
      hiddenDetailAsks.length === 0, JSON.stringify(hiddenDetailAsks))
    showHiddenDetail(true)
    const asked = await settled(() => hiddenDetailAsks.length > 0)
    check('a detail panel asks once when it becomes visible',
      asked && hiddenDetailAsks.length === 1 && hiddenDetailAsks[0]?.[0] === 'restored-child'
      && hiddenDetailAsks[0]?.[1] === 'all',
      JSON.stringify(hiddenDetailAsks))
  },
  120, 40,
)
const lateCardAsks: string[] = []
let setLateCardCallback: (enabled: boolean) => void = () => {}
function LateCardCallbackHarness(): React.ReactNode {
  const [enabled, setEnabled] = React.useState(false)
  setLateCardCallback = setEnabled
  return React.createElement(SubagentCard, {
    subagent: restoredRow,
    ...(enabled ? { onRequestTokens: (id: string) => { lateCardAsks.push(id) } } : {}),
  })
}
await withTerminal(
  () => React.createElement(LateCardCallbackHarness),
  async () => {
    await sleep(30) // 固定窗:探针 无回调渲染不得提前占用 one-shot ref，等观察窗
    check('a card mounted without the callback does not consume its one-shot guard',
      lateCardAsks.length === 0, JSON.stringify(lateCardAsks))
    setLateCardCallback(true)
    const asked = await settled(() => lateCardAsks.length > 0)
    check('the card asks once when the callback arrives',
      asked && lateCardAsks.length === 1 && lateCardAsks[0] === 'restored-child',
      JSON.stringify(lateCardAsks))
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
// The rail cannot read a restored row's cumulative by itself: the scene must
// ask once for a missing reading, and must not ask when it already has one.
const viewRequests: string[] = []
let rerenderAgentView: () => void = () => {}
let agentViewRenders = 0
function AgentViewAskOnceHarness(): React.ReactNode {
  const [, bump] = React.useState(0)
  agentViewRenders += 1
  rerenderAgentView = () => bump(previous => previous + 1)
  return React.createElement(AgentTranscriptScene, {
    subagent: panel(MISSING)!, source: { kind: 'transcript-card', rowId: 7 }, onExit: () => {},
    roster: [panel(MISSING)!], onRequestTokens: (id: string) => { viewRequests.push(id) },
  })
}
await withTerminal(
  () => React.createElement(AgentViewAskOnceHarness),
  async frame => {
    await settled(() => viewRequests.length === 1)
    check('the Agent View asks once for a missing historical cumulative',
      viewRequests.length === 1 && viewRequests[0] === MISSING, JSON.stringify(viewRequests))
    // Production hands the scene a fresh callback on every render. The ref
    // guard, not the effect's dependency identity, must keep that re-render
    // from asking again for the same missing agent.
    const renders = agentViewRenders
    rerenderAgentView()
    await settled(() => agentViewRenders > renders)
    await settled(() => viewRequests.length > 1, { timeoutMs: 300 })
    check('a re-render with a new callback does not ask again for the same agent',
      agentViewRenders > renders && viewRequests.length === 1, JSON.stringify(viewRequests))
  },
  120, 40,
)
const reusedRequests: string[] = []
await withTerminal(
  () => React.createElement(AgentTranscriptScene, {
    subagent: live, source: { kind: 'chat' }, onExit: () => {}, roster: [live],
    onRequestTokens: (id: string) => { reusedRequests.push(id) },
  }),
  async frame => {
    await settled(() => frame.screen().includes('10.8m tok'))
    await sleep(30) // 固定窗:探针 已有读数不得触发回填
    check('the Agent View does not ask for a reading it already has',
      reusedRequests.length === 0, JSON.stringify(reusedRequests))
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
// A second ensure while the first read is in flight must ride that same
// request: only the projection's dedupe map stands between N mounts of one
// row and N metadata reads.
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
await sleep(20) // 固定窗:探针 两个读数都已在场，重复 ensure 直接返回，不得新增读取
check('a row that already has both readings is not re-read',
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
// A miss is final: the dedupe entries keep a second mount/view from paying
// for the same missing read again. Pin the first ask's reads first — a
// 0-vs-0 comparison would pass even if the request never reached persistence.
const missingProbe = counterOf(MISSING)
check('the missing reading really probes persistence (stat + open)',
  missingProbe.stat === 2 && missingProbe.open === 1 && missingProbe.cache === 0,
  JSON.stringify(missingProbe))
const beforeMissing = { ...counterOf(MISSING) }
requestTokens(MISSING, 'all')
await sleep(30) // 固定窗:探针 第二次 ensure 不得新增读取
const afterMissing = { ...counterOf(MISSING) }
check('a missing reading is final: a later ask does not re-read',
  afterMissing.stat === beforeMissing.stat && afterMissing.cache === beforeMissing.cache
  && afterMissing.open === beforeMissing.open,
  JSON.stringify({ before: beforeMissing, after: afterMissing }))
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

// ── a live reading that lands mid-read wins over the older history ──────
// The historical reads are async: a feed delivery can fill the field while a
// read is in flight. That result must be dropped, never applied on top.
const RACE = 'race-child'
const RACE_LAST = 'race-last-child'
const sessionVersion = (await import('@deepseek-ai/dsh-session')).SESSION_FORMAT_VERSION
catalogIds.push(RACE, RACE_LAST)
parentEvent(catalog(RACE))
parentEvent(catalog(RACE_LAST))
await settled(() => channel.subagents.length === catalogIds.length)
const raceSession = { id: RACE, seq: 0, events: [], header: { parentSession: 'parent-session', origin: 'subagent' } }
liveSessions.set(RACE, { status: 'running', session: raceSession, options: { provider: 'fake-provider', model: 'model-00' } } as never)
cacheRows.set(RACE, wire(100, 50, 25, 5)) // 180 — older than the live 9,000
logs.set(RACE, { header: { version: sessionVersion, id: RACE, parentSession: 'parent-session' }, events: [] })
emit('subagent/start', { id: RACE, runId: 'race-run-1', provider: 'fake-provider' })
await settled(() => panel(RACE) !== undefined)

let releaseStat!: () => void
statGates.set(RACE, new Promise<void>(resolve => { releaseStat = resolve }))
requestTokens(RACE, 'cumulative')
// The read has to be parked at the gate before the live value lands, or the
// test would assert the live value survived with no historical read racing it.
const statGate = await settled(() => counterOf(RACE).stat === 1) // the cache read is held open
check('the historical cumulative is parked at the gate before the live value',
  statGate && counterOf(RACE).cache === 0, JSON.stringify(counterOf(RACE)))
pushTotals(raceSession, wire(5_000, 3_000, 900, 100)) // 9,000 live
await settled(() => panel(RACE)?.cumulativeTokens?.total === 9_000)
releaseStat()
// The cache read is the historical read's last step before its value reaches
// the reducer, and the apply runs on the following microtask: waiting for that
// step (rather than a fixed window) proves a read actually ran this race.
const historyDelivered = await settled(() => counterOf(RACE).cache === 1)
check('a live cumulative that lands mid-read is not overwritten by the older history',
  statGate && historyDelivered && panel(RACE)?.cumulativeTokens?.total === 9_000,
  JSON.stringify({ cumulative: panel(RACE)?.cumulativeTokens, reads: counterOf(RACE) }))

const raceLastSession = { id: RACE_LAST, seq: 0, events: [], header: { parentSession: 'parent-session', origin: 'subagent' } }
liveSessions.set(RACE_LAST, { status: 'running', session: raceLastSession, options: { provider: 'fake-provider', model: 'model-00' } } as never)
projectionsBySession.set(RACE_LAST, wire(900, 400, 100, 100)) // 1,500 baseline
logs.set(RACE_LAST, {
  header: { version: sessionVersion, id: RACE_LAST, parentSession: 'parent-session' },
  events: [{ type: 'assistant/message', seq: 1, data: { turn: 1, step: 1, usage: { inputTokens: 7, outputTokens: 3 } } }],
})
// A resumed live child discovered from the catalog (no fresh run started in
// this process): its historical last sample is eligible for backfill, so the
// race below still exercises a real tail read against a landing live sample.
parentEvent(catalog(RACE_LAST))
await settled(() => panel(RACE_LAST)?.cumulativeTokens !== undefined)

let releaseOpen!: () => void
openGates.set(RACE_LAST, new Promise<void>(resolve => { releaseOpen = resolve }))
requestTokens(RACE_LAST, 'all') // the cumulative is present: only the tail read runs
// Same shape as above: park the tail read at the log before the live sample.
const openGate = await settled(() => counterOf(RACE_LAST).open === 1) // the log read is held open
check('the historical tail read is parked at the log before the live sample',
  openGate && counterOf(RACE_LAST).rangeEvents === 0, JSON.stringify(counterOf(RACE_LAST)))
childEvent(raceLastSession, { type: 'assistant/message', seq: 5, data: { turn: 1, step: 1, usage: { inputTokens: 200, outputTokens: 40 } } })
await settled(() => panel(RACE_LAST)?.tokens?.total === 240)
releaseOpen()
// The tail's range read is where the older 10 is folded and handed to the
// reducer: wait for it, then assert the live 240 survived.
const tailDelivered = await settled(() => counterOf(RACE_LAST).rangeEvents === 1)
check('a live last request that lands mid-read is not overwritten by the older tail',
  openGate && tailDelivered && panel(RACE_LAST)?.tokens?.total === 240,
  JSON.stringify({ last: panel(RACE_LAST)?.tokens, reads: counterOf(RACE_LAST) }))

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
// A history read started for a stored child must not become the sample of a
// run that starts while the read is in flight: the new run begins without one.
{
  const RUN_SWITCH = 'run-switch-child'
  catalogIds.push(RUN_SWITCH)
  parentEvent(catalog(RUN_SWITCH))
  await settled(() => channel.subagents.some(row => row.agentId === RUN_SWITCH))
  logs.set(RUN_SWITCH, {
    header: { version: sessionVersion, id: RUN_SWITCH, parentSession: 'parent-session' },
    events: [{ type: 'assistant/message', seq: 1, data: { turn: 1, step: 1, usage: { inputTokens: 200, outputTokens: 40 } } }],
  })
  let releaseOpen!: () => void
  openGates.set(RUN_SWITCH, new Promise<void>(resolve => { releaseOpen = resolve }))
  requestTokens(RUN_SWITCH, 'last')
  const parked = await settled(() => counterOf(RUN_SWITCH).open === 1)
  emit('subagent/start', { id: RUN_SWITCH, runId: 'switch-run-2', provider: 'fake-provider' })
  await settled(() => panel(RUN_SWITCH)?.runId === 'switch-run-2')
  releaseOpen()
  const delivered = await settled(() => counterOf(RUN_SWITCH).rangeEvents === 1)
  check('a straggler read from before a run start does not become the new run sample',
    parked && delivered && panel(RUN_SWITCH)?.tokens === undefined,
    JSON.stringify({ reads: counterOf(RUN_SWITCH), tokens: panel(RUN_SWITCH)?.tokens ?? null }))
}
{
  // A request issued AFTER run 2 starts must not backfill run 1's last
  // sample from the persisted tail either: the new run's slot stays `—`
  // until the new run settles its own first request.
  const LATE_RUN = 'late-run-child'
  catalogIds.push(LATE_RUN)
  parentEvent(catalog(LATE_RUN))
  await settled(() => channel.subagents.some(row => row.agentId === LATE_RUN))
  logs.set(LATE_RUN, {
    header: { version: sessionVersion, id: LATE_RUN, parentSession: 'parent-session' },
    events: [{ type: 'assistant/message', seq: 1, data: { turn: 1, step: 1, usage: { inputTokens: 120, outputTokens: 20 } } }],
  })
  emit('subagent/start', { id: LATE_RUN, runId: 'late-run-2', provider: 'fake-provider' })
  await settled(() => panel(LATE_RUN)?.runId === 'late-run-2')
  const beforeLate = { ...counterOf(LATE_RUN) }
  requestTokens(LATE_RUN, 'all')
  await sleep(40) // 固定窗:探针 新 run 的首个样本到达前，尾部读取不得回填 last
  check('a new run does not backfill last from the prior run log tail',
    panel(LATE_RUN)?.tokens === undefined && counterOf(LATE_RUN).open === beforeLate.open
    && counterOf(LATE_RUN).rangeEvents === beforeLate.rangeEvents,
    JSON.stringify({ tokens: panel(LATE_RUN)?.tokens ?? null, reads: counterOf(LATE_RUN) }))
}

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

// ── streamed usage belongs to the abandoned attempt too ──────────────────
// The live stream transports (legacy assistant/chunk events and
// agent/assistant-stream frames) write `tokens` without a durable seq, so
// llm/retry-started must still close that sample; an abandoned stream end
// without a retry event closes it as well.
const streamRetrySession = { id: 'stream-retry-child', seq: 0, events: [], header: { parentSession: 'parent-session', origin: 'subagent' } }
liveSessions.set('stream-retry-child', { status: 'running', session: streamRetrySession, options: { provider: 'fake-provider', model: 'model-00' } } as never)
emit('subagent/start', { id: 'stream-retry-child', runId: 'stream-retry-run', provider: 'fake-provider' })
await settled(() => panel('stream-retry-child') !== undefined)
childEvent(streamRetrySession, { type: 'assistant/chunk', data: { chunk: { type: 'usage', usage: { inputTokens: 30, outputTokens: 5 } } } })
await settled(() => panel('stream-retry-child')?.tokens?.total === 35)
check('a legacy chunk usage sample fills the live last reading',
  panel('stream-retry-child')?.tokens?.total === 35, JSON.stringify(panel('stream-retry-child')?.tokens))
childEvent(streamRetrySession, { type: 'llm/retry-started', seq: 30, data: { turn: 1, step: 1 } })
await settled(() => panel('stream-retry-child')?.tokens === undefined)
check('llm/retry-started clears a legacy streamed chunk sample',
  panel('stream-retry-child')?.tokens === undefined, JSON.stringify(panel('stream-retry-child')?.tokens))
const streamFrame = (frame: Record<string, unknown>): void =>
  emit('agent/assistant-stream', { agent: { session: streamRetrySession }, frame })
streamFrame({ type: 'start', attemptId: 'att-1', revision: 1, turn: 1, step: 1 })
streamFrame({ type: 'chunk', attemptId: 'att-1', revision: 2, index: 0, time: Date.now(), chunk: { type: 'usage', usage: { inputTokens: 40, outputTokens: 4 } } })
await settled(() => panel('stream-retry-child')?.tokens?.total === 44)
check('a live stream usage frame fills the last reading',
  panel('stream-retry-child')?.tokens?.total === 44, JSON.stringify(panel('stream-retry-child')?.tokens))
childEvent(streamRetrySession, { type: 'llm/retry-started', seq: 31, data: { turn: 1, step: 1 } })
await settled(() => panel('stream-retry-child')?.tokens === undefined)
check('llm/retry-started clears the abandoned stream frame sample',
  panel('stream-retry-child')?.tokens === undefined, JSON.stringify(panel('stream-retry-child')?.tokens))
streamFrame({ type: 'start', attemptId: 'att-2', revision: 3, turn: 1, step: 2 })
streamFrame({ type: 'chunk', attemptId: 'att-2', revision: 4, index: 0, time: Date.now(), chunk: { type: 'usage', usage: { inputTokens: 60, outputTokens: 6 } } })
await settled(() => panel('stream-retry-child')?.tokens?.total === 66)
streamFrame({ type: 'end', attemptId: 'att-2', revision: 5, index: 1, outcome: { kind: 'abandoned' } })
await settled(() => panel('stream-retry-child')?.tokens === undefined)
check('an abandoned stream end clears its live usage sample',
  panel('stream-retry-child')?.tokens === undefined, JSON.stringify(panel('stream-retry-child')?.tokens))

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
const histState = (agentId: string): Record<string, unknown> => ({
  agentId, runId: 'hist-run-' + agentId, description: 'hist-side-task',
  provider: 'fake-provider', model: 'fx-model', status: 'unknown',
  startedAt: Date.now() - 60_000, output: [], outputEvents: [], toolCalls: [],
})
// The agents panel is enabled by default and mounted with visible=false while
// another panel is active. That hidden mount must not start historical reads;
// switching to it asks once per row, and switching away/back asks nothing.
prefs.applySidePanelPanels('jobs,agents')
const hiddenForwarded: Array<[string, string | undefined]> = []
const hiddenRows = [histState('hidden-hist-1'), histState('hidden-hist-2')]
const hiddenListeners = new Set<() => void>()
const hiddenChannel = {
  get version() { return 0 },
  get subagents() { return hiddenRows },
  backgroundJobs: [] as unknown[],
  sessionId: 'parent-session',
  sessionRef: { backendId: 'fake-provider', sessionId: 'parent-session' },
  subagentControl: {
    interrupt: () => true,
    requestTokens: (id: string, scope?: string) => { hiddenForwarded.push([id, scope]) },
  },
  notify: () => {},
  subscribe: (listener: () => void) => { hiddenListeners.add(listener); return () => { hiddenListeners.delete(listener) } },
}
let switchHiddenPanel: (id: string) => void = () => {}
function HiddenAgentsHarness(): React.ReactNode {
  const controller = useSidePanel({ columns: 120, fullscreen: true, editorOpen: false })
  const [, bump] = React.useState(0)
  switchHiddenPanel = (id: string) => controller.openPanel(id, { focus: true })
  React.useEffect(() => { controller.openPanel('jobs', { focus: true }) }, [])
  React.useEffect(() => hiddenChannel.subscribe(() => bump(previous => previous + 1)), [])
  return React.createElement(Box, { flexDirection: 'row', width: 120, height: 22 },
    React.createElement(Box, { width: controller.split ? controller.chatColumns : 120 }, React.createElement(Text, null, 'chat')),
    controller.split ? React.createElement(SidePanelColumn, { width: controller.panelColumns, controller, channel: hiddenChannel as never }) : null,
  )
}
await withTerminal(
  () => React.createElement(HiddenAgentsHarness),
  async () => {
    await sleep(40) // 固定窗:探针 隐藏 agents 面板挂载后保持零读取，等观察窗
    check('an enabled but hidden agents panel performs no historical token reads',
      hiddenForwarded.length === 0, JSON.stringify(hiddenForwarded))
    switchHiddenPanel('agents')
    const opened = await settled(() => hiddenForwarded.length >= hiddenRows.length)
    check('switching to the agents panel asks once per historical row',
      opened && hiddenForwarded.length === hiddenRows.length
      && new Set(hiddenForwarded.map(([id]) => id)).size === hiddenRows.length
      && hiddenForwarded.every(([, scope]) => scope === 'cumulative'),
      JSON.stringify(hiddenForwarded))
    switchHiddenPanel('jobs')
    await sleep(40) // 固定窗:pacing 切走面板后等隐藏态稳定
    switchHiddenPanel('agents')
    await sleep(40) // 固定窗:探针 切回不得重复请求，等观察窗
    check('switching away and back does not re-request token backfill',
      hiddenForwarded.length === hiddenRows.length, JSON.stringify(hiddenForwarded))
  },
  120, 22,
)
// Only the agents panel for the row-open/forwarding check below: the stub
// channel intentionally serves no other panel's data.
prefs.applySidePanelPanels('agents')
const forwarded: Array<[string, string | undefined]> = []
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

// ── binding-invalidated historical reads are retryable ───────────────────
const { createSubagentProjection, STALE_CHILD_READ_ERROR: STALE_NAME } = await import('../src/dsh-adapter/channel/subagent-projection.js')
const staleState = {
  rows: [] as Array<Record<string, unknown>>,
  subagents: [] as unknown[],
  subagentCost: [] as unknown[],
  emit() {},
  emitStream() {},
}
let staleReads = 0
const staleProjection = createSubagentProjection(() => staleState as never, {
  rowIds: { value: 0 },
  agent: () => ({ session: { id: 'parent-session' } }) as never,
  subagents: () => undefined,
  lookupChild: () => undefined,
  historicalTotals: async () => {
    staleReads += 1
    if (staleReads === 1) {
      const error = new Error('binding changed')
      error.name = STALE_NAME
      throw error
    }
    return { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, total: 3 }
  },
})
staleProjection.onParentEvent({
  type: 'subagent/catalog', seq: 0,
  data: { version: 3, childId: 'stale-child', childCreatedAt: Date.now(), mode: 'continuable', label: 'stale task' },
})
staleProjection.control.requestTokens?.('stale-child', 'cumulative')
await sleep(30) // 固定窗:探针 stale rejection 处理完成后才能确认去重键已释放
check('a binding-invalidated historical read is not cached as a permanent miss',
  staleProjection.store.get('stale-child')?.cumulativeTokens === undefined && staleReads === 1,
  JSON.stringify({ reads: staleReads }))
staleProjection.control.requestTokens?.('stale-child', 'cumulative')
const staleRetried = await settled(() => staleReads === 2 && staleProjection.store.get('stale-child')?.cumulativeTokens?.total === 3)
check('a later view retries the historical read after binding invalidation',
  staleRetried, JSON.stringify({ reads: staleReads, tokens: staleProjection.store.get('stale-child')?.cumulativeTokens }))
staleProjection.dispose()

// The ≤0.2.2 cache shape stays a fallback for older host lines.
const { readChildTokenTotals } = await import('../src/dsh-adapter/channel/subagent-transcript.js')
const legacyTotals = await readChildTokenTotals({
  capture: () => ({ sessionId: 'parent-session', generation: 1, session: {} }),
  isCurrent: () => true,
  subagents: () => undefined,
  persistence: () => ({ stat: async () => ({ header: { id: 'legacy-child', parentSession: 'parent-session' } }) }) as never,
  projectionCache: () => ({
    cachedSnapshot: (_meta: unknown, keys?: readonly string[]) => ({
      values: keys?.includes('tokenUsage') ? { tokenUsage: wire(5, 4, 3, 2) } : {},
    }),
  }),
}, 'legacy-child')
check('the legacy cachedSnapshot shape remains a fallback for older hosts',
  legacyTotals?.total === 14, JSON.stringify(legacyTotals))


console.log(failed === 0 ? '\nALL PASS' : `\n${failed} 项失败`)
process.exit(failed === 0 ? 0 : 1)
