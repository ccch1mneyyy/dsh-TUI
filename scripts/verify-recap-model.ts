/**
 * Session recap independent-model regression.
 *
 * Drives the real `recapRecent()` path over a real `LlmRuntime` + adapter and
 * the real TUI settings service, covering:
 * - route resolution for primary / auxiliary (fixed, automatic candidate probe,
 *   listModels fallback, all-unavailable fallback) / explicit provider/model;
 * - sampling isolation: independent routes never inherit the main session's
 *   reasoningEffort, temperature, maxTokens or stop; only system, sessionId and
 *   signal are borrowed;
 * - explicit reasoningEffort validation and lowest-tier default (never the
 *   shared auxiliary effort);
 * - `prepareCall` and old-host fallback (no prepareCall);
 * - hot reload of `dsh-tui.recap.*` writes;
 * - both entry points: auto recap on open and manual `/recap` in the real Chat.
 *
 * Run: node --import tsx/esm scripts/verify-recap-model.ts
 */
process.env.FORCE_COLOR = '3'
process.env.DSH_TUI_LANG = 'zh'
await import('./lib/fake-home.mjs')

const [
  { default: assert },
  { PassThrough, Writable },
  React,
  { Terminal: XTerm },
  { Context },
  { LlmRuntime, LlmAdapter },
  { default: Schema },
  { mkdtempSync, rmSync },
  { tmpdir },
  { join },
  { render, AlternateScreen },
  { Chat },
  { setLang },
  { settled, settle, viewportLines },
  { createTuiSettingsService },
  { EDITABLE_CONFIG_KEYS },
  { createChannelOwner },
  { createSessionMetadataActions, resolveRecapModel },
] = await Promise.all([
  import('node:assert/strict'),
  import('node:stream'),
  import('react'),
  import('@xterm/headless'),
  import('@deepseek-ai/cordis'),
  import('@deepseek-ai/dsh-llm'),
  import('@deepseek-ai/schemastery'),
  import('node:fs'),
  import('node:os'),
  import('node:path'),
  import('../src/ui.js'),
  import('../src/screens/Chat.js'),
  import('../src/i18n.js'),
  import('./lib/term-test.mjs'),
  import('../src/dsh-adapter/tui-settings.js'),
  import('../src/settings/definitions.js'),
  import('../src/dsh-adapter/channel/owner.js'),
  import('../src/dsh-adapter/channel/session-metadata.js'),
])

let failures = 0
function check(condition: boolean, label: string, detail = ''): void {
  console.log(`${condition ? 'ok' : 'FAIL'} — ${label}${!condition && detail !== '' ? ` (${detail})` : ''}`)
  if (!condition) failures += 1
}

type Effort = { id: string; name: string }
interface ModelSpec {
  readonly efforts?: readonly Effort[]
  readonly defaultEffort?: string
}
const MODEL_SPECS: Record<string, Record<string, ModelSpec>> = {
  'deepseek-official': {
    'deepseek-flash': {
      efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }, { id: 'max', name: 'Max' }],
      defaultEffort: 'high',
    },
    'deepseek-v4': { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] },
  },
  'deepseek-account': {
    'deepseek-flash': {
      efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }],
    },
    'deepseek-pro': { efforts: [{ id: 'low', name: 'Low' }, { id: 'max', name: 'Max' }] },
  },
  'custom-provider': {
    'custom-model': {
      efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
      defaultEffort: 'high',
    },
  },
}

interface RecordedCall {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort: string | undefined
  readonly temperature: number | undefined
  readonly maxTokens: number | undefined
  readonly stop: readonly string[] | undefined
  readonly system: string | undefined
  readonly sessionId: string | undefined
  readonly messageSources: readonly unknown[]
}

class RecordingAdapter extends LlmAdapter {
  readonly calls: RecordedCall[] = []
  readonly unavailable = new Set<string>()
  readonly summaryText: string

  constructor(options: { summaryText?: string }) {
    super()
    this.summaryText = options.summaryText ?? '{"summary":"fixture summary","title":"Fixture title"}'
  }

  override providerInfo(provider: string) {
    return { id: provider, name: provider }
  }

  override async listModels(provider: string) {
    return Object.entries(MODEL_SPECS[provider] ?? {})
      .filter(([model]) => !this.unavailable.has(`${provider}/${model}`))
      .map(([id]) => ({ provider, id, name: id }))
  }

