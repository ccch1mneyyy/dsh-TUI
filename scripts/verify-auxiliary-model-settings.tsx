/**
 * `/settings → 辅助模型` regression.
 *
 * Covers the auxiliary-models settings page over both host shapes:
 * - DSH 0.4+ (ctx.auxiliaryModel + `auxiliary-model` namespace): shared
 *   automatic preview, task slots, recap card, writes and atomic effort clears;
 * - DSH ≤0.3.0 (ctx.llm only): recap card with auxiliary hidden;
 * - dynamic slot add/remove through `auxiliary-model/changed`, catalog refresh
 *   through `llm/models-updated` / `llm/adapters-updated`;
 * - same-namespace `dsh-tui` cards (generic recapOnOpen + recap model) stay
 *   independent in the Settings screen;
 * - invalid reasoning efforts are rejected before saving;
 * - Tab navigation and 60-column inline/fullscreen screen output.
 *
 * Run: node --import tsx/esm scripts/verify-auxiliary-model-settings.tsx
 */
process.env.FORCE_COLOR = '3'
process.env.DSH_TUI_LANG = 'zh'
await import('./lib/fake-home.mjs')

const [
  { PassThrough, Writable },
  React,
  { Terminal: XTerm },
  { render, AlternateScreen },
  { Settings },
  { SETTING_DEFINITIONS },
  { createAuxiliaryModels, AUXILIARY_MODELS_PAGE, mergeSettingsSections },
  { SettingsForm },
  { getLocalSettingsSectionsHost },
  { stringWidth },
  { settle, settled, sleep, viewportLines },
] = await Promise.all([
  import('node:stream'),
  import('react'),
  import('@xterm/headless'),
  import('../src/ui.js'),
  import('../src/screens/Settings.js'),
  import('../src/settings/definitions.js'),
  import('../src/dsh-adapter/channel/auxiliary-models.js'),
  import('../src/dsh-adapter/settingsEditor.js'),
  import('../src/dsh-adapter/settings-sections.js'),
  import('../src/ink/stringWidth.js'),
  import('./lib/term-test.mjs'),
])

const COLS = 180
const ROWS = 36
const PROVIDERS = [
  { id: 'deepseek-account', name: 'DeepSeek Account' },
  { id: 'deepseek-official', name: 'DeepSeek Official' },
]
const MODELS = {
  'deepseek-account': ['deepseek-flash', 'deepseek-pro'],
  'deepseek-official': ['deepseek-flash'],
}
const REASONING = {
  'deepseek-account/deepseek-flash': [
    { id: 'low', name: 'Low' },
    { id: 'high', name: 'High' },
    { id: 'max', name: 'Max' },
  ],
  'deepseek-account/deepseek-pro': [
    { id: 'low', name: 'Low' },
    { id: 'medium', name: 'Medium' },
  ],
  'deepseek-official/deepseek-flash': [
    { id: 'low', name: 'Low' },
    { id: 'medium', name: 'Medium' },
    { id: 'high', name: 'High' },
  ],
}

type PathOp =
  | { readonly op: 'set'; readonly path: readonly string[]; readonly value: unknown }
  | { readonly op: 'unset'; readonly path: readonly string[] }

function setAt(target: Record<string, unknown>, path: readonly string[], value: unknown): void {
  let cursor = target
  for (const key of path.slice(0, -1)) {
    const next = cursor[key]
    if (typeof next !== 'object' || next === null || Array.isArray(next)) cursor[key] = {}
    cursor = cursor[key] as Record<string, unknown>
  }
  cursor[path.at(-1)!] = value
}

function unsetAt(target: Record<string, unknown>, path: readonly string[]): void {
  let cursor: unknown = target
  for (const key of path.slice(0, -1)) {
    if (typeof cursor !== 'object' || cursor === null) return
    cursor = (cursor as Record<string, unknown>)[key]
  }
  if (typeof cursor === 'object' && cursor !== null) delete (cursor as Record<string, unknown>)[path.at(-1)!]
}

type BeforeWriteApply = (args: { ns: string; ops: readonly PathOp[]; attempt: number }) => Promise<void> | void

function createHost(
  initial: Record<string, { value: Record<string, unknown>; user?: Record<string, unknown> }>,
  beforeWriteApply?: BeforeWriteApply,
) {
  const docs = new Map<string, { revision: number; value: Record<string, unknown>; user: Record<string, unknown> }>()
  for (const [ns, seed] of Object.entries(initial)) {
    docs.set(ns, {
      revision: 1,
      value: structuredClone(seed.value),
      user: structuredClone(seed.user ?? {}),
    })
  }
  const writes: { ns: string; ops: readonly PathOp[]; expectedRevision: number | undefined }[] = []
  let writeAttempts = 0
  const host = {
    docs,
    writes,
    listNamespaces: () => [...docs.entries()].map(([ns, doc]) => ({
      ns,
      revision: doc.revision,
      applies: 'live' as const,
      // Mirrors DSH 0.4 SettingsForms.describe(): only volatile fields survive
      // projectForm, so AuxiliaryModel's `candidates` is never in the value.
      value: ns === 'auxiliary-model'
        ? Object.fromEntries(Object.entries(structuredClone(doc.value)).filter(([key]) => key === 'model' || key === 'reasoningEffort'))
        : structuredClone(doc.value),
      user: structuredClone(doc.user),
    })),
    write: async (ns: string, ops: readonly PathOp[], expectedRevision?: number) => {
      writeAttempts += 1
      writes.push({ ns, ops: structuredClone(ops) as readonly PathOp[], expectedRevision })
      const doc = docs.get(ns)
      if (doc === undefined) throw new Error(`unknown namespace ${ns}`)
      if (expectedRevision !== undefined && expectedRevision !== doc.revision) {
        throw Object.assign(new Error(`revision conflict for ${ns}`), { code: 'SETTINGS_CONFLICT' })
      }
      await beforeWriteApply?.({ ns, ops, attempt: writeAttempts })
      for (const op of ops) {
        if (op.op === 'set') {
          setAt(doc.user, op.path, op.value)
          setAt(doc.value, op.path, op.value)
        } else {
          unsetAt(doc.user, op.path)
          unsetAt(doc.value, op.path)
        }
      }
      doc.revision += 1
    },
    credentialConfigured: async () => false,
    writeCredential: async () => undefined,
  }
  return host
}

function createFixture(options: { auxiliary: boolean; beforeWriteApply?: BeforeWriteApply }) {
  const host = createHost(options.auxiliary ? {
    'dsh-tui': { value: { recapOnOpen: true, recap: {} } },
    'auxiliary-model': {
      value: {
        model: 'automatic',
        candidates: [
          { provider: 'deepseek-account', model: 'deepseek-flash' },
          { provider: 'deepseek-official', model: 'deepseek-flash' },
        ],
      },
    },
    'auxiliary-model-session-title': { value: {} },
    'auxiliary-model-timeline-report': { value: {} },
    'auxiliary-model-translation': { value: {} },
    'auxiliary-model-auto-review': { value: {} },
  } : {
    'dsh-tui': { value: { recapOnOpen: true, recap: {} } },
  }, options.beforeWriteApply)
  const listeners = new Set<() => void>()
  let emitCount = 0
  const emit = (): void => {
    emitCount += 1
    for (const listener of [...listeners]) listener()
  }
  let descriptors: Record<string, unknown>[] = options.auxiliary ? [
    { id: 'session-title', settingsNs: 'auxiliary-model-session-title', label: { en: 'Session titles', zh: '会话标题' }, defaultModel: 'auxiliary', defaultEffort: 'lowest', notice: 'sessionLog' },
    { id: 'timeline-report', settingsNs: 'auxiliary-model-timeline-report', label: { en: 'Timeline reports', zh: '时间线报告' }, defaultModel: 'auxiliary', defaultEffort: 'inherit', notice: 'history' },
    { id: 'translation', settingsNs: 'auxiliary-model-translation', label: { en: 'Translation', zh: '翻译' }, defaultModel: 'auxiliary', defaultEffort: 'lowest' },
    { id: 'auto-review', settingsNs: 'auxiliary-model-auto-review', label: { en: 'Auto review', zh: '自动审查' }, defaultModel: 'primary', defaultEffort: 'inherit', notice: 'fullAccess' },
    { id: 'orphan', settingsNs: 'auxiliary-model-orphan', label: { en: 'Orphan', zh: '孤儿' }, defaultModel: 'auxiliary', defaultEffort: 'lowest' },
  ] : []
  const events = new Map<string, Set<() => void>>()
  const providerResponders: Array<() => Promise<readonly { id: string; name: string }[]>> = []
  const resolveRouteResponders = new Map<string, Array<() => Promise<unknown>>>()
  const resolveCalls: string[] = []
  const failResolveRoutes = new Set<string>()
  const listModelsCalls: string[] = []
  let listProvidersCalls = 0
  const ctx = {
    get(name: string) {
      if (name === 'llm') return llm
      if (name === 'auxiliaryModel' && options.auxiliary) return auxiliaryService
      return undefined
    },
    on(event: string, handler: () => void) {
      const handlers = events.get(event) ?? new Set<() => void>()
      handlers.add(handler)
      events.set(event, handlers)
      return () => { handlers.delete(handler) }
    },
  }
  const fire = (event: string): void => {
    for (const handler of [...(events.get(event) ?? [])]) handler()
  }
  const catalogFailures = new Set<string>()
  const llm = {
    async listProviders() {
      listProvidersCalls += 1
      const responder = providerResponders.shift()
      if (responder !== undefined) return await responder()
      return PROVIDERS
    },
    async listModels(provider: string) {
      listModelsCalls.push(provider)
      if (catalogFailures.has(provider)) throw new Error(`catalog failed for ${provider}`)
      return (MODELS[provider as keyof typeof MODELS] ?? []).map(id => ({ id, name: id }))
    },
    async resolveModelInfo(provider: string, model: string) {
      const route = `${provider}/${model}`
      resolveCalls.push(route)
      const responder = resolveRouteResponders.get(route)?.shift()
      if (responder !== undefined) return await responder()
      if (failResolveRoutes.has(route)) throw new Error(`resolve failed for ${route}`)
      const efforts = REASONING[`${provider}/${model}` as keyof typeof REASONING]
      if (efforts === undefined) throw new Error(`unknown model ${provider}/${model}`)
      return { provider, id: model, name: model, reasoning: { efforts } }
    },
  }
  const auxiliaryService = {
    list: () => descriptors,
    previewAutomatic(catalog: ReadonlyMap<string, readonly { id: string }[] | null>) {
      const candidates = (host.docs.get('auxiliary-model')?.value.candidates ?? []) as { provider: string; model: string }[]
      for (const { provider, model } of candidates) {
        const listing = catalog.get(provider)
        if (listing === null) return null
        if (listing?.some(item => item.id === model)) return { provider, model }
      }
      return 'primary'
    },
  }
  const controller = createAuxiliaryModels({
    ctx: ctx as never,
    settingsNamespace: 'dsh-tui',
    namespaces: () => host.listNamespaces(),
    primaryRoute: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }),
    onChange: () => emit(),
  })
  const mainSection = {
    ns: 'dsh-tui',
    title: 'dsh-tui',
    fields: [{
      ...SETTING_DEFINITIONS.recapOnOpen,
      path: ['recapOnOpen'],
      group: undefined,
      format: (value: unknown) => String(value ?? true),
    }],
  }
  const channel = {
    settingsHost: () => host,
    settingsSections: () => [mainSection, ...controller.sections()],
    subscribeSettingsSections: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  return {
    host,
    ctx,
    controller,
    channel,
    emit,
    fire,
    catalogFailures,
    providerResponders,
    resolveRouteResponders,
    resolveCalls,
    failResolveRoutes,
    listModelsCalls,
    providerCalls: () => listProvidersCalls,
    emitCount: () => emitCount,
    setDescriptors(next: Record<string, unknown>[]) { descriptors = next },
  }
}

/**
 * R9/R10: a 60-column frame must not wrap any terminal row, must stay within
 * 60 display cells (not code units), and every visible card edge must close
 * its left/right borders at the full frame width.
 */
function assert60ColumnFrame(ui: Awaited<ReturnType<typeof openSettings>>, label: string): void {
  const buffer = ui.term.buffer.active
  const visible = Array.from({ length: ui.term.rows }, (_, offset) => buffer.getLine(buffer.baseY + offset))
  assert(visible.every(line => line?.isWrapped !== true), `${label}: no terminal row wraps`)
  const lines = ui.screen().split('\n')
  assert(lines.every(line => stringWidth(line) <= 60), `${label}: stays within 60 display cells`)
  let borders = 0
  for (const line of lines) {
    if (line.startsWith('╭')) {
      borders += 1
      assert(line.endsWith('╮') && stringWidth(line) === 60, `${label}: top border closes at 60 cells`, line)
    } else if (line.startsWith('╰')) {
      borders += 1
      assert(line.endsWith('╯') && stringWidth(line) === 60, `${label}: bottom border closes at 60 cells`, line)
    } else if (line.startsWith('│')) {
      borders += 1
      assert(line.endsWith('│') && stringWidth(line) === 60, `${label}: side border stays closed at 60 cells`, line)
    }
  }
  assert(borders > 0, `${label}: renders intact card borders`)
}


class FakeStderr extends Writable { isTTY = true; _write(_chunk: unknown, _encoding: BufferEncoding, callback: () => void) { callback() } }
class FakeStdin extends PassThrough { isTTY = true; setRawMode() { return this } ref() { return this } unref() { return this } }

