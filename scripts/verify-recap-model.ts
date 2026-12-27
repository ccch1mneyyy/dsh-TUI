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
  { default: Loader },
  { default: DshSettings },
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
  { createAuxiliaryModels },
] = await Promise.all([
  import('node:assert/strict'),
  import('node:stream'),
  import('react'),
  import('@xterm/headless'),
  import('@deepseek-ai/cordis'),
  import('@deepseek-ai/dsh-llm'),
  import('@deepseek-ai/schemastery'),
  import('@deepseek-ai/cordis-plugin-loader'),
  import('@deepseek-ai/dsh-settings'),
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
  import('../src/dsh-adapter/channel/auxiliary-models.js'),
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
  readonly failProviders = new Set<string>()
  readonly summaryText: string

  constructor(options: { summaryText?: string }) {
    super()
    this.summaryText = options.summaryText ?? '{"summary":"fixture summary","title":"Fixture title"}'
  }

  override providerInfo(provider: string) {
    return { id: provider, name: provider }
  }

  override async listModels(provider: string) {
    if (this.failProviders.has(provider)) throw new Error(`fixture catalog failed for ${provider}`)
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
  /** Explicit deployment `Config.recap` fallback (cordis.yml / --config). */
  readonly configRecap?: { model?: string; reasoningEffort?: string } | undefined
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
  const auxiliaryEnabled = options.auxiliary !== undefined
  const auxiliaryCandidates = Array.isArray(options.auxiliary?.candidates)
    ? options.auxiliary.candidates
      .filter((candidate): candidate is { provider: string; model: string } =>
        typeof candidate === 'object' && candidate !== null
        && typeof (candidate as { provider?: unknown }).provider === 'string'
        && typeof (candidate as { model?: unknown }).model === 'string')
      .map(candidate => ({ provider: candidate.provider, model: candidate.model }))
    : []
  // Real SettingsForms.describe() runs volatileForm(schema) then projectForm:
  // AuxiliaryModel.Config marks only model/reasoningEffort volatile, so
  // `candidates` never appears in the projected value.
  const projectedAuxiliaryValue = (value: Record<string, unknown>): Record<string, unknown> => {
    const projected: Record<string, unknown> = { model: value.model ?? 'automatic' }
    if (typeof value.reasoningEffort === 'string') projected.reasoningEffort = value.reasoningEffort
    return projected
  }
  const hostDelegate = {
    describe: () => (auxiliaryEnabled ? [{
      ns: 'auxiliary-model',
      revision: auxiliaryDoc.revision,
      applies: 'live' as const,
      value: projectedAuxiliaryValue(structuredClone(auxiliaryDoc.value)),
      user: {},
    }] : []),
    mutate: async () => undefined,
  }
  const auxiliaryService = auxiliaryEnabled
    ? {
        previewAutomatic(catalog: ReadonlyMap<string, readonly { id: string }[] | null>) {
          for (const candidate of auxiliaryCandidates) {
            const listing = catalog.get(candidate.provider)
            if (listing === null) return null
            if (listing?.some(item => item.id === candidate.model)) return candidate
          }
          return 'primary' as const
        },
      }
    : undefined
  const settingsFile = join(dir, 'tui-settings.json')
  const tuiSettings = createTuiSettingsService({
    ns: 'dsh-tui',
    file: settingsFile,
    profile: 'dsh-tui',
    keys: EDITABLE_CONFIG_KEYS as readonly string[],
    delegate: () => hostDelegate,
    ...(options.configRecap === undefined ? {} : { fallback: { recap: options.configRecap } }),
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
    listProviders: llm.listProviders.bind(llm),
    listModels: llm.listModels.bind(llm),
    resolveModelInfo: llm.resolveModelInfo.bind(llm),
    prepareCall: llm.prepareCall.bind(llm),
  }
  let hostLlm: Record<string, unknown> = options.oldHost ? { ...wrappedLlm, prepareCall: undefined } : wrappedLlm

  const ctx = {
    get(name: string) {
      if (name === 'llm') return hostLlm
      if (name === 'auxiliaryModel') return auxiliaryService
      if (name === 'settings') return tuiSettings
      return undefined
    },
    on: () => () => undefined,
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
  let generation = 1
  let activeAgent = { id: 'agent-1', session }
  const owner = createChannelOwner()
  const binding = {
    get agent() { return activeAgent },
    capture: () => ({ agent: activeAgent, generation }),
    isCurrent: (capture: { agent: unknown; generation: number }) =>
      owner.current() && capture.agent === activeAgent && capture.generation === generation,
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
    skillViewOptions: () => ({ scope: activeAgent as never, cwd: '/repo' }),
  })
  function switchAgent() {
    generation += 1
    activeAgent = { id: `agent-${generation}`, session: { ...session, id: `session-${generation}` } }
    return activeAgent
  }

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
    auxiliaryService,
    auxiliaryCandidates,
    settingsNamespaces: () => tuiSettings.describe(),
    setHostLlm(next: Record<string, unknown>) { hostLlm = next },
    switchAgent,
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

/**
 * Read the shared automatic option label through the real auxiliary-models
 * controller, so runtime and UI parity is checked end to end.
 */
async function uiAutomaticLabel(fixture: ReturnType<typeof createFixture>): Promise<string | undefined> {
  const controller = createAuxiliaryModels({
    ctx: fixture.ctx as never,
    settingsNamespace: 'dsh-tui',
    namespaces: () => fixture.settingsNamespaces() as never,
    primaryRoute: () => ({ provider: fixture.headerConfig.provider, model: fixture.headerConfig.model }),
    onChange: () => undefined,
  })
  const labelOf = (): string | undefined => controller.sections()
    .find(section => section.ns === 'auxiliary-model')
    ?.fields[0]?.options?.find(option => option.value === 'automatic')?.descriptions?.zh
  try {
    let label: string | undefined
    await settled(() => {
      label = labelOf()
      return label !== undefined && label !== '自动'
    }, { timeoutMs: 5000 })
    return label ?? labelOf()
  } finally {
    controller.dispose()
  }
}

/**
 * Prove against the real installed `@deepseek-ai/dsh-settings@0.4.0-rc.1`
 * `SettingsForms` that an AuxiliaryModel-shaped Config projects only its
 * volatile fields: `candidates` is absent from describe().value.
 */
async function realVolatileProjectionProbe(): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'verify-recap-projection-'))
  const root = new Context()
  try {
    await root.plugin(Loader)
    root.provide('profileContext', { home })
    root.provide('configEditor', {
      entries: () => [...root.loader.entries()],
      configuration: () => [...root.loader.entries()].map(entry => ({
        entry,
        inherited: {},
        override: entry.options.config ?? {},
      })),
      async edit(entry, change) {
        await root.loader.update(entry.options.id, { config: change(entry.options.config ?? {}, {}) })
        await root.loader.await()
      },
    })
    await root.plugin(DshSettings)
    const exact = Schema.object({
      provider: Schema.string().min(1).required(),
      model: Schema.string().min(1).required(),
    })
    // Mirrors @deepseek-ai/dsh-auxiliary-model/src/index.ts Config: only
    // model/reasoningEffort are volatile; candidates stays a plain field.
    const AuxiliaryShapedConfig = Schema.object({
      model: Schema.union(['automatic', exact]).default('automatic').volatile(),
      reasoningEffort: Schema.string().min(1).volatile(),
      candidates: Schema.array(exact).default([{ provider: 'deepseek-account', model: 'deepseek-flash' }]),
    })
    root.loader.builtins.auxiliaryFixture = { Config: AuxiliaryShapedConfig, apply() {} }
    await root.loader.create({
      id: 'auxiliary-model',
      name: 'cordis:auxiliaryFixture',
      config: { model: { provider: 'deepseek-account', model: 'deepseek-pro' } },
    })
    await root.loader.await()
    const view = root.settings.describe({ redactSecrets: true }).find(row => row.ns === 'auxiliary-model')
    const value = view?.value as Record<string, unknown> | undefined
    check(view !== undefined && value !== undefined, 'real 0.4.0-rc.1 SettingsForms exposes the auxiliary-shaped namespace')
    check(JSON.stringify(value?.model) === JSON.stringify({ provider: 'deepseek-account', model: 'deepseek-pro' }),
      'real projection keeps the volatile model route', JSON.stringify(value?.model))
    check(value !== undefined && !('candidates' in value),
      'real projection omits non-volatile candidates from describe().value', JSON.stringify(value))
    check(value !== undefined && Object.keys(value).every(key => key === 'model' || key === 'reasoningEffort'),
      'real projection exposes only volatile fields for auxiliary model config', JSON.stringify(Object.keys(value ?? {})))
  } finally {
    await root.fiber.dispose()
    rmSync(home, { recursive: true, force: true })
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

// ── 3. Automatic resolution through previewAutomatic + UI parity/fallbacks ──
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
    // Projected describe() intentionally has no `candidates`: the runtime must
    // resolve automatic through ctx.auxiliaryModel.previewAutomatic(catalog).
    const projected = fixture.settingsNamespaces().find(row => row.ns === 'auxiliary-model')?.value as Record<string, unknown> | undefined
    assert.ok(projected !== undefined && !('candidates' in projected), 'fixture models real volatile projection without candidates')

    // Candidate 1 available: runtime and the settings page preview agree.
    {
      const { calls } = await fixture.recap()
      const call = calls[0]!
      const uiLabel = await uiAutomaticLabel(fixture)
      check(call.provider === 'deepseek-account' && call.model === 'deepseek-flash',
        'automatic picks the first available candidate through previewAutomatic', JSON.stringify(call))
      check(uiLabel === '自动（deepseek-account/deepseek-flash）',
        'settings page preview matches the automatic candidate-1 route', String(uiLabel))
      check(call.reasoningEffort === 'low' && call.temperature === undefined && call.maxTokens === undefined && call.stop === undefined,
        'automatic recap uses the chosen target lowest tier and isolated sampling', JSON.stringify(call))
    }

    // Candidate 1 unavailable in the listing: candidate 2 wins on both sides.
    fixture.adapter.unavailable.add('deepseek-account/deepseek-flash')
    {
      const { calls } = await fixture.recap()
      const call = calls[0]!
      const uiLabel = await uiAutomaticLabel(fixture)
      check(call.provider === 'deepseek-account' && call.model === 'deepseek-pro',
        'automatic skips an unavailable candidate and picks the next one', JSON.stringify(call))
      check(uiLabel === '自动（deepseek-account/deepseek-pro）',
        'settings page preview matches the candidate-2 fallback', String(uiLabel))
    }

    // Provider listing failure becomes a blocked lookup (`null`): upstream
    // previewAutomatic reports null and the product falls back to primary,
    // matching the settings page's unavailable label.
    fixture.adapter.unavailable.delete('deepseek-account/deepseek-flash')
    fixture.adapter.failProviders.add('deepseek-account')
    {
      const { calls } = await fixture.recap()
      const call = calls[0]!
      const uiLabel = await uiAutomaticLabel(fixture)
      check(call.provider === 'deepseek-official' && call.model === 'deepseek-flash',
        'blocked automatic lookup falls back to the primary route', JSON.stringify(call))
      check(uiLabel === '自动（不可用，回退主模型）',
        'settings page shows the unavailable/primary-fallback state', String(uiLabel))
      check(call.reasoningEffort === 'low' && call.temperature === undefined && call.maxTokens === undefined && call.stop === undefined,
        'blocked lookup fallback remains isolated and applies lowest tier', JSON.stringify(call))
    }
    fixture.adapter.failProviders.delete('deepseek-account')

    // All candidates unavailable: 0.4+ falls back to the primary route, still
    // prepared independently with the recap effort policy.
    fixture.adapter.unavailable.add('deepseek-account/deepseek-flash')
    fixture.adapter.unavailable.add('deepseek-account/deepseek-pro')
    {
      const { calls } = await fixture.recap()
      const call = calls[0]!
      const uiLabel = await uiAutomaticLabel(fixture)
      check(call.provider === 'deepseek-official' && call.model === 'deepseek-flash',
        'all automatic candidates unavailable falls back to primary', JSON.stringify(call))
      check(uiLabel === '自动（主模型）', 'settings page preview reports the primary fallback', String(uiLabel))
      check(call.reasoningEffort === 'low' && call.temperature === undefined && call.maxTokens === undefined && call.stop === undefined,
        'primary fallback on 0.4+ remains isolated and applies lowest tier', JSON.stringify(call))
    }

    // listProviders failure cannot build a catalog: runtime falls back to the
    // primary route instead of throwing.
    fixture.adapter.unavailable.clear()
    fixture.setHostLlm({
      ...fixture.wrappedLlm,
      listProviders: async () => { throw new Error('fixture listProviders failed') },
    })
    {
      const { outcome, calls } = await fixture.recap()
      const call = calls[0]!
      check(outcome.summary === 'fixture summary' && call.provider === 'deepseek-official' && call.model === 'deepseek-flash',
        'listProviders failure falls back to the primary route', JSON.stringify({ outcome, call }))
    }
    fixture.setHostLlm(fixture.wrappedLlm)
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
      listProviders: fixture.llm.listProviders.bind(fixture.llm),
      listModels: fixture.llm.listModels.bind(fixture.llm),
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

// ── 7a. R6: abort interrupts a hung listModels; R8: switched-session error ──
await scenario('abort interrupts hung listModels and switched-session errors are dropped', async () => {
  const fixture = createFixture({
    auxiliary: {
      model: 'automatic',
      candidates: [
        { provider: 'deepseek-account', model: 'deepseek-flash' },
        { provider: 'deepseek-official', model: 'deepseek-flash' },
      ],
    },
  })
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  const withTimeout = async <T,>(promise: Promise<T>, ms: number): Promise<
    | { kind: 'done'; value: T }
    | { kind: 'error'; error: unknown }
    | { kind: 'timeout' }
  > => {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        promise.then(
          value => ({ kind: 'done' as const, value }),
          error => ({ kind: 'error' as const, error }),
        ),
        new Promise<{ kind: 'timeout' }>(resolve => {
          timer = setTimeout(() => resolve({ kind: 'timeout' }), ms)
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }
  try {
    let accountListingStarted = false
    let rejectLate: ((error: Error) => void) | undefined
    const hangingLlm = {
      ...fixture.wrappedLlm,
      listModels: (provider: string) => {
        if (provider === 'deepseek-account') {
          accountListingStarted = true
          return new Promise<never>((_resolve, reject) => { rejectLate = reject })
        }
        return (fixture.wrappedLlm.listModels as (provider: string) => Promise<readonly { id: string }[]>)(provider)
      },
    }
    fixture.setHostLlm(hangingLlm)
    const primaryRoute = { provider: 'deepseek-official', model: 'deepseek-flash' }

    // Direct resolveRecapModel: a provider listing that never settles must not
    // hold cancellation hostage.
    {
      const controller = new AbortController()
      const pending = resolveRecapModel(fixture.ctx as never, fixture.tuiSettings as never, 'dsh-tui', primaryRoute, controller.signal)
      await settled(() => accountListingStarted, { timeoutMs: 3000 })
      check(accountListingStarted, 'hanging provider listModels starts for resolveRecapModel')
      const abortStarted = Date.now()
      controller.abort()
      const result = await withTimeout(pending, 500)
      const elapsed = Date.now() - abortStarted
      check(result.kind === 'error' && elapsed < 500,
        'resolveRecapModel rejects promptly when listModels hangs and the signal aborts',
        `${result.kind} ${elapsed}ms`)
      rejectLate?.(new Error('late direct listing rejection'))
      await new Promise<void>(resolve => setImmediate(resolve))
      await new Promise<void>(resolve => setImmediate(resolve))
    }

    // recapRecent: the public entry point returns { summary: null } promptly
    // on abort instead of waiting for the hung provider.
    {
      accountListingStarted = false
      rejectLate = undefined
      const controller = new AbortController()
      const pending = fixture.metadata.recapRecent({ signal: controller.signal })
      await settled(() => accountListingStarted, { timeoutMs: 3000 })
      check(accountListingStarted, 'hanging provider listModels starts for recapRecent')
      const abortStarted = Date.now()
      controller.abort()
      const result = await withTimeout(pending, 500)
      const elapsed = Date.now() - abortStarted
      check(result.kind === 'done' && result.value.summary === null && !('error' in result.value) && elapsed < 500,
        'recapRecent returns { summary: null } promptly when listModels hangs and the signal aborts',
        `${JSON.stringify(result)} ${elapsed}ms`)
      rejectLate?.(new Error('late recap listing rejection'))
      await new Promise<void>(resolve => setImmediate(resolve))
      await new Promise<void>(resolve => setImmediate(resolve))
    }

    check(unhandled.length === 0, 'aborted catalog probes produce no unhandled rejection',
      JSON.stringify(unhandled.map(reason => reason instanceof Error ? reason.message : String(reason))))

    // R8: a failure from resolveRecapModel after the active session switched
    // must be dropped, not reported as the new session's recap error.
    fixture.setHostLlm(fixture.wrappedLlm)
    await fixture.setRecap({ model: 'primary' })
    const gate = Promise.withResolvers<never>()
    let prepareCalled = false
    fixture.setHostLlm({
      ...fixture.wrappedLlm,
      prepareCall: async () => {
        prepareCalled = true
        return await gate.promise
      },
    })
    const pendingRecap = fixture.metadata.recapRecent()
    await settled(() => prepareCalled, { timeoutMs: 3000 })
    check(prepareCalled, 'R8 recap resolution reaches prepareCall before the session switch')
    fixture.switchAgent()
    gate.reject(new Error('stale session resolve failure'))
    const outcome = await pendingRecap
    check(outcome.summary === null && !('error' in outcome),
      'R8 recapRecent drops a resolve error after the session switched',
      JSON.stringify(outcome))
  } finally {
    process.off('unhandledRejection', onUnhandled)
    await fixture.dispose()
  }
})

// ── 7c. C1: explicit Config.recap fallback with saved-user precedence ────────
await scenario('explicit Config.recap fallback', async () => {
  const fixture = createFixture({
    auxiliary: { model: 'automatic', candidates: [] },
    configRecap: { model: 'custom-provider/custom-model', reasoningEffort: 'high' },
  })
  try {
    const desc = fixture.tuiSettings.describe().find(row => row.ns === 'dsh-tui') as
      | { value?: { recap?: unknown }; user?: { recap?: unknown } }
      | undefined
    check(JSON.stringify(desc?.value?.recap) === JSON.stringify({ model: 'custom-provider/custom-model', reasoningEffort: 'high' }),
      'C1 effective describe value includes explicit Config.recap fallback', JSON.stringify(desc?.value?.recap))
    check(desc?.user?.recap === undefined,
      'C1 saved user layer stays unset under the Config fallback', JSON.stringify(desc?.user))
    {
      const { outcome, calls } = await fixture.recap()
      const call = calls[0]!
      check(outcome.summary === 'fixture summary' && call.provider === 'custom-provider' && call.model === 'custom-model'
        && call.reasoningEffort === 'high',
      'C1 explicit Config.recap drives route and effort without saved preferences',
      JSON.stringify({ outcome, call }))
    }
    // Saved user model overrides Config.model; unset user effort still falls
    // back field-by-field to Config.reasoningEffort.
    await fixture.setRecap({ model: 'primary' })
    {
      const { calls } = await fixture.recap()
      const call = calls[0]!
      check(call.provider === 'deepseek-official' && call.model === 'deepseek-flash' && call.reasoningEffort === 'high',
        'C1 saved model overrides Config model while unset effort keeps Config fallback', JSON.stringify(call))
    }
    // Saved user effort overrides Config.reasoningEffort too.
    await fixture.setRecap({ model: 'primary', reasoningEffort: 'low' })
    {
      const { calls } = await fixture.recap()
      const call = calls[0]!
      check(call.provider === 'deepseek-official' && call.model === 'deepseek-flash' && call.reasoningEffort === 'low',
        'C1 saved effort overrides Config effort', JSON.stringify(call))
    }
  } finally {
    await fixture.dispose()
  }
})

// ── 7b. Real installed 0.4.0-rc.1 settings projection probe ─────────────────
await scenario('real 0.4.0-rc.1 SettingsForms projection probe', async () => {
  await realVolatileProjectionProbe()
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