  override async resolveModel(provider: string, model: string) {
    const spec = MODEL_SPECS[provider]?.[model]
    if (spec === undefined || this.unavailable.has(`${provider}/${model}`)) {
      throw new Error(`fixture model unavailable: ${provider}/${model}`)
    }
    return {
      provider,
      id: model,
      name: model,
      ...(spec.efforts === undefined ? {} : {
        reasoning: {
          efforts: spec.efforts,
          ...(spec.defaultEffort === undefined ? {} : { defaultEffort: spec.defaultEffort }),
        },
      }),
    }
  }

  override async *stream(options: {
    provider: string
    model: string
    reasoningEffort?: string
    temperature?: number
    maxTokens?: number
    stop?: string[]
    system?: string
    sessionId?: string
    messages?: readonly { source?: unknown }[]
  }): AsyncIterable<never> {
    this.calls.push({
      provider: options.provider,
      model: options.model,
      reasoningEffort: options.reasoningEffort,
      temperature: options.temperature,
      maxTokens: options.maxTokens,
      stop: options.stop === undefined ? undefined : [...options.stop],
      system: options.system,
      sessionId: options.sessionId as string | undefined,
      messageSources: (options.messages ?? []).map(message => message.source),
    })
    const text = this.summaryText
    yield { type: 'block-start', index: 0, blockType: 'text' } as never
    yield { type: 'text-delta', index: 0, text } as never
    yield { type: 'block-end', index: 0, block: { type: 'text', text } } as never
    yield { type: 'finish', reason: { kind: 'stop' } } as never
  }
}

interface FixtureOptions {
  readonly auxiliary?: Record<string, unknown> | undefined
  readonly oldHost?: boolean
  readonly summaryText?: string
}