async function openSettings(fixture: ReturnType<typeof createFixture>, options: { cols?: number; rows?: number; alternate?: boolean } = {}) {
  const cols = options.cols ?? COLS
  const rows = options.rows ?? ROWS
  const alternate = options.alternate ?? true
  const term = new XTerm({ cols, rows, scrollback: 200, allowProposedApi: true })
  class Stdout extends Writable {
    columns = cols
    rows = rows
    isTTY = true
    _write(chunk: unknown, _encoding: BufferEncoding, callback: () => void) { term.write(String(chunk), callback) }
  }
  const stdin = new FakeStdin()
  const screenTree = alternate
    ? <AlternateScreen><Settings channel={fixture.channel as never} onClose={() => {}} /></AlternateScreen>
    : <Settings channel={fixture.channel as never} onClose={() => {}} />
  const instance = await render(screenTree, {
    stdout: new Stdout() as never,
    stdin: stdin as never,
    stderr: new FakeStderr() as never,
    exitOnCtrlC: false,
    patchConsole: false,
  })
  const screen = (): string => viewportLines(term, rows).join('\n')
  const bufferLines = (): string[] => {
    const buffer = term.buffer.active
    const out: string[] = []
    for (let y = 0; y < buffer.length; y += 1) out.push(buffer.getLine(y)?.translateToString(true) ?? '')
    return out
  }
  const lineOf = (text: string): string => screen().split('\n').find(line => line.includes(text)) ?? ''
  const titleLine = (): string => screen().split('\n').find(line => line.includes('插件设置')) ?? ''
  const focusPosition = (): { index: number; total: number } => {
    const match = /(\d+)\/(\d+)/u.exec(titleLine())
    return match === null ? { index: 0, total: 0 } : { index: Number(match[1]), total: Number(match[2]) }
  }
  const focusTo = async (index: number): Promise<void> => {
    for (let tries = 0; tries < 80; tries += 1) {
      const before = focusPosition().index
      if (before === index) return
      stdin.write(before < index ? '\x1b[B' : '\x1b[A')
      const moved = await settled(() => focusPosition().index !== before, { timeoutMs: 3000 })
      if (!moved) throw new Error(`focus did not move from ${before} toward ${index}\n${screen()}`)
    }
    throw new Error(`focus did not reach ${index}\n${screen()}`)
  }
  return {
    term,
    stdin,
    screen,
    bufferLines,
    lineOf,
    focusPosition,
    focusTo,
    unmount: async (): Promise<void> => { await instance.unmount(); term.dispose() },
  }
}

let failures = 0
function check(condition: boolean, label: string, dump = ''): void {
  console.log(`${condition ? 'ok' : 'FAIL'} — ${label}`)
  if (!condition) {
    failures += 1
    if (dump !== '') console.log('--- screen ---\n' + dump)
  }
}
function assert(condition: boolean, label: string, dump = ''): void {
  if (!condition) {
    check(false, label, dump)
    throw new Error(`assertion failed: ${label}`)
  }
  check(true, label)
}

async function waitFor(condition: () => boolean, label: string, dump: () => string): Promise<void> {
  const ok = await settled(condition, { timeoutMs: 6000 })
  if (!ok) {
    check(false, label, dump())
    throw new Error(`wait failed: ${label}`)
  }
  check(true, label)
}

async function typeInFocusedField(ui: Awaited<ReturnType<typeof openSettings>>, oldLength: number, text: string): Promise<void> {
  ui.stdin.write('\r')
  await waitFor(() => ui.screen().includes('▌'), 'Enter opens the draft editor', ui.screen)
  if (oldLength > 0) ui.stdin.write('\x7f'.repeat(oldLength))
  ui.stdin.write(text)
  await waitFor(() => ui.screen().includes(text), 'typed value renders in the draft', ui.screen)
  ui.stdin.write('\r')
}

function lastWrite(host: ReturnType<typeof createHost>) {
  return host.writes.at(-1)
}

// ── 1. DSH 0.4+: page, cards, automatic preview, writes, atomic clears ─────
{
  const fixture = createFixture({ auxiliary: true })
  const ui = await openSettings(fixture)
  try {
    await waitFor(() => ui.screen().includes('插件设置') && ui.screen().includes('常规') && ui.screen().includes('辅助模型'),
      'the tab strip lists 常规 and 辅助模型', ui.screen)
    assert(ui.lineOf('自动总结').includes('❯'), 'the general page focuses its dsh-tui field first', ui.screen())
    assert(!ui.screen().includes('共享辅助模型'), 'the auxiliary page is not rendered before selecting it', ui.screen())
    assert(AUXILIARY_MODELS_PAGE.id === 'auxiliary-models' && AUXILIARY_MODELS_PAGE.descriptions?.zh === '辅助模型',
      'the auxiliary page identity matches the shared page contract')

    // Same namespace on the general page: toggle recapOnOpen; both cards must
    // keep independent forms when the auxiliary card later edits `recap.*`.
    ui.stdin.write('\r')
    await waitFor(() => fixture.host.writes.length === 1 && fixture.host.writes[0]?.ns === 'dsh-tui'
      && fixture.host.writes[0]?.ops.some(op => op.op === 'set' && op.path.join('.') === 'recapOnOpen' && op.value === false),
    'the general dsh-tui card writes recapOnOpen', ui.screen)
    assert(ui.screen().includes('已保存 dsh-tui'), 'the save notice names the dsh-tui namespace', ui.screen())

    ui.stdin.write('\t')
    await waitFor(() => ui.screen().includes('共享辅助模型') && ui.screen().includes('会话标题')
      && ui.screen().includes('时间线报告') && ui.screen().includes('翻译') && ui.screen().includes('自动审查')
      && ui.screen().includes('会话回顾（Recap）'),
    'Tab opens the auxiliary page with shared, four served slots and recap', ui.screen)
    assert(!ui.screen().includes('孤儿'), 'a slot without a served settings namespace is omitted', ui.screen())
    assert(ui.focusPosition().total === 12, 'the auxiliary page exposes 12 focusable fields', ui.screen())

    // Automatic preview resolves through the real catalog shape.
    await waitFor(() => ui.screen().includes('自动（deepseek-account/deepseek-flash）'),
      'shared automatic shows the live preview route', ui.screen)

    // Shared fixed route via typed provider/model; effort is atomically unset.
    await typeInFocusedField(ui, 'automatic'.length, 'deepseek-official/deepseek-flash')
    await waitFor(() => fixture.host.writes.length === 2, 'shared fixed route saves', ui.screen)
    {
      const write = lastWrite(fixture.host)
      assert(write?.ns === 'auxiliary-model', 'shared route writes the auxiliary-model namespace')
      assert(write?.ops.length === 2
        && write.ops[0]?.op === 'set' && write.ops[0].path.join('.') === 'model'
        && JSON.stringify(write.ops[0].value) === JSON.stringify({ provider: 'deepseek-official', model: 'deepseek-flash' })
        && write.ops[1]?.op === 'unset' && write.ops[1].path.join('.') === 'reasoningEffort',
      'a shared model change writes the route and unsets reasoningEffort in one mutate', JSON.stringify(write))
    }
    await waitFor(() => ui.screen().includes('deepseek-official/deepseek-flash'), 'the saved shared route renders', ui.screen)

    // Selecting automatic again also clears the effort atomically.
    await typeInFocusedField(ui, 'deepseek-official/deepseek-flash'.length, 'automatic')
    await waitFor(() => fixture.host.writes.length === 3, 'shared automatic saves', ui.screen)
    {
      const write = lastWrite(fixture.host)
      assert(write?.ops.length === 2 && write.ops[0]?.op === 'set' && write.ops[0].value === 'automatic'
        && write.ops[1]?.op === 'unset' && write.ops[1].path.join('.') === 'reasoningEffort',
      'automatic is written with an atomic effort unset', JSON.stringify(write))
    }
    await waitFor(() => ui.screen().includes('自动（deepseek-account/deepseek-flash）'), 'automatic preview returns after the write', ui.screen)

    // Shared effort: dynamic options follow the automatic preview target.
    await ui.focusTo(2)
    await waitFor(() => ui.screen().includes('默认（不设置）'), 'shared effort starts on the unset default', ui.screen)
    ui.stdin.write('\x1b[C')
    await waitFor(() => fixture.host.writes.length === 4, 'shared effort right-arrow saves', ui.screen)
    {
      const write = lastWrite(fixture.host)
      assert(write?.ns === 'auxiliary-model' && write.ops.length === 1 && write.ops[0]?.op === 'set'
        && write.ops[0].path.join('.') === 'reasoningEffort' && write.ops[0].value === 'low',
      'the first effort option is the preview target’s lowest tier', JSON.stringify(write))
    }
    ui.stdin.write('\x1b[D')
    await waitFor(() => fixture.host.writes.length === 5, 'shared effort left-arrow clears back to default', ui.screen)
    assert(lastWrite(fixture.host)?.ops[0]?.op === 'unset' && lastWrite(fixture.host)?.ops[0]?.path.join('.') === 'reasoningEffort',
      'default effort writes an unset op')

    // Slot: session-title model cycles default -> auxiliary -> primary -> default,
    // then wraps left to the last fixed route; each write clears effort atomically.
    await ui.focusTo(3)
    await waitFor(() => ui.screen().includes('默认（跟随共享辅助模型）'), 'session-title starts on the declared default', ui.screen)
    const slotModelWrites: { ns: string; ops: readonly PathOp[] }[] = []
    ui.stdin.write('\x1b[C')
    await waitFor(() => fixture.host.writes.length === 6, 'slot model right-arrow to auxiliary saves', ui.screen)
    slotModelWrites.push(lastWrite(fixture.host)!)
    ui.stdin.write('\x1b[C')
    await waitFor(() => fixture.host.writes.length === 7, 'slot model right-arrow to primary saves', ui.screen)
    slotModelWrites.push(lastWrite(fixture.host)!)
    ui.stdin.write('\x1b[D')
    await waitFor(() => fixture.host.writes.length === 8, 'slot model left-arrow back to auxiliary saves', ui.screen)
    slotModelWrites.push(lastWrite(fixture.host)!)
    ui.stdin.write('\x1b[D')
    await waitFor(() => fixture.host.writes.length === 9, 'slot model left-arrow back to default saves', ui.screen)
    slotModelWrites.push(lastWrite(fixture.host)!)
    ui.stdin.write('\x1b[D')
    await waitFor(() => fixture.host.writes.length === 10, 'slot model wraps to the last fixed route', ui.screen)
    slotModelWrites.push(lastWrite(fixture.host)!)
    assert(slotModelWrites[0]?.ns === 'auxiliary-model-session-title' && slotModelWrites[0]?.ops[0]?.op === 'set'
      && slotModelWrites[0]?.ops[0].value === 'auxiliary' && slotModelWrites[0]?.ops[1]?.op === 'unset'
      && slotModelWrites[0]?.ops[1].path.join('.') === 'reasoningEffort', 'slot auxiliary write clears effort atomically', JSON.stringify(slotModelWrites[0]))
    assert(slotModelWrites[1]?.ops[0]?.op === 'set' && slotModelWrites[1]?.ops[0].value === 'primary'
      && slotModelWrites[1]?.ops[1]?.op === 'unset', 'slot primary write clears effort atomically', JSON.stringify(slotModelWrites[1]))
    assert(slotModelWrites[2]?.ops[0]?.op === 'set' && slotModelWrites[2]?.ops[0].value === 'auxiliary',
      'slot stepping left lands on auxiliary again', JSON.stringify(slotModelWrites[2]))
    assert(slotModelWrites[3]?.ops[0]?.op === 'unset' && slotModelWrites[3]?.ops[0].path.join('.') === 'model'
      && slotModelWrites[3]?.ops[1]?.op === 'unset' && slotModelWrites[3]?.ops[1].path.join('.') === 'reasoningEffort',
    'slot default clears model and effort in one mutate', JSON.stringify(slotModelWrites[3]))
    assert(slotModelWrites[4]?.ops[0]?.op === 'set'
      && JSON.stringify(slotModelWrites[4]?.ops[0].value) === JSON.stringify({ provider: 'deepseek-official', model: 'deepseek-flash' })
      && slotModelWrites[4]?.ops[1]?.op === 'unset', 'slot fixed route writes the route and clears effort', JSON.stringify(slotModelWrites[4]))
    // Fixed route target official/flash has Low/Medium/High; the model row shows the route.
    await waitFor(() => ui.screen().includes('deepseek-official/deepseek-flash'), 'the slot fixed route renders', ui.screen)

    // Slot effort defaults follow the declared policy: lowest for a lowest slot.
    await ui.focusTo(4)
    await waitFor(() => ui.screen().includes('默认（最低档：Low）'), 'session-title effort default names the lowest tier', ui.screen)
    ui.stdin.write('\x1b[C')
    await waitFor(() => fixture.host.writes.length === 11, 'slot effort right-arrow saves', ui.screen)
    assert(lastWrite(fixture.host)?.ns === 'auxiliary-model-session-title'
      && lastWrite(fixture.host)?.ops[0]?.op === 'set' && lastWrite(fixture.host)?.ops[0]?.path.join('.') === 'reasoningEffort',
    'slot effort write uses the slot namespace')
    ui.stdin.write('\x1b[D')
    await waitFor(() => fixture.host.writes.length === 12, 'slot effort left-arrow clears back to default', ui.screen)
    assert(lastWrite(fixture.host)?.ops[0]?.op === 'unset', 'slot default effort writes an unset op')

    // Slot notice hints.
    await ui.focusTo(5) // timeline-report model (notice: history)
    await waitFor(() => ui.screen().includes('历史/时间'), 'timeline-report hint carries the history notice', ui.screen)
    await ui.focusTo(9) // auto-review model (notice: fullAccess, default primary)
    await waitFor(() => ui.screen().includes('完整访问'), 'auto-review hint carries the full-access notice', ui.screen)
    await waitFor(() => ui.screen().includes('默认（跟随当前主模型）'), 'auto-review defaults to following the primary model', ui.screen)
    await ui.focusTo(10) // auto-review effort default: inherit from primary -> model default
    await waitFor(() => ui.screen().includes('默认（模型默认）'), 'auto-review inherit policy on a primary target shows model default', ui.screen)
    // Switch auto-review to shared auxiliary; inherited default becomes shared effort.
    await ui.focusTo(9)
    ui.stdin.write('\x1b[C')
    await waitFor(() => fixture.host.writes.length === 13, 'auto-review model switches to auxiliary', ui.screen)
    assert(lastWrite(fixture.host)?.ns === 'auxiliary-model-auto-review' && lastWrite(fixture.host)?.ops[0]?.value === 'auxiliary',
      'auto-review auxiliary write targets its own slot namespace')
    await ui.focusTo(10)
    await waitFor(() => ui.screen().includes('默认（继承共享）'), 'inherit policy on a shared target shows inherit shared', ui.screen)

    // Recap card in 0.4+: default follows shared auxiliary with live preview.
    await waitFor(() => ui.screen().includes('跟随共享辅助模型（默认）· deepseek-account/deepseek-flash'),
      'recap model default shows the shared auxiliary preview', ui.screen)
    await ui.focusTo(11)
    ui.stdin.write('\x1b[C')
    await waitFor(() => fixture.host.writes.length === 14, 'recap model right-arrow to primary saves', ui.screen)
    {
      const write = lastWrite(fixture.host)
      assert(write?.ns === 'dsh-tui' && write.ops.length === 2
        && write.ops[0]?.op === 'set' && write.ops[0].path.join('.') === 'recap.model' && write.ops[0].value === 'primary'
        && write.ops[1]?.op === 'unset' && write.ops[1].path.join('.') === 'recap.reasoningEffort',
      'recap primary writes recap.model and unsets recap.reasoningEffort atomically', JSON.stringify(write))
    }
    ui.stdin.write('\x1b[C')
    await waitFor(() => fixture.host.writes.length === 15, 'recap model right-arrow to fixed route saves', ui.screen)
    {
      const write = lastWrite(fixture.host)
      assert(write?.ops[0]?.op === 'set' && write.ops[0].path.join('.') === 'recap.model'
        && write.ops[0].value === 'deepseek-account/deepseek-flash'
        && write.ops[1]?.op === 'unset' && write.ops[1].path.join('.') === 'recap.reasoningEffort',
      'recap fixed route writes a provider/model string and unsets effort', JSON.stringify(write))
    }
    // Return to default auxiliary: clears recap.model and effort while the
    // general-page recapOnOpen override stays intact.
    ui.stdin.write('\x1b[D')
    await waitFor(() => fixture.host.writes.length === 16, 'recap model left-arrow to primary saves', ui.screen)
    ui.stdin.write('\x1b[D')
    await waitFor(() => fixture.host.writes.length === 17, 'recap model left-arrow back to default saves', ui.screen)
    {
      const write = lastWrite(fixture.host)
      assert(write?.ns === 'dsh-tui' && write.ops.length === 2
        && write.ops[0]?.op === 'unset' && write.ops[0].path.join('.') === 'recap.model'
        && write.ops[1]?.op === 'unset' && write.ops[1].path.join('.') === 'recap.reasoningEffort',
      'recap default clears recap.model and recap.reasoningEffort atomically', JSON.stringify(write))
      const doc = fixture.host.docs.get('dsh-tui')!
      assert(doc.user.recapOnOpen === false, 'the same-namespace general card keeps its recapOnOpen override', JSON.stringify(doc.user))
    }
    await waitFor(() => ui.screen().includes('跟随共享辅助模型（默认）· deepseek-account/deepseek-flash'),
      'recap default renders the shared auxiliary preview again', ui.screen)

    // Recap effort follows the effective shared target's lowest tier.
    await ui.focusTo(12)
    await waitFor(() => ui.screen().includes('默认（最低档：Low）'), 'recap effort default names the lowest shared tier', ui.screen)
    ui.stdin.write('\x1b[C')
    await waitFor(() => fixture.host.writes.length === 18, 'recap effort right-arrow saves', ui.screen)
    {
      const write = lastWrite(fixture.host)
      assert(write?.ns === 'dsh-tui' && write.ops.length === 1 && write.ops[0]?.op === 'set'
        && write.ops[0].path.join('.') === 'recap.reasoningEffort' && write.ops[0].value === 'low',
      'recap effort writes the explicit tier', JSON.stringify(write))
    }
    ui.stdin.write('\x1b[D')
    await waitFor(() => fixture.host.writes.length === 19, 'recap effort left-arrow clears back to default', ui.screen)
    assert(lastWrite(fixture.host)?.ops[0]?.op === 'unset' && lastWrite(fixture.host)?.ops[0]?.path.join('.') === 'recap.reasoningEffort',
      'recap default effort writes an unset op')

    // Dynamic slot add/remove + catalog refresh.
    const added = {
      id: 'custom-slot', settingsNs: 'auxiliary-model-custom-slot',
      label: { en: 'Custom slot', zh: '自定义槽' }, defaultModel: 'auxiliary', defaultEffort: 'lowest',
    }
    fixture.host.docs.set('auxiliary-model-custom-slot', { revision: 1, value: {}, user: {} })
    fixture.setDescriptors([
      // Rebuild the served list with the custom slot appended.
      { id: 'session-title', settingsNs: 'auxiliary-model-session-title', label: { en: 'Session titles', zh: '会话标题' }, defaultModel: 'auxiliary', defaultEffort: 'lowest', notice: 'sessionLog' },
      { id: 'timeline-report', settingsNs: 'auxiliary-model-timeline-report', label: { en: 'Timeline reports', zh: '时间线报告' }, defaultModel: 'auxiliary', defaultEffort: 'inherit', notice: 'history' },
      { id: 'translation', settingsNs: 'auxiliary-model-translation', label: { en: 'Translation', zh: '翻译' }, defaultModel: 'auxiliary', defaultEffort: 'lowest' },
      { id: 'auto-review', settingsNs: 'auxiliary-model-auto-review', label: { en: 'Auto review', zh: '自动审查' }, defaultModel: 'primary', defaultEffort: 'inherit', notice: 'fullAccess' },
      added,
    ])
    fixture.fire('auxiliary-model/changed')
    await waitFor(() => ui.screen().includes('自定义槽'), 'auxiliary-model/changed adds a new slot card', ui.screen)
    await waitFor(() => ui.focusPosition().total === 14, 'the new slot adds two focusable fields', ui.screen)
    assert(!ui.screen().includes('命名空间未注册'),
      'the dynamically registered slot namespace refreshes with its card', ui.screen)
    await ui.focusTo(11)
    ui.stdin.write('\x1b[C')
    await waitFor(() => fixture.host.writes.length === 20, 'the new slot model is editable and saves', ui.screen)
    {
      const write = lastWrite(fixture.host)
      assert(write?.ns === 'auxiliary-model-custom-slot' && write.ops.length === 2
        && write.ops[0]?.op === 'set' && write.ops[0].path.join('.') === 'model' && write.ops[0].value === 'auxiliary'
        && write.ops[1]?.op === 'unset' && write.ops[1].path.join('.') === 'reasoningEffort',
      'the new slot writes its own settings namespace with an atomic effort clear', JSON.stringify(write))
    }
    await ui.focusTo(12)
    await waitFor(() => fixture.controller.sections().find(section => section.ns === 'auxiliary-model-custom-slot')
      ?.fields[1]?.options?.length === 4, 'the new slot effort catalog loads', ui.screen)
    ui.stdin.write('\x1b[C')
    await waitFor(() => fixture.host.writes.length === 21, 'the new slot effort is editable and saves', ui.screen)
    {
      const write = lastWrite(fixture.host)
      assert(write?.ns === 'auxiliary-model-custom-slot' && write.ops.length === 1 && write.ops[0]?.op === 'set'
        && write.ops[0].path.join('.') === 'reasoningEffort' && write.ops[0].value === 'low',
      'the new slot effort saves after the dynamic registration', JSON.stringify(write))
    }

    fixture.host.docs.delete('auxiliary-model-custom-slot')
    fixture.setDescriptors([
      { id: 'session-title', settingsNs: 'auxiliary-model-session-title', label: { en: 'Session titles', zh: '会话标题' }, defaultModel: 'auxiliary', defaultEffort: 'lowest', notice: 'sessionLog' },
      { id: 'timeline-report', settingsNs: 'auxiliary-model-timeline-report', label: { en: 'Timeline reports', zh: '时间线报告' }, defaultModel: 'auxiliary', defaultEffort: 'inherit', notice: 'history' },
      { id: 'translation', settingsNs: 'auxiliary-model-translation', label: { en: 'Translation', zh: '翻译' }, defaultModel: 'auxiliary', defaultEffort: 'lowest' },
      { id: 'auto-review', settingsNs: 'auxiliary-model-auto-review', label: { en: 'Auto review', zh: '自动审查' }, defaultModel: 'primary', defaultEffort: 'inherit', notice: 'fullAccess' },
    ])
    fixture.fire('auxiliary-model/changed')
    await waitFor(() => !ui.screen().includes('自定义槽'), 'auxiliary-model/changed removes a slot card', ui.screen)
    await waitFor(() => ui.focusPosition().total === 12, 'the removed slot shrinks the focus list', ui.screen)

    // Model-directory invalidation refreshes route options and preview.
    ;(MODELS['deepseek-official'] as string[]).push('deepseek-v4')
    REASONING['deepseek-official/deepseek-v4'] = [{ id: 'low', name: 'Low' }]
    fixture.fire('llm/models-updated')
    await waitFor(() => {
      const sections = fixture.controller.sections()
      const shared = sections.find(section => section.ns === 'auxiliary-model')
      return shared?.fields[0]?.options?.some(option => option.value === 'deepseek-official/deepseek-v4') === true
    }, 'llm/models-updated reloads the route options', ui.screen)
    MODELS['deepseek-official'].pop()
    delete (REASONING as Record<string, unknown>)['deepseek-official/deepseek-v4']
    fixture.fire('llm/adapters-updated')
    await waitFor(() => {
      const shared = fixture.controller.sections().find(section => section.ns === 'auxiliary-model')
      return shared?.fields[0]?.options?.some(option => option.value === 'deepseek-official/deepseek-v4') === false
    }, 'llm/adapters-updated reloads the route options', ui.screen)

    // Back on the general page, the same-namespace recapOnOpen card still
    // reflects its own saved value (the recap card never overwrote it).
    ui.stdin.write('\x1b[Z')
    await waitFor(() => ui.screen().includes('自动总结'), 'Shift+Tab returns to the general page', ui.screen)
    assert(ui.lineOf('自动总结').includes('[  ]'), 'the general card shows the saved recapOnOpen=false', ui.screen)
    assert(!ui.lineOf('自动总结').includes('[✓]'), 'the general card did not inherit a recap field state', ui.screen)
  } finally {
    ui.unmount()
    fixture.controller.dispose()
  }
}

// ── 2. DSH ≤0.3.0: recap-only page, primary default, auxiliary hidden ───────
{
  const fixture = createFixture({ auxiliary: false })
  const ui = await openSettings(fixture)
  try {
    await waitFor(() => ui.screen().includes('辅助模型'), '≤0.3.0 still exposes the auxiliary page tab for recap', ui.screen)
    ui.stdin.write('\t')
    await waitFor(() => ui.screen().includes('会话回顾（Recap）'), '≤0.3.0 opens the recap card', ui.screen)
    assert(!ui.screen().includes('╭─ 共享辅助模型'), '≤0.3.0 hides the shared auxiliary card', ui.screen())
    assert(!ui.screen().includes('会话标题'), '≤0.3.0 hides host slot cards', ui.screen())
    assert(ui.focusPosition().total === 2, 'the recap card contributes two focusable fields', ui.screen())
    await waitFor(() => ui.screen().includes('跟随当前主模型（默认）'), '≤0.3.0 recap defaults to the primary model', ui.screen)
    {
      const recap = fixture.controller.sections().find(section => section.id === 'dsh-tui:recap')
      const values = recap?.fields[0]?.options?.map(option => option.value) ?? []
      assert(values[0] === 'primary' && !values.includes('auxiliary') && values.includes('deepseek-account/deepseek-flash'),
        '≤0.3.0 recap options start with primary, hide auxiliary and list routes', JSON.stringify(values))
      assert(recap?.fields[1]?.options?.[0]?.descriptions?.zh === '默认（沿用主会话）',
        '≤0.3.0 default primary recap effort says it follows the main session',
        JSON.stringify(recap?.fields[1]?.options?.[0]))
    }
    ui.stdin.write('\x1b[C')
    await waitFor(() => fixture.host.writes.length === 1, '≤0.3.0 recap fixed route saves', ui.screen)
    {
      const write = lastWrite(fixture.host)
      assert(write?.ns === 'dsh-tui' && write.ops.length === 2 && write.ops[0]?.op === 'set'
        && write.ops[0].path.join('.') === 'recap.model' && write.ops[0].value === 'deepseek-account/deepseek-flash'
        && write.ops[1]?.op === 'unset' && write.ops[1].path.join('.') === 'recap.reasoningEffort',
      '≤0.3.0 fixed route saves provider/model and clears effort', JSON.stringify(write))
    }
    await waitFor(() => {
      const recap = fixture.controller.sections().find(section => section.id === 'dsh-tui:recap')
      return recap?.fields[1]?.options?.map(option => option.value).join(',') === ',low,high,max'
    }, '≤0.3.0 fixed recap route lists its own effort tiers', ui.screen)
    assert(fixture.controller.sections().find(section => section.id === 'dsh-tui:recap')
      ?.fields[1]?.options?.[0]?.descriptions?.zh === '默认（最低档：Low）',
    '≤0.3.0 fixed recap route defaults to the target lowest tier')
    ui.stdin.write('\x1b[D')
    await waitFor(() => fixture.host.writes.length === 2, '≤0.3.0 recap returns to primary default', ui.screen)
    {
      const write = lastWrite(fixture.host)
      assert(write?.ops.length === 2 && write.ops[0]?.op === 'unset' && write.ops[0].path.join('.') === 'recap.model'
        && write.ops[1]?.op === 'unset' && write.ops[1].path.join('.') === 'recap.reasoningEffort',
      '≤0.3.0 primary default clears model and effort', JSON.stringify(write))
    }
    await waitFor(() => ui.screen().includes('跟随当前主模型（默认）'), '≤0.3.0 default label returns', ui.screen)
    // Primary route on ≤0.3.0 keeps legacy main-session effort by default, but
    // its effort options still follow the primary model's tiers.
    await ui.focusTo(2)
    await waitFor(() => ui.screen().includes('默认（沿用主会话）'), '≤0.3.0 recap effort default follows the main session', ui.screen)
    assert(fixture.controller.sections().find(section => section.id === 'dsh-tui:recap')
      ?.fields[1]?.options?.map(option => option.value).join(',') === ',low,medium,high',
    '≤0.3.0 primary recap route still lists its effort tiers')
    ui.stdin.write('\x1b[C')
    await waitFor(() => fixture.host.writes.length === 3, '≤0.3.0 recap effort saves', ui.screen)
    assert(lastWrite(fixture.host)?.ops[0]?.op === 'set' && lastWrite(fixture.host)?.ops[0]?.value === 'low',
      `≤0.3.0 recap effort writes the primary model’s lowest tier: ${JSON.stringify(lastWrite(fixture.host))}`)
  } finally {
    ui.unmount()
    fixture.controller.dispose()
  }
}