function createFixture(options: FixtureOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'verify-recap-model-'))
  const root = new Context()
  const llm = new LlmRuntime(root)
  const adapter = new RecordingAdapter({
    ...(options.summaryText === undefined ? {} : { summaryText: options.summaryText }),
  })
  llm.registerAdapter(['deepseek-official', 'deepseek-account', 'custom-provider'], adapter)

  const prepareCounter = { count: 0 }
  const originalPrepare = llm.prepareCall.bind(llm)
  ;(llm as unknown as { prepareCall: typeof llm.prepareCall }).prepareCall = async (...args) => {
    prepareCounter.count += 1
    return originalPrepare(...args)
  }

  const auxiliaryDoc: {
    value: Record<string, unknown>
    revision: number
  } = {
    value: options.auxiliary ?? {},
    revision: 1,
  }
  const hostDelegate = {
    describe: () => (options.auxiliary === undefined ? [] : [{
      ns: 'auxiliary-model',
      revision: auxiliaryDoc.revision,
      applies: 'live' as const,
      value: structuredClone(auxiliaryDoc.value),
      user: {},
    }]),
    mutate: async () => undefined,
  }
  const settingsFile = join(dir, 'tui-settings.json')
  const tuiSettings = createTuiSettingsService({
    ns: 'dsh-tui',
    file: settingsFile,
    profile: 'dsh-tui',
    keys: EDITABLE_CONFIG_KEYS as readonly string[],
    delegate: () => hostDelegate,
  })
  tuiSettings.register('dsh-tui', Schema.object({
    recapOnOpen: Schema.boolean(),
    recap: Schema.object({
      model: Schema.string(),
      reasoningEffort: Schema.string(),
    }),
  }))
  const wrappedLlm = {
    stream: llm.stream.bind(llm),
    listModels: llm.listModels.bind(llm),
    isModelInCatalog: llm.isModelInCatalog.bind(llm),
    resolveModelInfo: llm.resolveModelInfo.bind(llm),
    prepareCall: llm.prepareCall.bind(llm),
  }
  let hostLlm: Record<string, unknown> = options.oldHost ? { ...wrappedLlm, prepareCall: undefined } : wrappedLlm

  const ctx = {
    get(name: string) {
      if (name === 'llm') return hostLlm
      if (name === 'settings') return tuiSettings
      return undefined
    },
  }
  const headerConfig = {
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    reasoningEffort: 'max',
    temperature: 0.7,
    maxTokens: 1234,
    stop: ['STOP'],
  }
  const events = [
    { type: 'user/message', data: { content: [{ type: 'text', text: 'recap question' }] } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'recap answer' }] } } },
  ]
  const session = {
    id: 'session-1',
    events,
    requestHeader: () => ({ config: headerConfig }),
    deriveMessages: () => [{ role: 'system', content: [{ type: 'text', text: 'MAIN SYSTEM PROMPT' }] }],
  }
  const agent = { id: 'agent-1', session }
  const owner = createChannelOwner()
  const binding = {
    agent,
    capture: () => ({ agent, generation: 1 }),
    isCurrent: (capture: { agent: unknown; generation: number }) => owner.current() && capture.agent === agent && capture.generation === 1,
  }
  const metadata = createSessionMetadataActions(ctx as never, {
    owner,
    binding: binding as never,
    provider: () => headerConfig.provider,
    model: () => headerConfig.model,
    settingsNamespace: 'dsh-tui',
    settingsService: tuiSettings,
    emit: () => undefined,
    sessionTitle: () => '',
    setSessionTitle: () => undefined,
    setSessionColor: () => undefined,
    forgetAgentView: () => undefined,
    setPersistedSessions: () => undefined,
    skillRegistryFor: () => undefined,
    skillViewOptions: () => ({ scope: agent as never, cwd: '/repo' }),
  })

  async function setRecap(recap: { model?: string; reasoningEffort?: string }): Promise<void> {
    const view = tuiSettings.describe().find(row => row.ns === 'dsh-tui')
    const ops = [
      recap.model === undefined
        ? { op: 'unset' as const, path: ['recap', 'model'] }
        : { op: 'set' as const, path: ['recap', 'model'], value: recap.model },
      recap.reasoningEffort === undefined
        ? { op: 'unset' as const, path: ['recap', 'reasoningEffort'] }
        : { op: 'set' as const, path: ['recap', 'reasoningEffort'], value: recap.reasoningEffort },
    ]
    await tuiSettings.mutate('dsh-tui', ops, view?.revision)
  }

  async function recap() {
    const before = adapter.calls.length
    const outcome = await metadata.recapRecent()
    return { outcome, calls: adapter.calls.slice(before) }
  }

  return {
    dir,
    llm,
    adapter,
    tuiSettings,
    ctx,
    metadata,
    owner,
    session,
    headerConfig,
    prepareCounter,
    auxiliaryDoc,
    wrappedLlm,
    setHostLlm(next: Record<string, unknown>) { hostLlm = next },
    setRecap,
    recap,
    async dispose() {
      owner.dispose()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

async function scenario(name: string, run: () => Promise<void>): Promise<void> {
  console.log(`\n── ${name} ──`)
  try {
    await run()
  } catch (error) {
    failures += 1
    console.log(`FAIL — ${name}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  }
}

// ── 1. ≤0.3.0 default-primary keeps the exact legacy request path ───────────
await scenario('≤0.3.0 default primary (legacy)', async () => {
  const fixture = createFixture()
  try {
    const { outcome, calls } = await fixture.recap()
    assert.deepEqual(outcome, { summary: 'fixture summary', title: 'Fixture title' })
    assert.equal(calls.length, 1)
    const call = calls[0]!
    check(call.provider === 'deepseek-official' && call.model === 'deepseek-flash', 'legacy recap stays on the primary route', JSON.stringify(call))
    check(call.reasoningEffort === 'max' && call.temperature === 0.7 && call.maxTokens === 1234
      && JSON.stringify(call.stop) === JSON.stringify(['STOP']),
    'legacy recap inherits the primary request config unchanged', JSON.stringify(call))
    check(call.system === 'MAIN SYSTEM PROMPT' && call.sessionId === 'session-1', 'legacy recap keeps system and sessionId', JSON.stringify(call))
    check(fixture.prepareCounter.count === 0, 'legacy recap does not call prepareCall', String(fixture.prepareCounter.count))
  } finally {
    await fixture.dispose()
  }
})

// ── 2. 0.4+ default auxiliary fixed route, lowest effort, sampling isolated ─
await scenario('0.4+ auxiliary fixed route + isolation', async () => {
  const fixture = createFixture({
    auxiliary: {
      model: { provider: 'deepseek-account', model: 'deepseek-pro' },
      reasoningEffort: 'max',
      candidates: [{ provider: 'deepseek-account', model: 'deepseek-flash' }],
    },
  })
  try {
    const { outcome, calls } = await fixture.recap()
    assert.deepEqual(outcome, { summary: 'fixture summary', title: 'Fixture title' })
    const call = calls[0]!
    check(call.provider === 'deepseek-account' && call.model === 'deepseek-pro', 'unset recap.model follows the shared fixed auxiliary route', JSON.stringify(call))
    check(call.reasoningEffort === 'low', 'unset recap effort uses the target lowest tier, not shared auxiliary effort', String(call.reasoningEffort))
    check(call.temperature === undefined && call.maxTokens === undefined && call.stop === undefined,
      'auxiliary recap never inherits primary temperature/maxTokens/stop', JSON.stringify(call))
    check(call.system === 'MAIN SYSTEM PROMPT' && call.sessionId === 'session-1', 'auxiliary recap borrows primary system and sessionId', JSON.stringify(call))
    check(fixture.prepareCounter.count === 1, 'auxiliary recap prepares an independent call', String(fixture.prepareCounter.count))
    assert.ok(call.messageSources.some(source => (source as { kind?: string }).kind === 'dsh-tui-recap'))
  } finally {
    await fixture.dispose()
  }
})

// ── 3. Automatic candidate probe, listModels fallback, all-unavailable fallback ─
await scenario('0.4+ auxiliary automatic probe + fallbacks', async () => {
  const fixture = createFixture({
    auxiliary: {
      model: 'automatic',
      candidates: [
        { provider: 'deepseek-account', model: 'deepseek-flash' },
        { provider: 'deepseek-account', model: 'deepseek-pro' },
      ],
    },
  })
  try {
    // First candidate unavailable through the catalog: probe moves to candidate 2.
    fixture.adapter.unavailable.add('deepseek-account/deepseek-flash')
    {
      const { calls } = await fixture.recap()
      const call = calls[0]!
      check(call.provider === 'deepseek-account' && call.model === 'deepseek-pro',
        'automatic probes candidates in order and picks the first available', JSON.stringify(call))
      check(call.reasoningEffort === 'low' && call.temperature === undefined && call.maxTokens === undefined && call.stop === undefined,
        'automatic recap uses the chosen target lowest tier and isolated sampling', JSON.stringify(call))
    }

    // Restricted host: isModelInCatalog throws, listModels still finds the model.
    const throwingProbe = {
      stream: fixture.llm.stream.bind(fixture.llm),
      listModels: fixture.llm.listModels.bind(fixture.llm),
      isModelInCatalog: async () => { throw new Error('catalog probe restricted') },
      resolveModelInfo: fixture.llm.resolveModelInfo.bind(fixture.llm),
      prepareCall: fixture.llm.prepareCall.bind(fixture.llm),
    }
    fixture.setHostLlm(throwingProbe)
    fixture.adapter.unavailable.delete('deepseek-account/deepseek-flash')
    {
      const { calls } = await fixture.recap()
      const call = calls[0]!
      check(call.provider === 'deepseek-account' && call.model === 'deepseek-flash',
        'restricted catalog probe falls back to listModels', JSON.stringify(call))
    }

    // All candidates unavailable: 0.4+ falls back to the primary route, still
    // prepared independently with the recap effort policy.
    fixture.setHostLlm(fixture.wrappedLlm)
    fixture.adapter.unavailable.add('deepseek-account/deepseek-flash')
    fixture.adapter.unavailable.add('deepseek-account/deepseek-pro')
    {
      const { calls } = await fixture.recap()
      const call = calls[0]!
      check(call.provider === 'deepseek-official' && call.model === 'deepseek-flash',
        'all automatic candidates unavailable falls back to primary', JSON.stringify(call))
      check(call.reasoningEffort === 'low' && call.temperature === undefined && call.maxTokens === undefined && call.stop === undefined,
        'primary fallback on 0.4+ remains isolated and applies lowest tier', JSON.stringify(call))
    }
  } finally {
    await fixture.dispose()
  }
})

// ── 4. Explicit provider/model, explicit effort, invalid effort, hot reload ─
await scenario('explicit fixed route / effort validation / hot reload', async () => {
  const fixture = createFixture({
    auxiliary: {
      model: { provider: 'deepseek-account', model: 'deepseek-pro' },
      candidates: [],
    },
  })
  try {
    await fixture.setRecap({ model: 'custom-provider/custom-model' })
    {
      const { calls } = await fixture.recap()
      const call = calls[0]!
      check(call.provider === 'custom-provider' && call.model === 'custom-model',
        'explicit provider/model routes to the selected model', JSON.stringify(call))
      check(call.reasoningEffort === 'low', 'unset recap effort uses the fixed route lowest tier', String(call.reasoningEffort))
      check(call.temperature === undefined && call.maxTokens === undefined && call.stop === undefined,
        'explicit fixed route drops primary sampling controls', JSON.stringify(call))
      check(call.system === 'MAIN SYSTEM PROMPT' && call.sessionId === 'session-1', 'fixed route borrows system and sessionId', JSON.stringify(call))
    }
    await fixture.setRecap({ model: 'custom-provider/custom-model', reasoningEffort: 'high' })
    {
      const { calls } = await fixture.recap()
      const call = calls[0]!
      check(call.reasoningEffort === 'high', 'explicit recap effort overrides the lowest default', String(call.reasoningEffort))
    }
    const beforeInvalid = fixture.adapter.calls.length
    await fixture.setRecap({ model: 'custom-provider/custom-model', reasoningEffort: 'ultra' })
    {
      const { outcome, calls } = await fixture.recap()
      check(outcome.summary === null && typeof outcome.error === 'string' && outcome.error.includes('ultra'),
        'unsupported explicit effort is rejected before dispatch', JSON.stringify(outcome))
      check(calls.length === 0 && fixture.adapter.calls.length === beforeInvalid,
        'invalid effort never reaches the model stream')
    }
    // Hot reload: switch recap.model back to unset; follows the shared auxiliary
    // model because the auxiliary namespace exists.
    await fixture.setRecap({})
    {
      const { calls } = await fixture.recap()
      const call = calls[0]!
      check(call.provider === 'deepseek-account' && call.model === 'deepseek-pro',
        'settings writes apply to the next recap call without restart', JSON.stringify(call))
    }
    // Malformed recap.model falls back to the effective default and logs debug.
    await fixture.setRecap({ model: 'not-a-route' })
    {
      const { calls } = await fixture.recap()
      const call = calls[0]!
      check(call.provider === 'deepseek-account' && call.model === 'deepseek-pro',
        'malformed recap.model falls back to the effective default route', JSON.stringify(call))
    }
  } finally {
    await fixture.dispose()
  }
})

// ── 5. Explicit primary on 0.4+ isolates and honors recap effort ────────────
await scenario('0.4+ explicit primary', async () => {
  const fixture = createFixture({ auxiliary: { model: 'automatic', candidates: [] } })
  try {
    await fixture.setRecap({ model: 'primary' })
    {
      const { outcome, calls } = await fixture.recap()
      check(outcome.summary === 'fixture summary', 'explicit primary recap returns a summary')
      const call = calls[0]!
      check(call.provider === 'deepseek-official' && call.model === 'deepseek-flash', 'explicit primary stays on the primary model', JSON.stringify(call))
      check(call.reasoningEffort === 'low', '0.4+ primary recap defaults to the lowest tier', String(call.reasoningEffort))
      check(call.temperature === undefined && call.maxTokens === undefined && call.stop === undefined,
        '0.4+ primary recap does not inherit main sampling controls', JSON.stringify(call))
      check(fixture.prepareCounter.count === 1, '0.4+ primary recap prepares an independent call', String(fixture.prepareCounter.count))
    }
    await fixture.setRecap({ model: 'primary', reasoningEffort: 'max' })
    {
      const { calls } = await fixture.recap()
      check(calls[0]?.reasoningEffort === 'max', 'explicit recap effort applies on the primary route', JSON.stringify(calls[0]))
    }
    // Old ≤0.3.0 hosts ignore an explicit auxiliary preference: no namespace
    // means primary stays legacy when no recap effort is set.
  } finally {
    await fixture.dispose()
  }
})

// ── 6. Old host without prepareCall: minimal independent fields ─────────────
await scenario('old host without prepareCall', async () => {
  const fixture = createFixture({
    oldHost: true,
    auxiliary: {
      model: { provider: 'deepseek-account', model: 'deepseek-pro' },
      candidates: [],
    },
  })
  try {
    fixture.adapter.unavailable.clear()
    {
      const { outcome, calls } = await fixture.recap()
      assert.deepEqual(outcome, { summary: 'fixture summary', title: 'Fixture title' })
      const call = calls[0]!
      check(call.provider === 'deepseek-account' && call.model === 'deepseek-pro',
        'old host auxiliary route resolves through resolveModelInfo', JSON.stringify(call))
      check(call.reasoningEffort === 'low', 'old host selects the target lowest tier', String(call.reasoningEffort))
      check(call.temperature === undefined && call.maxTokens === undefined && call.stop === undefined,
        'old host independent call builds minimal fields without primary sampling', JSON.stringify(call))
      check(call.system === 'MAIN SYSTEM PROMPT' && call.sessionId === 'session-1',
        'old host independent call still borrows system and sessionId', JSON.stringify(call))
    }
    // Old host explicit invalid effort is rejected by resolveModelInfo validation.
    await fixture.setRecap({ model: 'custom-provider/custom-model', reasoningEffort: 'ultra' })
    {
      const { outcome, calls } = await fixture.recap()
      check(outcome.summary === null && typeof outcome.error === 'string' && outcome.error.includes('ultra'),
        'old host rejects an unsupported explicit effort', JSON.stringify(outcome))
      check(calls.length === 0, 'old host invalid effort never reaches stream')
    }
    // Old host with neither prepareCall nor resolveModelInfo: minimal fields
    // (no explicit effort because metadata is unavailable; no primary
    // sampling controls).
    fixture.setHostLlm({
      stream: fixture.llm.stream.bind(fixture.llm),
      listModels: fixture.llm.listModels.bind(fixture.llm),
      isModelInCatalog: fixture.llm.isModelInCatalog.bind(fixture.llm),
      resolveModelInfo: undefined,
      prepareCall: undefined,
    })
    await fixture.setRecap({})
    {
      const { calls } = await fixture.recap()
      const call = calls[0]!
      check(call.provider === 'deepseek-account' && call.model === 'deepseek-pro' && call.reasoningEffort === undefined
        && call.temperature === undefined && call.maxTokens === undefined && call.stop === undefined,
      'old host without metadata builds the minimal route-only request', JSON.stringify(call))
    }
    // Old host primary with no explicit effort keeps the legacy path (no
    // prepareCall available, main sampling controls preserved as before).
    const noAux = createFixture({ oldHost: true })
    try {
      const { calls } = await noAux.recap()
      const call = calls[0]!
      check(call.provider === 'deepseek-official' && call.model === 'deepseek-flash'
        && call.reasoningEffort === 'max' && call.temperature === 0.7 && call.maxTokens === 1234,
      'old host ≤0.3.0 primary without explicit effort keeps the legacy config', JSON.stringify(call))
    } finally {
      await noAux.dispose()
    }
  } finally {
    await fixture.dispose()
  }
})

// ── 6b. ≤0.3.0 ignores an explicit auxiliary preference and keeps legacy ────
await scenario('≤0.3.0 explicit auxiliary preference falls back to legacy primary', async () => {
  const fixture = createFixture()
  try {
    await fixture.setRecap({ model: 'auxiliary' })
    const { calls } = await fixture.recap()
    const call = calls[0]!
    check(call.provider === 'deepseek-official' && call.model === 'deepseek-flash'
      && call.reasoningEffort === 'max' && call.temperature === 0.7 && call.maxTokens === 1234
      && JSON.stringify(call.stop) === JSON.stringify(['STOP']),
    '≤0.3.0 auxiliary preference falls back to the unchanged legacy primary path', JSON.stringify(call))
  } finally {
    await fixture.dispose()
  }
})

// ── 7. resolveRecapModel direct contract checks ─────────────────────────────
await scenario('resolveRecapModel direct contract', async () => {
  const fixture = createFixture({ auxiliary: { model: 'automatic', candidates: [] } })
  try {
    const resolved = await resolveRecapModel(
      fixture.ctx as never,
      fixture.tuiSettings as never,
      'dsh-tui',
      { provider: 'deepseek-official', model: 'deepseek-flash' },
    )
    check(resolved.route.provider === 'deepseek-official' && resolved.route.model === 'deepseek-flash'
      && resolved.source === 'primary' && resolved.legacy === false && resolved.call !== undefined,
    'resolveRecapModel exposes route, source, legacy flag and prepared call', JSON.stringify({ route: resolved.route, source: resolved.source, legacy: resolved.legacy }))
  } finally {
    await fixture.dispose()
  }
})

// ── 8. Both Chat entry points (autoRecapOnOpen + manual /recap) ─────────────
await scenario('Chat autoRecapOnOpen and manual /recap entry points', async () => {
  setLang('zh')
  const COLS = 100
  const ROWS = 30
  const questionStore = { subscribe: () => () => {}, getSnapshot: () => null, answerCurrent: () => {} }
  const approvalStore = { subscribe: () => () => {}, getSnapshot: () => null }

  async function runEntry(options: { auto: boolean }) {
    const fixture = createFixture({ auxiliary: { model: 'automatic', candidates: [] } })
    await fixture.setRecap({ model: 'primary' })
    const listeners = new Set<() => void>()
    let nextRowId = 3
    const channel = {
      version: 0,
      rows: [
        { id: 1, kind: 'user', text: '检查这个问题' },
        { id: 2, kind: 'assistant', text: '已经检查。' },
      ],
      status: 'idle',
      sessionTitle: '我的会话',
      sessionColor: '',
      autoRecapOnOpen: options.auto,
      agentId: 'probe',
      model: 'deepseek-flash',
      provider: 'deepseek-official',
      tokens: { input: 20, output: 10 },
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
      commandList: [],
      commandCompletions() { return [] },
      contextSegments: { system: 0, prompt: 0, assistant: 0, thinking: 0, tools: 0 },
      mode: { id: 'default', plan: false, sandbox: 'workspace-write', approval: 'ask' },
      modeIndex: 0,
      subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
      notify() {},
      pushLocal() {},
      renameSession() {},
      recapRecent: fixture.metadata.recapRecent,
      emit() { channel.version += 1; for (const listener of [...listeners]) listener() },
      submit(text: string) { channel.rows.push({ id: nextRowId++, kind: 'user', text }); channel.emit() },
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
    }
    const term = new XTerm({ cols: COLS, rows: ROWS, scrollback: 0, allowProposedApi: true })
    class FakeStdout extends Writable {
      columns = COLS
      rows = ROWS
      isTTY = true
      _write(chunk: unknown, _encoding: BufferEncoding, callback: () => void) { term.write(String(chunk), callback) }
    }
    class FakeStderr extends Writable { isTTY = true; _write(_c: unknown, _e: BufferEncoding, cb: () => void) { cb() } }
    class FakeStdin extends PassThrough { isTTY = true; setRawMode() { return this } ref() { return this } unref() { return this } }
    const stdin = new FakeStdin()
    const instance = await render(
      React.createElement(
        AlternateScreen,
        null,
        React.createElement(Chat, {
          fullscreen: true,
          channel: channel as never,
          questionStore: questionStore as never,
          approvalStore: approvalStore as never,
        }),
      ),
      { stdout: new FakeStdout() as never, stderr: new FakeStderr() as never, stdin: stdin as never, exitOnCtrlC: false, patchConsole: false },
    )
    const screen = (): string => viewportLines(term, ROWS).join('\n')
    try {
      if (!options.auto) {
        await settle(() => screen().includes('检查这个问题'))
        stdin.write('/recap')
        await settle(() => screen().includes('/recap'))
        stdin.write('\r')
      }
      const ok = await settled(() => fixture.adapter.calls.length >= 1 && screen().includes('fixture summary'), { timeoutMs: 8000 })
      check(ok, `${options.auto ? 'autoRecapOnOpen' : 'manual /recap'} drives recapRecent`, screen())
      const call = fixture.adapter.calls[0]
      check(call?.provider === 'deepseek-official' && call.model === 'deepseek-flash'
        && call.reasoningEffort === 'low' && call.temperature === undefined && call.maxTokens === undefined && call.stop === undefined,
      `${options.auto ? 'autoRecapOnOpen' : 'manual /recap'} uses the resolved recap model with isolated sampling`, JSON.stringify(call))
    } finally {
      await instance.unmount()
      term.dispose()
      await fixture.dispose()
    }
  }

  await runEntry({ auto: true })
  await runEntry({ auto: false })
})

if (failures > 0) process.exit(1)
console.log('\nverify-recap-model: all assertions passed')