// ── 3. Invalid effort interception + no-llm shape ──────────────────────────
{
  const fixture = createFixture({ auxiliary: true })
  try {
    await waitFor(() => fixture.controller.sections().length > 0, 'the controller builds sections synchronously', () => '')
    await waitFor(() => {
      const shared = fixture.controller.sections().find(section => section.ns === 'auxiliary-model')
      return shared?.fields[1]?.options?.length === 4
    }, 'shared effort options load asynchronously', () => '')
    // Automatic preview states: primary fallback and unavailable provider.
    const auxiliaryDoc = fixture.host.docs.get('auxiliary-model')!
    const candidates = auxiliaryDoc.value.candidates
    auxiliaryDoc.value.candidates = []
    fixture.fire('llm/models-updated')
    await waitFor(() => fixture.controller.sections().find(section => section.ns === 'auxiliary-model')
      ?.fields[0]?.options?.find(option => option.value === 'automatic')?.descriptions?.zh === '自动（主模型）',
    'automatic preview reports the primary fallback when candidates are exhausted', () => '')
    auxiliaryDoc.value.candidates = candidates
    fixture.catalogFailures.add('deepseek-account')
    fixture.fire('llm/models-updated')
    await waitFor(() => fixture.controller.sections().find(section => section.ns === 'auxiliary-model')
      ?.fields[0]?.options?.find(option => option.value === 'automatic')?.descriptions?.zh === '自动（不可用，回退主模型）',
    'automatic preview reports an unavailable candidate lookup', () => '')
    fixture.catalogFailures.delete('deepseek-account')
    fixture.fire('llm/models-updated')
    await waitFor(() => fixture.controller.sections().find(section => section.ns === 'auxiliary-model')
      ?.fields[0]?.options?.find(option => option.value === 'automatic')?.descriptions?.zh === '自动（deepseek-account/deepseek-flash）',
    'automatic preview recovers after a catalog refresh', () => '')
    await waitFor(() => fixture.controller.sections().find(section => section.ns === 'auxiliary-model')
      ?.fields[1]?.options?.length === 4,
    'effective-route efforts reload after the catalog refresh', () => '')
    const sections = fixture.controller.sections()
    const shared = sections.find(section => section.ns === 'auxiliary-model')!
    const sharedEffort = shared.fields[1]!
    assert(sharedEffort.parse?.('bogus') === undefined, 'an unknown effort draft is rejected by parse')
    assert(sharedEffort.parse?.('low')?.kind === 'set', 'a supported effort draft is accepted')
    const slot = sections.find(section => section.ns === 'auxiliary-model-session-title')!
    const slotEffort = slot.fields[1]!
    assert(slotEffort.parse?.('bogus') === undefined, 'a slot rejects an unsupported effort draft')
    const recap = sections.find(section => section.id === 'dsh-tui:recap')!
    assert(recap.fields[1]?.parse?.('bogus') === undefined, 'recap rejects an unsupported effort draft')
    // Direct form-level check: an edited invalid tier makes the form invalid
    // and blocks the write entirely.
    const host = fixture.host
    const view = host.listNamespaces().find(entry => entry.ns === 'auxiliary-model')!
    const form = new SettingsForm({ ...host, write: host.write } as never, view, [sharedEffort])
    form.edit(sharedEffort, 'bogus')
    assert(form.field(sharedEffort).invalid, 'an unsupported effort marks the form field invalid')
    assert(form.shell().invalid, 'the invalid draft blocks form saving')
    const before = host.writes.length
    assert(await form.save() === false && host.writes.length === before, 'an invalid effort never reaches settings.mutate')
  } finally {
    fixture.controller.dispose()
  }
  // No llm service: no auxiliary page is mounted (non-DSH / bare host).
  const bare = createAuxiliaryModels({
    ctx: { get: () => undefined, on: () => () => {} } as never,
    settingsNamespace: 'dsh-tui',
    namespaces: () => [],
    primaryRoute: () => ({ provider: 'p', model: 'm' }),
    onChange: () => {},
  })
  assert(bare.sections().length === 0, 'a host without ctx.llm mounts no auxiliary sections')
  bare.dispose()

  // Same section key dedupe keeps the first card (plugin/host wins) while a
  // distinct id on the same namespace stays a separate card.
  const merged = mergeSettingsSections(
    [{ ns: 'dsh-tui', title: 'host dsh-tui', fields: [] }, { ns: 'auxiliary-model', title: 'host shared', fields: [] }],
    [
      { ns: 'auxiliary-model', title: 'generated shared', fields: [] },
      { ns: 'dsh-tui', id: 'dsh-tui:recap', title: 'recap', fields: [] },
    ],
  )
  assert(merged.map(section => section.id ?? section.ns).join(',') === 'dsh-tui,auxiliary-model,dsh-tui:recap',
    'mergeSettingsSections keeps first-wins dedupe and same-namespace recap cards', JSON.stringify(merged.map(section => section.title)))
  // The public registry keeps one section per namespace even when ids differ;
  // `id` only identifies host-assembled cards in the merged settings list.
  const registry = getLocalSettingsSectionsHost()
  const disposeRegistrySection = registry.register({ id: 'card-a', ns: 'registry-shared', title: 'Card A', fields: [] })
  try {
    let sameNamespaceRejected = false
    try {
      registry.register({ id: 'card-b', ns: 'registry-shared', title: 'Card B', fields: [] })
    } catch (error) {
      sameNamespaceRejected = error instanceof Error && /already registered/u.test(error.message)
    }
    assert(sameNamespaceRejected, 'the public registry rejects a second section for the same namespace')
    let duplicateIdRejected = false
    try {
      registry.register({ id: 'card-a', ns: 'registry-other', title: 'Card C', fields: [] })
    } catch (error) {
      duplicateIdRejected = error instanceof Error && /already registered/u.test(error.message)
    }
    assert(duplicateIdRejected, 'a duplicate section id is rejected across namespaces')
  } finally {
    disposeRegistrySection()
  }
}

// ── 3b. First-open effort saves, catalog tier refresh, no-op confirms ───────
{
  const fixture = createFixture({ auxiliary: true })
  const ui = await openSettings(fixture)
  const sharedEfforts = REASONING['deepseek-account/deepseek-flash'] as { id: string; name: string }[]
  const originalSharedEfforts = sharedEfforts.slice()
  try {
    await waitFor(() => ui.screen().includes('辅助模型'), 'first-open scenario renders the tab strip', ui.screen)
    ui.stdin.write('\t')
    await waitFor(() => ui.screen().includes('共享辅助模型'), 'first-open scenario switches to the auxiliary page', ui.screen)
    await waitFor(() => {
      const sections = fixture.controller.sections()
      return sections.find(section => section.ns === 'auxiliary-model')?.fields[1]?.options?.length === 4
        && sections.find(section => section.ns === 'auxiliary-model-session-title')?.fields[1]?.options?.length === 4
        && sections.find(section => section.id === 'dsh-tui:recap')?.fields[1]?.options?.length === 4
    }, 'shared, slot and recap effort catalogs load before the first edit', ui.screen)

    // R2: edit each effort field directly on first open, before any model save.
    await ui.focusTo(2)
    ui.stdin.write('\x1b[C')
    await waitFor(() => fixture.host.writes.length === 1, 'first-open shared effort saves', ui.screen)
    assert(lastWrite(fixture.host)?.ns === 'auxiliary-model'
      && lastWrite(fixture.host)?.ops[0]?.op === 'set' && lastWrite(fixture.host)?.ops[0]?.path.join('.') === 'reasoningEffort'
      && lastWrite(fixture.host)?.ops[0]?.value === 'low', 'first-open shared effort reaches settings.mutate', JSON.stringify(lastWrite(fixture.host)))
    await ui.focusTo(4)
    ui.stdin.write('\x1b[C')
    await waitFor(() => fixture.host.writes.length === 2, 'first-open slot effort saves', ui.screen)
    assert(lastWrite(fixture.host)?.ns === 'auxiliary-model-session-title'
      && lastWrite(fixture.host)?.ops[0]?.value === 'low', 'first-open slot effort reaches settings.mutate', JSON.stringify(lastWrite(fixture.host)))
    await ui.focusTo(12)
    ui.stdin.write('\x1b[C')
    await waitFor(() => fixture.host.writes.length === 3, 'first-open recap effort saves', ui.screen)
    assert(lastWrite(fixture.host)?.ns === 'dsh-tui'
      && lastWrite(fixture.host)?.ops[0]?.path.join('.') === 'recap.reasoningEffort'
      && lastWrite(fixture.host)?.ops[0]?.value === 'low', 'first-open recap effort reaches settings.mutate', JSON.stringify(lastWrite(fixture.host)))

    // R3: confirming unchanged model text must not clear the saved effort.
    await ui.focusTo(11)
    ui.stdin.write('\r')
    await waitFor(() => ui.screen().includes('▌'), 'recap model editor opens', ui.screen)
    ui.stdin.write('\r')
    await waitFor(() => !ui.screen().includes('▌'), 'recap model confirm closes the editor', ui.screen)
    await settle(() => fixture.host.writes.length > 3, { timeoutMs: 180 })
    assert(fixture.host.writes.length === 3,
      'confirming unchanged recap model neither mutates nor clears effort', JSON.stringify(lastWrite(fixture.host)))
    assert(fixture.host.docs.get('dsh-tui')?.value.recap?.reasoningEffort === 'low',
      'recap effort survives an unchanged model confirm')
    await ui.focusTo(1)
    ui.stdin.write('\r')
    await waitFor(() => ui.screen().includes('▌'), 'shared model editor opens', ui.screen)
    ui.stdin.write('\r')
    await waitFor(() => !ui.screen().includes('▌'), 'shared model confirm closes the editor', ui.screen)
    await settle(() => fixture.host.writes.length > 3, { timeoutMs: 180 })
    assert(fixture.host.writes.length === 3,
      'confirming unchanged shared model does not clear its effort', JSON.stringify(lastWrite(fixture.host)))
    assert(fixture.host.docs.get('auxiliary-model')?.value.reasoningEffort === 'low',
      'shared effort survives an unchanged model confirm')

    // R2: a catalog refresh adds a tier; the reused form must save it.
    sharedEfforts.push({ id: 'ultra', name: 'Ultra' })
    fixture.fire('llm/models-updated')
    await waitFor(() => fixture.controller.sections().find(section => section.ns === 'auxiliary-model')
      ?.fields[1]?.options?.some(option => option.value === 'ultra') === true,
    'catalog refresh adds the ultra tier', ui.screen)
    await ui.focusTo(2)
    ui.stdin.write('\x1b[D')
    await waitFor(() => fixture.host.writes.length === 4, 'stepping off the saved tier clears effort', ui.screen)
    ui.stdin.write('\x1b[D')
    await waitFor(() => fixture.host.writes.length === 5, 'the newly added tier saves after refresh', ui.screen)
    assert(lastWrite(fixture.host)?.ops[0]?.op === 'set'
      && lastWrite(fixture.host)?.ops[0]?.path.join('.') === 'reasoningEffort'
      && lastWrite(fixture.host)?.ops[0]?.value === 'ultra',
    'the refreshed catalog tier reaches settings.mutate', JSON.stringify(lastWrite(fixture.host)))

    // Removing a tier makes the stored value unsupported; the next cycle must
    // choose a currently valid option and save.
    sharedEfforts.splice(0, sharedEfforts.length, ...originalSharedEfforts)
    fixture.fire('llm/models-updated')
    await waitFor(() => fixture.controller.sections().find(section => section.ns === 'auxiliary-model')
      ?.fields[1]?.options?.some(option => option.value === 'ultra') === false,
    'catalog refresh removes the ultra tier', ui.screen)
    await waitFor(() => fixture.controller.sections().find(section => section.ns === 'auxiliary-model')
      ?.fields[1]?.parse?.('ultra') === undefined,
    'the refreshed field rejects the removed tier', ui.screen)
    await ui.focusTo(2)
    ui.stdin.write('\x1b[C')
    await waitFor(() => fixture.host.writes.length === 6, 'cycling off a removed tier saves a valid option', ui.screen)
    assert(lastWrite(fixture.host)?.ops[0]?.op === 'unset'
      && lastWrite(fixture.host)?.ops[0]?.path.join('.') === 'reasoningEffort',
    'a removed tier is cleared instead of written back', JSON.stringify(lastWrite(fixture.host)))
  } finally {
    sharedEfforts.splice(0, sharedEfforts.length, ...originalSharedEfforts)
    ui.unmount()
    fixture.controller.dispose()
  }
}

// ── 3c. Single-option model cycle is a no-op; catalog failure stays visible ─
{
  const fixture = createFixture({ auxiliary: true })
  for (const provider of PROVIDERS) fixture.catalogFailures.add(provider.id)
  const ui = await openSettings(fixture)
  try {
    await waitFor(() => ui.screen().includes('辅助模型'), 'partial-failure scenario renders the tab strip', ui.screen)
    ui.stdin.write('\t')
    await waitFor(() => ui.screen().includes('自动（不可用，回退主模型）'),
      'failed provider listings show the unavailable/primary-fallback automatic option', ui.screen)
    await waitFor(() => fixture.controller.sections().find(section => section.ns === 'auxiliary-model')
      ?.fields[1]?.options?.length === 4,
    'primary fallback effort options load while listings are down', ui.screen)
    await ui.focusTo(2)
    ui.stdin.write('\x1b[C')
    await waitFor(() => fixture.host.writes.length === 1, 'shared effort saves during catalog failure', ui.screen)
    assert(fixture.host.docs.get('auxiliary-model')?.value.reasoningEffort === 'low', 'shared effort persisted')
    // Shared model options collapse to the single `automatic` choice; cycling
    // it must be a no-op and preserve the saved effort.
    await ui.focusTo(1)
    ui.stdin.write('\x1b[C')
    await settle(() => fixture.host.writes.length > 1, { timeoutMs: 180 })
    assert(fixture.host.writes.length === 1,
      'cycling a single-option model does not clear effort or mutate', JSON.stringify(lastWrite(fixture.host)))
    assert(fixture.host.docs.get('auxiliary-model')?.value.reasoningEffort === 'low',
      'single-option model cycle preserves the saved effort')
    await waitFor(() => ui.screen().includes('部分 provider 模型目录加载失败'),
      'partial provider listing failure is visible in the focused hint', ui.screen)
  } finally {
    ui.unmount()
    fixture.controller.dispose()
  }
}

// ── 3d. Catalog failure retries on the next read; route metadata retries ────
{
  const fixture = createFixture({ auxiliary: true })
  const gate = Promise.withResolvers<readonly { id: string; name: string }[]>()
  fixture.providerResponders.push(
    () => Promise.reject(new Error('listProviders first failure')),
    () => gate.promise,
  )
  const ui = await openSettings(fixture)
  try {
    await waitFor(() => ui.screen().includes('辅助模型'), 'catalog-failure scenario renders the tab strip', ui.screen)
    ui.stdin.write('\t')
    await waitFor(() => ui.screen().includes('自动（不可用，回退主模型）'),
      'directory failure shows the unavailable automatic status', ui.screen)
    await waitFor(() => ui.screen().includes('模型目录加载失败'),
      'directory failure shows a visible failure hint', ui.screen)
    assert(fixture.controller.sections().find(section => section.ns === 'auxiliary-model')
      ?.fields[0]?.options?.map(option => option.value).join(',') === 'automatic',
    'route options stay empty while the directory is down')
    gate.resolve(PROVIDERS)
    await waitFor(() => ui.screen().includes('自动（deepseek-account/deepseek-flash）'),
      'the automatic retry recovers the directory and preview', ui.screen)
    await waitFor(() => fixture.controller.sections().find(section => section.ns === 'auxiliary-model')
      ?.fields[0]?.options?.some(option => option.value === 'deepseek-account/deepseek-flash') === true,
    'route options appear after the directory retry', ui.screen)
  } finally {
    ui.unmount()
    fixture.controller.dispose()
  }

  // R9: route metadata failure must surface through the real Settings screen
  // without any external event or direct controller read: the failure notify
  // re-reads sections (showing the degraded hint and starting one retry).
  const routeFixture = createFixture({ auxiliary: true })
  const retryGate = Promise.withResolvers<unknown>()
  routeFixture.resolveRouteResponders.set('deepseek-account/deepseek-flash', [
    () => Promise.reject(new Error('resolveModelInfo first failure')),
    () => retryGate.promise,
  ])
  const routeUi = await openSettings(routeFixture)
  try {
    await waitFor(() => routeUi.screen().includes('辅助模型'), 'route-metadata scenario renders the tab strip', routeUi.screen)
    routeUi.stdin.write('\t')
    await waitFor(() => routeUi.screen().includes('共享辅助模型'), 'route-metadata scenario opens the auxiliary page', routeUi.screen)
    // The initial resolve fails, notifies the screen once, and that re-read
    // starts the second resolve without any external event or direct read.
    await waitFor(() => routeFixture.resolveCalls.filter(route => route === 'deepseek-account/deepseek-flash').length === 2,
      'route metadata failure notify starts exactly one automatic retry', routeUi.screen)
    await routeUi.focusTo(2)
    await waitFor(() => routeUi.screen().includes('无法读取有效模型的推理档位'),
      'route metadata failure surfaces on the real Settings screen', routeUi.screen)
    retryGate.resolve({
      provider: 'deepseek-account',
      id: 'deepseek-flash',
      name: 'deepseek-flash',
      reasoning: { efforts: REASONING['deepseek-account/deepseek-flash'] },
    })
    await waitFor(() => !routeUi.screen().includes('无法读取有效模型的推理档位'),
      'the bounded retry clears the route-metadata degraded hint', routeUi.screen)
    routeUi.stdin.write('\x1b[C')
    await waitFor(() => routeFixture.host.writes.length === 1,
      'effort edits save through the real screen after route metadata recovers', routeUi.screen)
    assert(lastWrite(routeFixture.host)?.ops[0]?.op === 'set'
      && lastWrite(routeFixture.host)?.ops[0]?.path.join('.') === 'reasoningEffort'
      && lastWrite(routeFixture.host)?.ops[0]?.value === 'low',
    'recovered effort options reach settings.mutate', JSON.stringify(lastWrite(routeFixture.host)))
  } finally {
    routeUi.unmount()
    routeFixture.controller.dispose()
  }

  // Permanent route failure: one bounded retry and no notify/retry loop.
  const permanentFixture = createFixture({ auxiliary: true })
  permanentFixture.failResolveRoutes.add('deepseek-account/deepseek-flash')
  const permanentUi = await openSettings(permanentFixture)
  try {
    await waitFor(() => permanentUi.screen().includes('辅助模型'), 'permanent-failure scenario renders the tab strip', permanentUi.screen)
    permanentUi.stdin.write('\t')
    await waitFor(() => permanentUi.screen().includes('共享辅助模型'), 'permanent-failure scenario opens the auxiliary page', permanentUi.screen)
    await permanentUi.focusTo(2)
    await waitFor(() => permanentUi.screen().includes('无法读取有效模型的推理档位'),
      'permanent route metadata failure shows the degraded hint', permanentUi.screen)
    const failuresBefore = permanentFixture.resolveCalls.filter(route => route === 'deepseek-account/deepseek-flash').length
    await settle(() => permanentFixture.resolveCalls.filter(route => route === 'deepseek-account/deepseek-flash').length > failuresBefore, { timeoutMs: 220 })
    const failuresAfter = permanentFixture.resolveCalls.filter(route => route === 'deepseek-account/deepseek-flash').length
    assert(failuresBefore === 2 && failuresAfter === 2,
      'permanent route failure stops after one bounded retry without notify/retry looping',
      JSON.stringify(permanentFixture.resolveCalls))
    // Recovery after a later event clears the hint and restores tiers.
    permanentFixture.failResolveRoutes.clear()
    permanentFixture.fire('llm/models-updated')
    await waitFor(() => !permanentUi.screen().includes('无法读取有效模型的推理档位'),
      'a later event clears the permanent failure hint after recovery', permanentUi.screen)
    permanentUi.stdin.write('\x1b[C')
    await waitFor(() => permanentFixture.host.writes.length === 1,
      'effort edits save after the later-event recovery', permanentUi.screen)
    assert(lastWrite(permanentFixture.host)?.ops[0]?.value === 'low',
      'later-event recovery restores effort options')
  } finally {
    permanentUi.unmount()
    permanentFixture.controller.dispose()
  }
}

// ── 3e. R1: fixed recap.model resolves real effort tiers and saves them ─────
{
  // 0.4+: fixed recap route uses a model whose tiers differ from the shared
  // automatic target (deepseek-account/deepseek-pro: Low/Medium vs flash's
  // Low/High/Max).
  const fixture = createFixture({ auxiliary: true })
  fixture.host.docs.get('dsh-tui')!.value.recap = { model: 'deepseek-account/deepseek-pro' }
  fixture.host.docs.get('dsh-tui')!.user.recap = { model: 'deepseek-account/deepseek-pro' }
  const ui = await openSettings(fixture)
  try {
    await waitFor(() => ui.screen().includes('辅助模型'), 'R1 0.4+ scenario renders the tab strip', ui.screen)
    ui.stdin.write('\t')
    await waitFor(() => ui.screen().includes('deepseek-account/deepseek-pro'),
      'R1 0.4+ fixed recap model renders its route chip', ui.screen)
    await waitFor(() => fixture.controller.sections().find(section => section.id === 'dsh-tui:recap')
      ?.fields[1]?.options?.map(option => option.value).join(',') === ',low,medium',
    'R1 0.4+ fixed recap model lists its real effort tiers', ui.screen)
    await ui.focusTo(12)
    await waitFor(() => ui.screen().includes('默认（最低档：Low）'),
      'R1 0.4+ fixed recap effort defaults to the target lowest tier', ui.screen)
    ui.stdin.write('\x1b[C')
    await waitFor(() => fixture.host.writes.length === 1, 'R1 0.4+ fixed recap effort low saves', ui.screen)
    assert(lastWrite(fixture.host)?.ns === 'dsh-tui'
      && lastWrite(fixture.host)?.ops[0]?.op === 'set'
      && lastWrite(fixture.host)?.ops[0]?.path.join('.') === 'recap.reasoningEffort'
      && lastWrite(fixture.host)?.ops[0]?.value === 'low',
    'R1 0.4+ fixed recap effort writes dsh-tui.recap.reasoningEffort', JSON.stringify(lastWrite(fixture.host)))
    ui.stdin.write('\x1b[C')
    await waitFor(() => fixture.host.writes.length === 2, 'R1 0.4+ fixed recap effort medium saves', ui.screen)
    assert(lastWrite(fixture.host)?.ops[0]?.value === 'medium',
      'R1 0.4+ fixed recap effort cycles to the next real tier', JSON.stringify(lastWrite(fixture.host)))
    await waitFor(() => ui.lineOf('回顾推理强度').includes('Medium'),
      'R1 0.4+ fixed recap effort chip renders the selected tier', ui.screen)
  } finally {
    ui.unmount()
    fixture.controller.dispose()
  }

  // ≤0.3.0: fixed route also resolves its own tiers and saves effort.
  const legacy = createFixture({ auxiliary: false })
  legacy.host.docs.get('dsh-tui')!.value.recap = { model: 'deepseek-account/deepseek-pro' }
  legacy.host.docs.get('dsh-tui')!.user.recap = { model: 'deepseek-account/deepseek-pro' }
  const legacyUi = await openSettings(legacy)
  try {
    await waitFor(() => legacyUi.screen().includes('辅助模型'), 'R1 ≤0.3.0 scenario renders the tab strip', legacyUi.screen)
    legacyUi.stdin.write('\t')
    await waitFor(() => legacyUi.screen().includes('会话回顾（Recap）'), 'R1 ≤0.3.0 opens the recap card', legacyUi.screen)
    await waitFor(() => legacy.controller.sections().find(section => section.id === 'dsh-tui:recap')
      ?.fields[1]?.options?.map(option => option.value).join(',') === ',low,medium',
    'R1 ≤0.3.0 fixed recap model lists its real effort tiers', legacyUi.screen)
    await legacyUi.focusTo(2)
    await waitFor(() => legacyUi.screen().includes('默认（最低档：Low）'),
      'R1 ≤0.3.0 fixed recap effort defaults to the target lowest tier', legacyUi.screen)
    legacyUi.stdin.write('\x1b[C')
    await waitFor(() => legacy.host.writes.length === 1, 'R1 ≤0.3.0 fixed recap effort low saves', legacyUi.screen)
    assert(lastWrite(legacy.host)?.ns === 'dsh-tui'
      && lastWrite(legacy.host)?.ops[0]?.op === 'set'
      && lastWrite(legacy.host)?.ops[0]?.path.join('.') === 'recap.reasoningEffort'
      && lastWrite(legacy.host)?.ops[0]?.value === 'low',
    'R1 ≤0.3.0 fixed recap effort writes dsh-tui.recap.reasoningEffort', JSON.stringify(lastWrite(legacy.host)))
  } finally {
    legacyUi.unmount()
    legacy.controller.dispose()
  }
}

// ── 3f. R4: listModels failures stay retryable and bounded ──────────────────
{
  // First failure, then success: no llm/* event, repeated sections() retries.
  const fixture = createFixture({ auxiliary: true })
  fixture.catalogFailures.add('deepseek-account')
  try {
    fixture.controller.sections()
    await waitFor(() => fixture.listModelsCalls.includes('deepseek-account'),
      'R4 first listModels attempt runs', () => JSON.stringify(fixture.listModelsCalls))
    await settled(() => fixture.emitCount() >= 1, { timeoutMs: 1000 })
    await settle(() => fixture.listModelsCalls.filter(provider => provider === 'deepseek-account').length > 1, { timeoutMs: 150 })
    assert(fixture.listModelsCalls.filter(provider => provider === 'deepseek-account').length === 1,
      'R4 partial failure does not auto-loop without a read or event', JSON.stringify(fixture.listModelsCalls))
    fixture.catalogFailures.delete('deepseek-account')
    await waitFor(() => {
      const shared = fixture.controller.sections().find(section => section.ns === 'auxiliary-model')
      return shared?.fields[0]?.options?.find(option => option.value === 'automatic')?.descriptions?.zh === '自动（deepseek-account/deepseek-flash）'
        && shared.fields[0].options?.some(option => option.value === 'deepseek-account/deepseek-flash') === true
    }, 'R4 repeated sections() recovers a listModels failure without events',
    () => JSON.stringify(fixture.listModelsCalls))
  } finally {
    fixture.controller.dispose()
  }

  // Permanent partial failure behind a Settings-like listener: one bounded
  // retry and one notification, then quiet until a later read/event.
  const permanent = createFixture({ auxiliary: true })
  permanent.catalogFailures.add('deepseek-account')
  const unsubscribe = permanent.channel.subscribeSettingsSections(() => { permanent.controller.sections() })
  try {
    permanent.controller.sections()
    await waitFor(() => permanent.listModelsCalls.filter(provider => provider === 'deepseek-account').length >= 2,
      'R4 permanent listModels failure gets one bounded retry', () => JSON.stringify(permanent.listModelsCalls))
    await settle(() => permanent.listModelsCalls.filter(provider => provider === 'deepseek-account').length > 2, { timeoutMs: 220 })
    assert(permanent.listModelsCalls.filter(provider => provider === 'deepseek-account').length === 2,
      'R4 permanent listModels failure stops after two attempts', JSON.stringify(permanent.listModelsCalls))
    // One notify announces the partial failure (plus one when route metadata
    // resolves); after those settle, neither listing attempts nor notifications
    // keep growing on their own.
    const settledNotify = permanent.emitCount()
    await settle(() => permanent.listModelsCalls.filter(provider => provider === 'deepseek-account').length > 2
      || permanent.emitCount() > settledNotify, { timeoutMs: 220 })
    assert(permanent.listModelsCalls.filter(provider => provider === 'deepseek-account').length === 2
      && permanent.emitCount() === settledNotify,
    'R4 permanent listModels failure stays quiet after one bounded retry',
    `attempts=${JSON.stringify(permanent.listModelsCalls)} emits=${permanent.emitCount()}`)
    permanent.catalogFailures.delete('deepseek-account')
    await waitFor(() => {
      const shared = permanent.controller.sections().find(section => section.ns === 'auxiliary-model')
      return shared?.fields[0]?.options?.find(option => option.value === 'automatic')?.descriptions?.zh === '自动（deepseek-account/deepseek-flash）'
    }, 'R4 a later section read recovers after listModels succeeds',
    () => JSON.stringify(permanent.listModelsCalls))
  } finally {
    unsubscribe()
    permanent.controller.dispose()
  }
}

// ── 3f2. C3: full and partial catalog failures share one retry budget ──────
{
  const fixture = createFixture({ auxiliary: true })
  fixture.catalogFailures.add('deepseek-account')
  fixture.providerResponders.push(
    () => Promise.reject(new Error('C3 full listProviders failure 1')),
    () => Promise.resolve(PROVIDERS),
    () => Promise.reject(new Error('C3 full listProviders failure 2')),
    () => Promise.resolve(PROVIDERS),
    () => Promise.reject(new Error('C3 full listProviders failure 3')),
  )
  let namespaces: ReturnType<typeof fixture.host.listNamespaces> = []
  let onChangeCalls = 0
  const controller = createAuxiliaryModels({
    ctx: fixture.ctx as never,
    settingsNamespace: 'dsh-tui',
    namespaces: () => namespaces,
    primaryRoute: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }),
    onChange: () => {
      onChangeCalls += 1
      controller.sections()
    },
  })
  try {
    // Attempt 1: listProviders rejects (full failure); its one notification
    // triggers attempt 2, which succeeds for providers but partially fails
    // listModels. Switching failure kinds must not re-arm the budget.
    controller.sections()
    await waitFor(() => onChangeCalls >= 1 && fixture.providerCalls() >= 2,
      'C3 alternating failures reach the bounded retry', () => JSON.stringify({
        providers: fixture.providerCalls(),
        models: fixture.listModelsCalls,
        onChangeCalls,
      }))
    await settle(() => fixture.providerCalls() > 3 || onChangeCalls > 4, { timeoutMs: 220 })
    const attempts = fixture.providerCalls()
    const models = fixture.listModelsCalls.filter(provider => provider === 'deepseek-account').length
    assert(attempts === 2 && models === 1,
      'C3 full→partial failure sequence stops after one bounded retry',
      JSON.stringify({ providers: fixture.providerCalls(), listModels: fixture.listModelsCalls, onChangeCalls }))
    assert(onChangeCalls <= 2,
      'C3 alternating failure kinds do not loop notifications', String(onChangeCalls))

    // Recovery on a later read: full success resets the budget and refetches.
    fixture.catalogFailures.delete('deepseek-account')
    fixture.providerResponders.length = 0
    namespaces = fixture.host.listNamespaces()
    controller.sections()
    await waitFor(() => onChangeCalls >= 2 && fixture.providerCalls() === 3,
      'C3 recovery refetches the catalog once', () => JSON.stringify({
        providers: fixture.providerCalls(),
        models: fixture.listModelsCalls,
        onChangeCalls,
      }))
    await waitFor(() => {
      const shared = controller.sections().find(section => section.ns === 'auxiliary-model')
      return shared?.fields[0]?.options?.find(option => option.value === 'automatic')?.descriptions?.zh === '自动（deepseek-account/deepseek-flash）'
    }, 'C3 recovered snapshot previews the automatic candidate again', () => JSON.stringify({
      providers: fixture.providerCalls(),
      listModels: fixture.listModelsCalls,
    }))
    assert(fixture.providerCalls() === 3,
      'C3 recovery does not start an extra listing loop', String(fixture.providerCalls()))
  } finally {
    controller.dispose()
    fixture.controller.dispose()
  }
}

// ── 3g. R2: SettingsForm concurrent save + stale effort draft ordering ──────
{
  // (a) save #1 is in flight while the user changes back to the original
  // value; save #2 must actually write and restore the persisted value.
  const gate = Promise.withResolvers<void>()
  const fixture = createFixture({
    auxiliary: true,
    beforeWriteApply: async ({ attempt }) => { if (attempt === 1) await gate.promise },
  })
  try {
    await waitFor(() => fixture.controller.sections().find(section => section.ns === 'auxiliary-model')?.fields[1]?.options?.length === 4,
      'R2(a) shared effort catalog loads', () => '')
    const shared = fixture.controller.sections().find(section => section.ns === 'auxiliary-model')!
    const modelField = shared.fields[0]!
    const view = fixture.host.listNamespaces().find(entry => entry.ns === 'auxiliary-model')!
    const form = new SettingsForm(fixture.host as never, view, shared.fields)
    form.edit(modelField, 'deepseek-official/deepseek-flash')
    const save1 = form.save()
    await waitFor(() => fixture.host.writes.length === 1, 'R2(a) first model save is in flight', () => JSON.stringify(fixture.host.writes))
    form.edit(modelField, 'automatic')
    gate.resolve()
    assert(await save1 === true, 'R2(a) first model save resolves')
    assert(fixture.host.docs.get('auxiliary-model')?.value.model?.provider === 'deepseek-official',
      'R2(a) first write persisted the fixed route', JSON.stringify(fixture.host.docs.get('auxiliary-model')?.value))
    const save2 = await form.save()
    assert(save2 === true, 'R2(a) chained save resolves')
    assert(fixture.host.writes.length === 2,
      'R2(a) chained save actually writes back the original value', JSON.stringify(fixture.host.writes))
    const second = fixture.host.writes[1]!
    assert(second.ops[0]?.op === 'set' && second.ops[0]?.path.join('.') === 'model' && second.ops[0]?.value === 'automatic',
      'R2(a) second write restores automatic', JSON.stringify(second))
    assert(fixture.host.docs.get('auxiliary-model')?.value.model === 'automatic',
      'R2(a) persistence returns to automatic', JSON.stringify(fixture.host.docs.get('auxiliary-model')?.value))
    // (c) unchanged model confirmation still skips the write and keeps effort.
    const effortField = shared.fields[1]!
    form.edit(effortField, 'low')
    assert(await form.save() === true, 'F1(c) effort save resolves')
    assert(fixture.host.writes.length === 3
      && fixture.host.docs.get('auxiliary-model')?.value.reasoningEffort === 'low',
    'F1(c) effort persisted before the unchanged model confirm')
    form.edit(modelField, 'automatic')
    assert(await form.save() === true, 'F1(c) unchanged model confirm resolves')
    assert(fixture.host.writes.length === 3,
      'F1(c) unchanged model confirm produces no write', JSON.stringify(fixture.host.writes))
    assert(fixture.host.docs.get('auxiliary-model')?.value.reasoningEffort === 'low',
      'F1(c) unchanged model confirm keeps effort')
  } finally {
    fixture.controller.dispose()
  }

  // (b) a failed effort write leaves a staged draft; changing the model then
  // must let the model's extra unset win instead of the stale effort set.
  let failFirstWrite = true
  const effortFixture = createFixture({
    auxiliary: true,
    beforeWriteApply: async () => {
      if (failFirstWrite) {
        failFirstWrite = false
        throw new Error('simulated effort write failure')
      }
    },
  })
  try {
    const doc = effortFixture.host.docs.get('auxiliary-model')!
    doc.value.reasoningEffort = 'low'
    doc.user.reasoningEffort = 'low'
    await waitFor(() => effortFixture.controller.sections().find(section => section.ns === 'auxiliary-model')?.fields[1]?.options?.length === 4,
      'R2(b) shared effort catalog loads', () => '')
    const shared = effortFixture.controller.sections().find(section => section.ns === 'auxiliary-model')!
    const [modelField, effortField] = shared.fields
    const view = effortFixture.host.listNamespaces().find(entry => entry.ns === 'auxiliary-model')!
    const form = new SettingsForm(effortFixture.host as never, view, shared.fields)
    form.edit(effortField!, 'high')
    assert(await form.save() === false, 'R2(b) failed effort write reports failure')
    assert(form.shell().dirty && form.isStaged(effortField!), 'R2(b) failed effort draft stays staged')
    form.edit(modelField!, 'deepseek-official/deepseek-flash')
    assert(await form.save() === true, 'R2(b) model change after a failed effort save succeeds')
    const write = effortFixture.host.writes.at(-1)!
    const paths = write.ops.map(op => `${op.op}:${op.path.join('.')}`)
    assert(paths.join(',') === 'set:model,unset:reasoningEffort',
      'R2(b) model extra unset lands last and the stale effort set is dropped', JSON.stringify(write.ops))
    const persisted = effortFixture.host.docs.get('auxiliary-model')!
    assert(persisted.value.model?.provider === 'deepseek-official' && persisted.value.reasoningEffort === undefined,
      'R2(b) persisted route changed and effort was cleared', JSON.stringify(persisted.value))
    assert(!form.isStaged(effortField!) && !form.shell().dirty,
      'R2(b) stale effort draft is cleared after the model save')
  } finally {
    effortFixture.controller.dispose()
  }

  // (d) F1 reverse order: a failed model write leaves a staged model draft;
  // a new effort picked AFTER that model edit is newer and must be written
  // after the model's unset instead of being dropped as stale.
  let failModelWrite = true
  const reverseFixture = createFixture({
    auxiliary: true,
    beforeWriteApply: async () => {
      if (failModelWrite) {
        failModelWrite = false
        throw new Error('simulated model write failure')
      }
    },
  })
  try {
    const reverseDoc = reverseFixture.host.docs.get('auxiliary-model')!
    reverseDoc.value.reasoningEffort = 'low'
    reverseDoc.user.reasoningEffort = 'low'
    await waitFor(() => reverseFixture.controller.sections().find(section => section.ns === 'auxiliary-model')?.fields[1]?.options?.length === 4,
      'F1(b) shared effort catalog loads', () => '')
    const shared = reverseFixture.controller.sections().find(section => section.ns === 'auxiliary-model')!
    const [modelField, effortField] = shared.fields
    const view = reverseFixture.host.listNamespaces().find(entry => entry.ns === 'auxiliary-model')!
    const form = new SettingsForm(reverseFixture.host as never, view, shared.fields)
    form.edit(modelField!, 'deepseek-official/deepseek-flash')
    assert(await form.save() === false, 'F1(b) model write failure reports failure')
    assert(form.shell().dirty && form.isStaged(modelField!), 'F1(b) failed model draft stays staged')
    // Newer effort pick after the failed model edit.
    form.edit(effortField!, 'high')
    assert(await form.save() === true, 'F1(b) model retry plus newer effort saves')
    const write = reverseFixture.host.writes.at(-1)!
    const ops = write.ops.map(op => op.op === 'set'
      ? `set:${op.path.join('.')}=${typeof op.value === 'string' ? op.value : JSON.stringify(op.value)}`
      : `unset:${op.path.join('.')}`)
    assert(ops.join(',') === 'set:model={"provider":"deepseek-official","model":"deepseek-flash"},unset:reasoningEffort,set:reasoningEffort=high',
      'F1(b) newer effort lands after the model unset instead of being dropped', JSON.stringify(write.ops))
    const persisted = reverseFixture.host.docs.get('auxiliary-model')!
    assert(persisted.value.model?.provider === 'deepseek-official' && persisted.value.reasoningEffort === 'high',
      'F1(b) persisted model route and newer effort=high win', JSON.stringify(persisted.value))
    assert(!form.shell().dirty, 'F1(b) both drafts clear after the successful save')
  } finally {
    reverseFixture.controller.dispose()
  }


  // (e) C5: another writer already persisted model B and cleared effort;
  // this form's own baseline A→B switch must still drop its older effort draft
  // rather than write it back (the model write is idempotent, not a no-op).
  const c5Fixture = createFixture({ auxiliary: true })
  try {
    await waitFor(() => c5Fixture.controller.sections().find(section => section.ns === 'auxiliary-model')
      ?.fields[1]?.options?.length === 4,
    'C5 shared effort catalog loads', () => '')
    const shared = c5Fixture.controller.sections().find(section => section.ns === 'auxiliary-model')!
    const [modelField, effortField] = shared.fields
    const view = c5Fixture.host.listNamespaces().find(entry => entry.ns === 'auxiliary-model')!
    const form = new SettingsForm(c5Fixture.host as never, view, shared.fields)
    // Older effort draft, then the user switches the model (baseline A → B).
    form.edit(effortField!, 'high')
    form.edit(modelField!, 'deepseek-official/deepseek-flash')
    // Another writer persists B and clears effort before this form saves.
    await c5Fixture.host.write('auxiliary-model', [
      { op: 'set', path: ['model'], value: { provider: 'deepseek-official', model: 'deepseek-flash' } },
      { op: 'unset', path: ['reasoningEffort'] },
    ])
    const writesBefore = c5Fixture.host.writes.length
    assert(await form.save() === true, 'C5 conflict-retried model switch save succeeds')
    const formWrites = c5Fixture.host.writes.slice(writesBefore)
    assert(formWrites.length >= 1, 'C5 form save reached host.write')
    for (const write of formWrites) {
      assert(write.ops.every(op => !(op.op === 'set' && op.path.join('.') === 'reasoningEffort')),
        'C5 form never writes the stale effort back', JSON.stringify(write.ops))
      assert(write.ops.some(op => op.op === 'set' && op.path.join('.') === 'model'
        && (op.value as { provider?: string })?.provider === 'deepseek-official'),
      'C5 model switch write keeps model B', JSON.stringify(write.ops))
      assert(write.ops.some(op => op.op === 'unset' && op.path.join('.') === 'reasoningEffort'),
        'C5 idempotent effort unset accompanies the switch', JSON.stringify(write.ops))
    }
    const persisted = c5Fixture.host.docs.get('auxiliary-model')!
    assert(persisted.value.model?.provider === 'deepseek-official' && persisted.value.reasoningEffort === undefined,
      'C5 persisted effort stays cleared after the form save', JSON.stringify(persisted.value))

    // Confirm-original on an unchanged baseline still writes nothing and
    // preserves the stored effort.
    const c5Doc = c5Fixture.host.docs.get('auxiliary-model')!
    c5Doc.value.reasoningEffort = 'low'
    c5Doc.user.reasoningEffort = 'low'
    const baselineView = c5Fixture.host.listNamespaces().find(entry => entry.ns === 'auxiliary-model')!
    const confirmForm = new SettingsForm(c5Fixture.host as never, baselineView, shared.fields)
    confirmForm.edit(modelField!, 'deepseek-official/deepseek-flash')
    const writesBeforeConfirm = c5Fixture.host.writes.length
    assert(await confirmForm.save() === true, 'C5 baseline unchanged confirm resolves')
    assert(c5Fixture.host.writes.length === writesBeforeConfirm,
      'C5 baseline unchanged confirm writes nothing', JSON.stringify(c5Fixture.host.writes.map(write => write.ops)))
    assert(c5Fixture.host.docs.get('auxiliary-model')?.value.reasoningEffort === 'low',
      'C5 baseline unchanged confirm preserves effort')
  } finally {
    c5Fixture.controller.dispose()
  }}

// ── 3h. R7: hostile slot labels, effort names, provider/model route text ────
{
  const fixture = createFixture({ auxiliary: true })
  const originalProviders = PROVIDERS.map(provider => ({ ...provider }))
  const officialEfforts = REASONING['deepseek-official/deepseek-flash']
  const originalOfficialEfforts = officialEfforts.map(effort => ({ ...effort }))
  const officialModels = MODELS['deepseek-official']
  const evilModelId = '\x1b[31mEvil\nModel\x1b[0m'
  const evilSlotLabel = '\x1b[31mEvil\nSlot\x1b[0m'
  try {
    PROVIDERS[0].name = '\x1b[36mAccount\nEvil\x1b[0m'
    PROVIDERS[1].name = '\x1b[36mOfficial\nEvil\x1b[0m'
    officialEfforts.splice(0, officialEfforts.length,
      { id: 'low', name: '\x1b[31mLow\nTier\x1b[0m' },
      { id: 'medium', name: 'Medium' },
      { id: 'high', name: 'High' })
    officialModels.push(evilModelId)
    fixture.host.docs.get('auxiliary-model')!.value.reasoningEffort = 'low'
    fixture.catalogFailures.add('deepseek-account')
    fixture.setDescriptors([
      { id: 'session-title', settingsNs: 'auxiliary-model-session-title', label: { en: evilSlotLabel, zh: evilSlotLabel }, defaultModel: 'auxiliary', defaultEffort: 'lowest', notice: 'sessionLog' },
      { id: 'timeline-report', settingsNs: 'auxiliary-model-timeline-report', label: { en: 'Timeline reports', zh: '时间线报告' }, defaultModel: 'auxiliary', defaultEffort: 'inherit', notice: 'history' },
      { id: 'translation', settingsNs: 'auxiliary-model-translation', label: { en: 'Translation', zh: '翻译' }, defaultModel: 'auxiliary', defaultEffort: 'lowest' },
      { id: 'auto-review', settingsNs: 'auxiliary-model-auto-review', label: { en: 'Auto review', zh: '自动审查' }, defaultModel: 'primary', defaultEffort: 'inherit', notice: 'fullAccess' },
    ])
    const ui = await openSettings(fixture)
    try {
      await waitFor(() => ui.screen().includes('辅助模型'), 'R7 scenario renders the tab strip', ui.screen)
      ui.stdin.write('\t')
      await waitFor(() => ui.screen().includes('Evil Slot'), 'R7 sanitized slot title reaches the screen', ui.screen)
      // Section metadata must be render-safe; protocol route ids stay raw.
      const displayTexts: string[] = []
      const sections = fixture.controller.sections()
      for (const section of sections) {
        displayTexts.push(section.title, ...Object.values(section.descriptions ?? {}))
        for (const field of section.fields) {
          if (field.label !== undefined) displayTexts.push(field.label)
          if (field.hint !== undefined) displayTexts.push(field.hint)
          if (field.descriptions !== undefined) displayTexts.push(...Object.values(field.descriptions))
          if (field.hintDescriptions !== undefined) displayTexts.push(...Object.values(field.hintDescriptions))
          for (const option of field.options ?? []) {
            if (option.label !== undefined) displayTexts.push(option.label)
            if (option.descriptions !== undefined) displayTexts.push(...Object.values(option.descriptions))
          }
        }
      }
      assert(displayTexts.every(text => !/[\u001b\u0000-\u001f\u007f-\u009f]/u.test(text)),
        'R7 all displayed section text is free of ANSI/control/newline bytes',
        JSON.stringify(displayTexts.filter(text => /[\u001b\u0000-\u001f\u007f-\u009f]/u.test(text))))
      assert(sections.find(section => section.ns === 'auxiliary-model-session-title')?.title === 'Evil Slot',
        'R7 slot title is sanitized to one display line', JSON.stringify(sections.find(section => section.ns === 'auxiliary-model-session-title')?.title))
      const shared = sections.find(section => section.ns === 'auxiliary-model')!
      const lowOption = shared.fields[1]?.options?.find(option => option.value === 'low')
      assert(lowOption?.label === 'Low Tier', 'R7 effort display name is sanitized while id stays raw', JSON.stringify(lowOption))
      const evilRoute = shared.fields[0]?.options?.find(option => String(option.value).includes('Evil'))
      assert(evilRoute?.value === `deepseek-official/${evilModelId}` && evilRoute?.label === 'deepseek-official/Evil Model',
        'R7 route option label is sanitized while protocol value stays raw', JSON.stringify(evilRoute))
      assert(shared.fields[0]?.hint?.includes('Account Evil') === true,
        'R7 partial-failure provider name is sanitized', String(shared.fields[0]?.hint))
      // Rendered frame: no raw escape, no split title, borders closed.
      const screen = ui.screen()
      assert(!screen.includes('\x1b') && !screen.includes('[31m') && !screen.includes('[0m'),
        'R7 rendered frame leaks no escape bytes or SGR residue', screen)
      const slotLines = screen.split('\n').filter(line => line.includes('Evil Slot'))
      assert(slotLines.length === 1 && slotLines[0]!.startsWith('╭─') && slotLines[0]!.endsWith('╮'),
        'R7 hostile slot title stays on a closed single card header line', slotLines.join('\n'))
      await waitFor(() => ui.screen().includes('Account Evil'),
        'R7 sanitized failure provider hint reaches the shared model hint', ui.screen)
      await ui.focusTo(2)
      await waitFor(() => ui.lineOf('Low Tier').includes('‹ Low Tier ›'),
        'R7 sanitized effort name renders in the focused effort chip', ui.screen)
      assert(ui.lineOf('Low Tier').includes('›') && ui.screen().includes('Low Tier'),
        'R7 effort chip stays on one line inside the card', ui.screen)
    } finally {
      ui.unmount()
    }
  } finally {
    PROVIDERS.splice(0, PROVIDERS.length, ...originalProviders)
    officialEfforts.splice(0, officialEfforts.length, ...originalOfficialEfforts)
    officialModels.pop()
    fixture.controller.dispose()
  }
}

// ── 3i. F2: hostile model id selected, failed save, edit/fallback display ───
{
  let blockWrites = true
  const fixture = createFixture({
    auxiliary: true,
    beforeWriteApply: async () => {
      if (blockWrites) throw new Error('F2 simulated first save failure')
    },
  })
  const officialModels = MODELS['deepseek-official']
  // The 80-cell option label truncates before the unique suffix, while the
  // wider render-boundary fallback shows it in full. Waiting for the marker
  // proves the fallback assertions run on the post-refresh frame, not the
  // stale option frame (whose label has the same visible prefix).
  const UNIQUE_FALLBACK_MARKER = 'UNIQUE_FALLBACK_MARKER'
  const evilModelId = `\x1b[31mEvil\nModel${'x'.repeat(100)}${UNIQUE_FALLBACK_MARKER}\x1b[0m`
  const evilVisibleRoute = `deepseek-official/Evil Model${'x'.repeat(100)}${UNIQUE_FALLBACK_MARKER}`
  const evilRouteKey = `deepseek-official/${evilModelId}`
  try {
    officialModels.push(evilModelId)
    REASONING[evilRouteKey] = [{ id: 'low', name: 'Low' }]
    const ui = await openSettings(fixture)
    try {
      await waitFor(() => ui.screen().includes('辅助模型'), 'F2 scenario renders the tab strip', ui.screen)
      ui.stdin.write('\t')
      await waitFor(() => ui.screen().includes('共享辅助模型'), 'F2 scenario opens the auxiliary page', ui.screen)
      await waitFor(() => fixture.controller.sections().find(section => section.ns === 'auxiliary-model')
        ?.fields[0]?.options?.some(option => String(option.value).includes('Evil')) === true,
      'F2 hostile model option loads in the catalog', ui.screen)
      const shared = fixture.controller.sections().find(section => section.ns === 'auxiliary-model')!
      const values = (shared.fields[0]?.options ?? []).map(option => String(option.value))
      assert(values.at(-1) === evilRouteKey,
        'F2 hostile model id is the last option (left-arrow wraps to it)', JSON.stringify(values))
      const hostileOption = shared.fields[0]?.options?.find(option => String(option.value) === evilRouteKey)
      assert(hostileOption?.label?.includes('…') === true
        && hostileOption?.label?.includes('deepseek-official/Evil Model') === true
        && hostileOption?.label?.includes(UNIQUE_FALLBACK_MARKER) === false,
      'F2 option label truncates before the unique fallback marker',
      JSON.stringify(hostileOption))

      // Select the hostile route: save fails, leaving the raw staged draft.
      ui.stdin.write('\x1b[D')
      await waitFor(() => fixture.host.writes.length === 1, 'F2 hostile route reaches the write path', ui.screen)
      await waitFor(() => ui.screen().includes('F2 simulated first save failure'),
        'F2 failed save leaves the hostile route staged', ui.screen)
      await waitFor(() => ui.lineOf('deepseek-official/Evil Model').includes('…'),
        'F2 list state renders the sanitized option label', ui.screen)
      const listLine = ui.lineOf('deepseek-official/Evil Model')
      assert(listLine.startsWith('│') && listLine.endsWith('│'),
        'F2 list row stays within closed card borders', listLine)
      assert(!listLine.includes(UNIQUE_FALLBACK_MARKER) && !ui.screen().includes(UNIQUE_FALLBACK_MARKER),
        'F2 old option frame does not contain the fallback marker', listLine)
      assert(!ui.screen().includes('\x1b') && !ui.screen().includes('[31m') && !ui.screen().includes('[0m'),
        'F2 list state leaks no escape/SGR bytes', ui.screen)
      assert(ui.screen().split('\n').filter(line => line.includes('Evil')).length === 1,
        'F2 hostile model id stays on one list row', ui.screen)

      // Drop the option from the catalog: the still-staged raw draft now takes
      // the selectLabel fallback, which must be sanitized too.
      officialModels.splice(officialModels.indexOf(evilModelId), 1)
      fixture.fire('llm/models-updated')
      await waitFor(() => fixture.controller.sections().find(section => section.ns === 'auxiliary-model')
        ?.fields[0]?.options?.some(option => String(option.value).includes('Evil')) === false,
      'F2 catalog refresh drops the hostile option', ui.screen)
      // The marker only appears once the refreshed fallback frame renders.
      await waitFor(() => ui.lineOf(UNIQUE_FALLBACK_MARKER).length > 0,
        'F2 fallback selectLabel sanitizes the staged raw text', ui.screen)
      const fallbackLine = ui.lineOf(UNIQUE_FALLBACK_MARKER)
      assert(fallbackLine.includes(evilVisibleRoute) && fallbackLine.startsWith('│') && fallbackLine.endsWith('│')
        && !ui.screen().includes('\x1b') && !ui.screen().includes('[31m') && !ui.screen().includes('[0m'),
      'F2 fallback row is sanitized and border-closed', fallbackLine)

      // Enter opens the editor with the raw draft internally; the editing row
      // must strip ANSI/newline and keep the cursor visible on one line.
      ui.stdin.write('\r')
      await waitFor(() => ui.screen().includes('▌'), 'F2 Enter opens the hostile draft editor', ui.screen)
      const editLine = ui.screen().split('\n').find(line => line.includes('▌')) ?? ''
      assert(editLine.includes(`${evilVisibleRoute}▌`),
        'F2 editing draft renders sanitized text with a visible cursor', editLine)
      assert(editLine.startsWith('│') && editLine.endsWith('│'),
        'F2 editing row stays single-line within closed borders', editLine)
      assert(!ui.screen().includes('\x1b') && !ui.screen().includes('[31m') && !ui.screen().includes('[0m'),
        'F2 editing state leaks no escape/SGR bytes', ui.screen)
      assert(ui.screen().split('\n').filter(line => line.includes('Evil')).length === 1,
        'F2 editing draft does not split into extra rows', ui.screen)

      // Confirming unchanged preserves the raw protocol id on write-back.
      blockWrites = false
      ui.stdin.write('\r')
      await waitFor(() => fixture.host.writes.length === 2, 'F2 retry writes the selected hostile route', ui.screen)
      await waitFor(() => {
        const persistedModel = fixture.host.docs.get('auxiliary-model')?.value.model as { provider?: string; model?: string } | undefined
        return persistedModel?.provider === 'deepseek-official' && persistedModel?.model === evilModelId
      }, 'F2 raw protocol model id lands in persistence', ui.screen)
      const write = fixture.host.writes[1]!
      const modelWrite = write.ops[0]?.op === 'set' ? write.ops[0].value as { provider?: string; model?: string } : undefined
      assert(write.ops[0]?.op === 'set' && write.ops[0]?.path.join('.') === 'model'
        && modelWrite?.provider === 'deepseek-official' && modelWrite?.model === evilModelId,
      'F2 write-back keeps the raw protocol model id', JSON.stringify(write.ops))
      const persisted = fixture.host.docs.get('auxiliary-model')!.value.model as { provider?: string; model?: string }
      assert(persisted.provider === 'deepseek-official' && persisted.model === evilModelId,
        'F2 persisted route keeps the raw protocol model id', JSON.stringify(persisted))
      await waitFor(() => ui.screen().includes('已保存 auxiliary-model'), 'F2 save success notice appears', ui.screen)
      assert(ui.screen().includes(UNIQUE_FALLBACK_MARKER)
        && !ui.screen().includes('\x1b') && !ui.screen().includes('[31m') && !ui.screen().includes('[0m'),
        'F2 post-save frame leaks no escape/SGR bytes', ui.screen)
    } finally {
      ui.unmount()
    }
  } finally {
    const evilIndex = officialModels.indexOf(evilModelId)
    if (evilIndex >= 0) officialModels.splice(evilIndex, 1)
    delete (REASONING as Record<string, unknown>)[evilRouteKey]
    fixture.controller.dispose()
  }
}

// ── 3j. C4: long route display truncation decoupled from option identity ────
{
  const fixture = createFixture({ auxiliary: true })
  const longId = `model-${'x'.repeat(180)}`
  const longRouteValue = `deepseek-account/${longId}`
  const longRouteObject = { provider: 'deepseek-account', model: longId }
  const accountModels = MODELS['deepseek-account']
  const originalAccountModels = accountModels.slice()
  const reasoningKey = longRouteValue
  try {
    accountModels.push(longId)
    ;(REASONING as Record<string, unknown>)[reasoningKey] = [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }]
    const auxDoc = fixture.host.docs.get('auxiliary-model')!
    auxDoc.value.model = longRouteObject
    auxDoc.user.model = longRouteObject
    auxDoc.value.reasoningEffort = 'low'
    auxDoc.user.reasoningEffort = 'low'
    const slotDoc = fixture.host.docs.get('auxiliary-model-session-title')!
    slotDoc.value.model = longRouteObject
    slotDoc.user.model = longRouteObject
    const tuiDoc = fixture.host.docs.get('dsh-tui')!
    tuiDoc.value.recap = { model: longRouteValue }
    tuiDoc.user.recap = { model: longRouteValue }
    const ui = await openSettings(fixture)
    try {
      await waitFor(() => ui.screen().includes('辅助模型'), 'C4 scenario renders the tab strip', ui.screen)
      ui.stdin.write('\t')
      await waitFor(() => ui.screen().includes('共享辅助模型'), 'C4 scenario opens the auxiliary page', ui.screen)
      await waitFor(() => fixture.controller.sections().find(section => section.ns === 'auxiliary-model')
        ?.fields[0]?.options?.some(option => String(option.value) === longRouteValue) === true,
      'C4 long route option loads in the catalog', ui.screen)
      const sharedModelLine = (): string => ui.screen().split('\n').find(line => line.includes('❯ 模型')) ?? ''
      await waitFor(() => sharedModelLine().includes('…'), 'C4 list state renders the truncated route chip', ui.screen)

      const sections = fixture.controller.sections()
      const sharedField = sections.find(section => section.ns === 'auxiliary-model')!.fields[0]!
      const slotField = sections.find(section => section.ns === 'auxiliary-model-session-title')!.fields[0]!
      const recapField = sections.find(section => section.id === 'dsh-tui:recap')!.fields[0]!
      for (const [name, field, current] of [
        ['shared', sharedField, longRouteObject],
        ['slot', slotField, longRouteObject],
        ['recap', recapField, longRouteValue],
      ] as const) {
        const option = field.options?.find(entry => entry.value === longRouteValue)
        assert(option !== undefined && option.value === longRouteValue,
          `C4 ${name} option keeps the full protocol value`, JSON.stringify(option))
        assert(option?.label?.includes('…') === true && option.label.length < longRouteValue.length,
          `C4 ${name} option label is truncated for display`, JSON.stringify(option?.label))
        assert(field.format?.(current) === longRouteValue,
          `C4 ${name} formatter returns the full protocol value`, JSON.stringify(field.format?.(current)))
      }
      const listLine = sharedModelLine()
      assert(listLine.includes('…') && listLine.startsWith('│') && listLine.endsWith('│')
        && stringWidth(listLine) <= 180,
      'C4 list state truncates the long route chip on one closed row', listLine)
      assert(!ui.screen().includes(longId), 'C4 list frame never prints the oversized route in full', ui.screen)

      // Right arrow from the long route must pick the NEXT option (official
      // flash), not mis-match -1 and jump to automatic.
      ui.stdin.write('\x1b[C')
      await waitFor(() => fixture.host.writes.length === 1, 'C4 shared long-route cycle saves the next option', ui.screen)
      {
        const write = fixture.host.writes[0]!
        const value = write.ops[0]?.op === 'set' ? write.ops[0].value as { provider?: string; model?: string } : undefined
        assert(write.ops[0]?.op === 'set' && write.ops[0]?.path.join('.') === 'model'
          && value?.provider === 'deepseek-official' && value?.model === 'deepseek-flash',
        'C4 right-arrow picks the next route instead of automatic', JSON.stringify(write.ops))
      }
      // Left arrow returns to the long route and writes it back in full.
      ui.stdin.write('\x1b[D')
      await waitFor(() => fixture.host.writes.length === 2, 'C4 left-arrow saves the long route', ui.screen)
      {
        const write = fixture.host.writes[1]!
        const value = write.ops[0]?.op === 'set' ? write.ops[0].value as { provider?: string; model?: string } : undefined
        assert(write.ops[0]?.op === 'set' && write.ops[0]?.path.join('.') === 'model'
          && value?.provider === 'deepseek-account' && value?.model === longId,
        'C4 long route saves back with the full protocol id', JSON.stringify(write.ops))
        assert(write.ops[1]?.op === 'unset' && write.ops[1]?.path.join('.') === 'reasoningEffort',
          'C4 model switch still atomically clears effort', JSON.stringify(write.ops))
      }
      await waitFor(() => sharedModelLine().includes('…'), 'C4 long route chip renders truncated after save', ui.screen)

      // Editing the long route uses the raw full draft internally but renders
      // a capped single line with a visible cursor; unchanged confirm writes
      // nothing and preserves the full route.
      ui.stdin.write('\r')
      await waitFor(() => ui.screen().includes('▌'), 'C4 Enter opens the long-route editor', ui.screen)
      {
        const editLine = ui.screen().split('\n').find(line => line.includes('▌')) ?? ''
        assert(editLine.includes('▌') && editLine.startsWith('│') && editLine.endsWith('│')
          && stringWidth(editLine) <= 180,
        'C4 editing row is a capped single line with a visible cursor', editLine)
        assert(editLine.includes('deepseek-account/model-') && !editLine.includes(longId),
          'C4 editing row truncates the oversized route display', editLine)
        const buffer = ui.term.buffer.active
        const wrapped = Array.from({ length: ui.term.rows }, (_, offset) => buffer.getLine(buffer.baseY + offset))
          .some(line => line?.isWrapped === true)
        assert(!wrapped, 'C4 long route editing does not wrap terminal rows')
      }
      ui.stdin.write('\r')
      await waitFor(() => !ui.screen().includes('▌'), 'C4 long-route confirm closes the editor', ui.screen)
      await settle(() => fixture.host.writes.length > 2, { timeoutMs: 150 })
      assert(fixture.host.writes.length === 2,
        'C4 unchanged long-route confirm writes nothing', JSON.stringify(fixture.host.writes.map(write => write.ops)))
      assert(fixture.host.docs.get('auxiliary-model')?.value.model?.model === longId,
        'C4 full long route persists after confirm')

      // Slot and recap cycles use the same raw protocol identity.
      await ui.focusTo(3)
      ui.stdin.write('\x1b[C')
      await waitFor(() => fixture.host.writes.length === 3, 'C4 slot long-route cycle saves the next option', ui.screen)
      {
        const write = fixture.host.writes[2]!
        assert(write.ns === 'auxiliary-model-session-title' && write.ops[0]?.op === 'set'
          && write.ops[0].path.join('.') === 'model'
          && (write.ops[0].value as { provider?: string })?.provider === 'deepseek-official',
        'C4 slot right-arrow picks the next route instead of clearing to default', JSON.stringify(write))
      }
      await ui.focusTo(11)
      ui.stdin.write('\x1b[C')
      await waitFor(() => fixture.host.writes.length === 4, 'C4 recap long-route cycle saves the next option', ui.screen)
      {
        const write = fixture.host.writes[3]!
        assert(write.ns === 'dsh-tui' && write.ops[0]?.op === 'set'
          && write.ops[0].path.join('.') === 'recap.model'
          && write.ops[0].value === 'deepseek-official/deepseek-flash',
        'C4 recap right-arrow picks the next route instead of auxiliary', JSON.stringify(write))
      }
    } finally {
      ui.unmount()
    }
  } finally {
    accountModels.splice(0, accountModels.length, ...originalAccountModels)
    delete (REASONING as Record<string, unknown>)[reasoningKey]
    fixture.controller.dispose()
  }
}

// ── 4. 60-column fullscreen + inline screen captures ───────────────────────
{
  const fixture = createFixture({ auxiliary: true })
  const ui = await openSettings(fixture, { cols: 60, rows: 28 })
  try {
    await waitFor(() => ui.screen().includes('辅助模型'), '60-col fullscreen renders the settings page', ui.screen)
    ui.stdin.write('\t')
    await waitFor(() => ui.screen().includes('共享辅助模型') && ui.screen().includes('自动（deepseek-account/deepseek-flash）'),
      '60-col fullscreen renders the auxiliary page with the automatic preview', ui.screen)
    console.log('SCREEN 60col fullscreen auxiliary page (top)\n' + ui.screen().split('\n').map(line => line.trimEnd()).filter(Boolean).join('\n'))
    assert60ColumnFrame(ui, '60-col fullscreen top')
    await ui.focusTo(12)
    await waitFor(() => ui.screen().includes('会话回顾'), '60-col fullscreen scrolls to the recap card', ui.screen)
    console.log('SCREEN 60col fullscreen auxiliary page (recap)\n' + ui.screen().split('\n').map(line => line.trimEnd()).filter(Boolean).join('\n'))
    assert60ColumnFrame(ui, '60-col fullscreen recap')
  } finally {
    ui.unmount()
    fixture.controller.dispose()
  }
  const inlineFixture = createFixture({ auxiliary: true })
  const inline = await openSettings(inlineFixture, { cols: 80, rows: 28, alternate: false })
  try {
    await waitFor(() => inline.screen().includes('辅助模型'), 'inline mode renders the settings page', inline.screen)
    inline.stdin.write('\t')
    await waitFor(() => inline.screen().includes('共享辅助模型'), 'inline mode opens the auxiliary page', inline.screen)
    console.log('SCREEN 80col inline auxiliary page (top)\n' + inline.screen().split('\n').map(line => line.trimEnd()).filter(Boolean).join('\n'))
    // Inline scrollback may move the title/header row out of the viewport, so
    // drive the known focus order directly instead of reading the header count.
    for (let step = 0; step < 12; step += 1) {
      inline.stdin.write('\x1b[B')
      await sleep(60) // 固定窗:pacing 内联视口随焦点下移并重绘
    }
    await waitFor(() => inline.bufferLines().some(line => line.includes('会话回顾')), 'inline mode scrolls to and paints the recap card', inline.screen)
    console.log('SCREEN 80col inline auxiliary page (recap)\n'
      + inline.bufferLines().map(line => line.trimEnd()).filter(Boolean).slice(-28).join('\n'))
  } finally {
    inline.unmount()
    inlineFixture.controller.dispose()
  }
  const narrowInlineFixture = createFixture({ auxiliary: true })
  const narrowInline = await openSettings(narrowInlineFixture, { cols: 60, rows: 28, alternate: false })
  try {
    await waitFor(() => narrowInline.screen().includes('辅助模型'), '60-col inline mode renders the settings page', narrowInline.screen)
    narrowInline.stdin.write('\t')
    await waitFor(() => narrowInline.screen().includes('共享辅助模型'), '60-col inline mode opens the auxiliary page', narrowInline.screen)
    console.log('SCREEN 60col inline auxiliary page\n' + narrowInline.screen().split('\n').map(line => line.trimEnd()).filter(Boolean).join('\n'))
    assert60ColumnFrame(narrowInline, '60-col inline')
  } finally {
    narrowInline.unmount()
    narrowInlineFixture.controller.dispose()
  }
}

if (failures > 0) process.exit(1)
console.log('verify-auxiliary-model-settings: all assertions passed')
