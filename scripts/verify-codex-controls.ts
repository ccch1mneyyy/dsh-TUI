/**
 * Codex C2 controls/commands regressions on the real hub + production session.
 * Only the external app-server is scripted. No personal config or network.
 * Run: node --import tsx/esm scripts/verify-codex-controls.ts
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import type { OpenTarget } from '../src/agent/backend.js'
import type { AgentEvent } from '../src/agent/events.js'
import { getLang, setLang } from '../src/i18n.js'
import { memoryCodexChannels, type CodexChannelProfile, type CodexChannels } from '../src/backends/codex/channels.js'
import { memoryCodexPrefs, type CodexPrefs, type CodexPrefsData } from '../src/backends/codex/prefs.js'
import { CLIENT, NOTIFY } from '../src/backends/codex/protocol/index.js'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createItemContext } from '../src/backends/codex/translate/items.js'
import type { SettingsSnapshot } from '../src/backends/codex/translate/live.js'
import { createFakeAppServer, FakeRpcError, NO_REPLY } from './lib/codex-fake-app-server.js'
import { CWD, THREAD, manualClock, threadAnswer } from './lib/codex-session-harness.js'

setLang('en')
// Optional read-only integration target; defaults to this script's own tree.
const runtimeRoot = process.env.CODEX_TEST_SOURCE_ROOT ?? fileURLToPath(new URL('../', import.meta.url))
const sourceUrl = (path: string): string => pathToFileURL(resolve(runtimeRoot, path)).href
const { createCodexHub } = await import(sourceUrl('src/backends/codex/rpc/hub.js')) as typeof import('../src/backends/codex/rpc/hub.js')
const { createCodexControls } = await import(sourceUrl('src/backends/codex/session/controls.js')) as typeof import('../src/backends/codex/session/controls.js')
const { openCodexSession } = await import(sourceUrl('src/backends/codex/session/session.js')) as typeof import('../src/backends/codex/session/session.js')
const { createCodexAuth } = await import(sourceUrl('src/backends/codex/auth/external-tokens.js')) as typeof import('../src/backends/codex/auth/external-tokens.js')
const { codexText } = await import(sourceUrl('src/backends/codex/text.js')) as typeof import('../src/backends/codex/text.js')
const { prepareCodexRuntime } = await import(sourceUrl('src/backends/codex/backend.js')) as typeof import('../src/backends/codex/backend.js')
const { manifest: codexManifest } = await import(sourceUrl('src/backends/codex/manifest.js')) as typeof import('../src/backends/codex/manifest.js')
const runtimeI18n = await import(sourceUrl('src/i18n.js')) as typeof import('../src/i18n.js')
runtimeI18n.setLang('en')
let passed = 0
const failures: string[] = []
function check(name: string, actual: unknown, expected: unknown = true): void {
  try { assert.deepEqual(actual, expected); passed += 1; console.log('PASS', name) }
  catch (error) { failures.push(name); console.error('FAIL', name, error instanceof Error ? error.message : String(error)) }
}
type Rec = Record<string, unknown>
const object = (value: unknown): Rec => typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Rec : {}
const model = (slug: string, effort: string[] = ['low', 'high'], defaultEffort = 'low'): Rec => ({ id: 'catalog-' + slug, model: slug, displayName: 'Model ' + slug, defaultReasoningEffort: defaultEffort, supportedReasoningEfforts: effort.map(reasoningEffort => ({ reasoningEffort })), hidden: false })
// 固定窗:探针 fake pipe notification delivery; no wall-clock performance assertions.
const settle = (): Promise<void> => new Promise(resolve => { setTimeout(resolve, 0) })

async function fixture(options: { answer?: Rec; channel?: boolean; initialize?: Rec; target?: OpenTarget; prefs?: CodexPrefsData; sandboxAvailable?: boolean; configure?(fake: ReturnType<typeof createFakeAppServer>): void } = {}) {
  const fake = createFakeAppServer({ initialize: options.initialize })
  const clock = manualClock()
  const prefs = memoryCodexPrefs(options.prefs ?? {})
  const events: AgentEvent[] = []
  const debug: string[] = []
  const hub = createCodexHub({ executable: '/fake/codex', args: ['app-server'], env: {}, cwd: CWD }, { transportFactory: fake.transportFactory, clock, debug: line => debug.push(line) })
  await hub.ready
  fake.on(CLIENT.threadStart, () => options.answer ?? threadAnswer())
  fake.on(CLIENT.threadResume, () => options.answer ?? threadAnswer())
  fake.on(CLIENT.threadUnsubscribe, () => ({}))
  fake.on(CLIENT.collaborationModeList, () => ({ data: [{ mode: 'default' }, { mode: 'plan' }] }))
  fake.on(CLIENT.modelList, () => ({ data: [model('gpt-5.6-terra'), model('limited', ['medium'], 'medium')], nextCursor: null }))
  fake.on(CLIENT.threadSettingsUpdate, () => ({}))
  fake.on(CLIENT.turnInterrupt, () => ({}))
  let turn = 0
  fake.on(CLIENT.turnStart, () => ({ turn: { id: 'turn-' + ++turn, status: 'inProgress', items: [] } }))
  options.configure?.(fake)
  const auth = options.channel === true ? createCodexAuth({ hub, cwd: CWD, channel: { name: 'Relay', baseUrl: 'https://relay.invalid' }, externalAllowed: false, clock }) : undefined
  let session: Awaited<ReturnType<typeof openCodexSession>>
  try {
    await auth?.start()
    session = await openCodexSession({ hub, release: hub.retain(), target: options.target ?? { kind: 'create', cwd: CWD }, cwd: CWD, prefs, executable: { path: '/fake/codex', source: 'env', version: '0.160.1' }, host: { debug: line => debug.push(line), locale: getLang, sandboxAvailable: options.sandboxAvailable }, clock, ...(auth === undefined ? {} : { auth }) })
  } catch (error) { await hub.close(); throw error }
  session.subscribe(batch => events.push(...batch))
  await settle()
  const sent = (method: string): Rec[] => fake.requests.filter(request => request.method === method).map(request => request.params)
  const last = (method: string): Rec => sent(method).at(-1) ?? {}
  const notify = async (method: string, params: Rec = {}): Promise<void> => { fake.notify(method, { threadId: THREAD, ...params }); await settle() }
  const submit = (text: string, id = text) => session.submit({ text, clientMessageId: id }, 'followup')
  const complete = (id: string) => notify(NOTIFY.turnCompleted, { turn: { id, status: 'completed', items: [], error: null } })
  return { fake, hub, prefs, events, debug, session, clock, sent, last, notify, submit, complete, close: async () => { await session.dispose(); await hub.close() } }
}
async function scenario(name: string, run: () => Promise<void>): Promise<void> {
  console.log('\n' + name)
  try { await run() } catch (error) { failures.push(name); console.error('FAIL', name, error) }
}

let channelFixtureId = 0
async function channelFixture(channels: CodexChannels, prefs: CodexPrefs, options: { readonly resume?: boolean; readonly initialize?: Rec; readonly env?: NodeJS.ProcessEnv; duringPrepare?(): void } = {}) {
  const fake = createFakeAppServer({ initialize: options.initialize })
  const clock = manualClock()
  const target = options.resume ? { kind: 'resume' as const, sessionId: THREAD, cwd: CWD } : { kind: 'create' as const, cwd: CWD }
  const host = { cwd: CWD, debug: () => {}, warn: () => {}, locale: getLang }
  fake.on(CLIENT.configRead, () => ({ config: { model_provider: 'relay' } }))
  fake.on(CLIENT.accountRead, () => ({ account: null, requiresOpenaiAuth: false }))
  const answer = (params: Rec): Rec => threadAnswer({ model: params.model ?? 'native-model', initialTurnsPage: { data: [], nextCursor: null } })
  fake.on(CLIENT.threadStart, answer)
  fake.on(CLIENT.threadResume, answer)
  fake.on(CLIENT.threadUnsubscribe, () => ({}))
  fake.on(CLIENT.modelList, () => ({ data: [], nextCursor: null }))
  fake.on(CLIENT.threadSettingsUpdate, () => ({}))
  const preparing = prepareCodexRuntime(target, host, {
    channels, env: options.env ?? {}, executable: { path: '/fake/channel-models-' + ++channelFixtureId, source: 'env', version: '0.177.4' },
    hubDeps: { transportFactory: fake.transportFactory, clock },
  })
  options.duringPrepare?.()
  const runtime = await preparing
  let session: Awaited<ReturnType<typeof openCodexSession>>
  try { session = await openCodexSession({ ...runtime, target, prefs, host, clock }) }
  catch (error) { await runtime.hub.close(); throw error }
  const last = (method: string): Rec => fake.requests.filter(request => request.method === method).at(-1)?.params ?? {}
  return { fake, clock, runtime, session, last, close: async () => { await session.dispose(); await runtime.hub.close() } }
}

const channelProfiles = (): readonly CodexChannelProfile[] => [
  { id: 'a', name: 'Channel A', baseUrl: 'http://localhost:18801/v1', models: { alias: 'served-a', 'served-a': 'other-a' } },
  { id: 'b', name: 'Channel B', baseUrl: 'http://localhost:18802/v1', models: { alias: 'served-b' } },
]

await scenario('remembered channel aliases resolve on create and explicit resume', async () => {
  const store = memoryCodexChannels({ active: 'a', channels: channelProfiles() })
  const prefs = memoryCodexPrefs()
  const first = await channelFixture(store, prefs)
  try {
    check('channel without a remembered model keeps native default selection', Object.hasOwn(first.last(CLIENT.threadStart), 'model'), false)
    await first.session.capabilities.models!.set({ model: 'alias' })
    check('channel selection sends actual model and persists alias', [first.last(CLIENT.threadSettingsUpdate).model, prefs.read().model], ['served-a', 'alias'])
    check('channel selection displays the resolved model without remapping', [first.session.capabilities.models!.current()?.model, first.session.capabilities.models!.display?.()], ['served-a', 'served-a'])
  } finally { await first.close() }
  for (const resume of [false, true]) {
    const reopened = await channelFixture(store, prefs, { resume })
    try {
      check('remembered alias translated once on ' + (resume ? 'resume' : 'create'), reopened.last(resume ? CLIENT.threadResume : CLIENT.threadStart).model, 'served-a')
      check('reopened model display agrees with the actual model ' + resume, [reopened.session.capabilities.models!.current()?.model, reopened.session.capabilities.models!.display?.()], ['served-a', 'served-a'])
      check('opening leaves the remembered alias intact ' + resume, prefs.read().model, 'alias')
    } finally { await reopened.close() }
  }
  for (const value of ['unmapped-model', 'served-b']) {
    const direct = await channelFixture(store, memoryCodexPrefs({ model: value }))
    try { check('unmapped model remains unchanged: ' + value, direct.last(CLIENT.threadStart).model, value) }
    finally { await direct.close() }
  }
  const native = await channelFixture(memoryCodexChannels(), memoryCodexPrefs({ model: 'alias' }))
  try { check('native session does not borrow a channel mapping', native.last(CLIENT.threadStart).model, 'alias') }
  finally { await native.close() }
})

await scenario('channel models stay with the route captured before initialization', async () => {
  const store = memoryCodexChannels({ active: 'a', channels: channelProfiles() })
  const prefs = memoryCodexPrefs({ model: 'alias' })
  const first = await channelFixture(store, prefs, { duringPrepare: () => store.setActive('b') })
  try {
    check('initialization keeps the A endpoint', first.fake.spawns[0]!.args.some(arg => arg.endsWith('.base_url="http://localhost:18801/v1"')))
    check('initialization keeps the A model', first.last(CLIENT.threadStart).model, 'served-a')
    check('old session lists its own captured aliases', (await first.session.capabilities.models!.list()).find(row => row.id === 'alias')?.label, 'served-a')
    await first.session.capabilities.models!.set({ model: 'alias' })
    check('old session sends its own actual model after a global switch', first.last(CLIENT.threadSettingsUpdate).model, 'served-a')
    first.fake.crash()
    await settle()
    first.clock.advance(1000)
    await first.fake.waitForRequest(CLIENT.threadResume)
    check('reconnect uses the resolved actual model without remapping', first.last(CLIENT.threadResume).model, 'served-a')
    const next = await channelFixture(store, prefs)
    try {
      check('new session uses the new endpoint', next.fake.spawns[0]!.args.some(arg => arg.endsWith('.base_url="http://localhost:18802/v1"')))
      check('new session resolves the remembered alias in the new channel', next.last(CLIENT.threadStart).model, 'served-b')
    } finally { await next.close() }
  } finally { await first.close() }
})

await scenario('models pagination/cache/mapping + effort defaults', async () => {
  const f = await fixture({ configure: fake => fake.on(CLIENT.modelList, params => params.cursor === undefined
    ? { data: [model('gpt-5.6-terra'), { ...model('hidden'), hidden: true }], nextCursor: 'page-2' }
    : { data: [model('limited', ['medium'], 'medium')], nextCursor: null }) })
  try {
    const c = f.session.capabilities
    check('all visible model pages, model slug not opaque id', (await c.models!.list()).map(row => row.id), ['gpt-5.6-terra', 'limited'])
    await c.models!.list()
    check('hub catalog cached', f.sent(CLIENT.modelList).length, 2)
    const settings: SettingsSnapshot = { model: 'gpt-5.6-terra', effort: 'high', modeId: 'auto', permissionMode: 'auto' }
    const controls = createCodexControls({ hub: f.hub, prefs: f.prefs, ctx: createItemContext({ cwd: CWD, model: settings.model, debug: () => {} }), settings, cwd: CWD, threadId: () => THREAD, busy: () => false, emit: () => {}, submitText: async () => {}, debug: () => {}, mappedModels: () => [{ id: 'alias', label: 'mapped limited' }], actualModel: id => id === 'alias' ? 'limited' : id })
    check('mapped alias added without extra request', (await controls.capabilities.models!.list()).some(row => row.id === 'alias'))
    const preview = controls.capabilities.effort!.forModel!({ model: 'alias' })
    check('effort preview follows candidate mapping', preview.levels.map(level => level.id), ['medium'])
    check('effort preview carries candidate default', preview.defaultEffort, 'medium')
    check('unknown candidate never borrows the live model tiers', controls.capabilities.effort!.forModel!({ model: 'unknown' }).levels, [])
    check('preview leaves model, effort and settings RPC untouched', [settings.model, settings.effort, f.sent(CLIENT.threadSettingsUpdate).length], ['gpt-5.6-terra', 'high', 0])
    f.prefs.write({ effort: 'high' })
    await controls.capabilities.models!.set({ model: 'alias' })
    check('mapping wire actual slug', f.last(CLIENT.threadSettingsUpdate).model, 'limited')
    check('model switch normalizes unsupported effort', settings.effort, 'medium')
    check('mapping persists user-facing id', f.prefs.read().model, 'alias')
    check('incompatible effort preference normalized', f.prefs.read().effort, 'medium')
    await c.effort!.set(null)
    check('effort default resolves catalog default', c.effort!.current(), 'low')
    check('effort default preference cleared by null patch', Object.hasOwn(f.prefs.read(), 'effort'), false)
    let rejected = false
    try { await c.effort!.set('unknown') } catch { rejected = true }
    check('effort rejects unsupported level', rejected)
    f.fake.notify(NOTIFY.accountUpdated, {})
    await settle()
    await c.models!.list()
    check('account notification invalidates hub cache', f.sent(CLIENT.modelList).length, 4)
  } finally { await f.close() }
})

await scenario('pending overrides preserve instructions and are acknowledged', async () => {
  const f = await fixture({ answer: threadAnswer({ collaborationMode: { mode: 'default', settings: { model: 'gpt-5.6-terra', reasoning_effort: 'low', developer_instructions: 'Keep my developer rules.' } } }) })
  try {
    const c = f.session.capabilities
    await c.models!.set({ model: 'limited' })
    check('ordinary model change does not replace collaboration instructions', Object.hasOwn(f.last(CLIENT.threadSettingsUpdate), 'collaborationMode'), false)
    await f.submit('first')
    check('idle settings already applied do not leak into next turn', Object.hasOwn(f.last(CLIENT.turnStart), 'model'), false)
    await c.effort!.set('medium')
    check('busy setting does not issue settings RPC', f.sent(CLIENT.threadSettingsUpdate).length, 1)
    await f.complete('turn-1')
    await f.submit('second')
    check('busy effort change deferred to next turn', f.last(CLIENT.turnStart).effort, 'medium')
    await f.notify(NOTIFY.turnStarted, { turn: { id: 'turn-2', status: 'inProgress', items: [] } })
    await f.notify(NOTIFY.threadSettingsUpdated, { threadSettings: { model: 'limited', effort: 'medium' } })
    await f.complete('turn-2')
    await f.notify(NOTIFY.threadSettingsUpdated, { threadSettings: { model: 'gpt-5.6-terra', effort: 'high' } })
    await f.submit('third')
    check('acknowledged pending effort cannot clobber later native update', Object.hasOwn(f.last(CLIENT.turnStart), 'effort'), false)
  } finally { await f.close() }
})

await scenario('approval mode without a sandbox survives settings and reconnect', async () => {
  const f = await fixture({ sandboxAvailable: false, prefs: { mode: 'auto' }, answer: threadAnswer({ approvalPolicy: 'untrusted', sandbox: { type: 'dangerFullAccess' } }) })
  try {
    const modes = f.session.capabilities.modes!
    check('phone approval preference reaches thread start', [f.last(CLIENT.threadStart).approvalPolicy, f.last(CLIENT.threadStart).sandbox], ['untrusted', 'danger-full-access'])
    check('phone lists two permission presets and the independent Plan toggle', modes.list().map(option => option.id), ['auto', 'full-access', 'plan'])
    check('phone approval response is recognized', modes.current(), 'auto')
    const before = f.sent(CLIENT.threadSettingsUpdate).length
    let rejected = false
    try { await modes.set('read-only') } catch { rejected = true }
    check('unavailable read-only cannot send a settings request', [rejected, f.sent(CLIENT.threadSettingsUpdate).length], [true, before])
    await modes.set('full-access')
    check('phone full access still disables approvals and sandbox', [f.last(CLIENT.threadSettingsUpdate).approvalPolicy, object(f.last(CLIENT.threadSettingsUpdate).sandboxPolicy).type], ['never', 'dangerFullAccess'])
    await modes.set('auto')
    check('phone approval selection sends and remembers the preset', [f.last(CLIENT.threadSettingsUpdate).approvalPolicy, object(f.last(CLIENT.threadSettingsUpdate).sandboxPolicy).type, f.prefs.read().mode], ['untrusted', 'dangerFullAccess', 'auto'])
    await f.notify(NOTIFY.threadSettingsUpdated, { threadSettings: { approvalPolicy: 'untrusted', sandboxPolicy: { type: 'dangerFullAccess' } } })
    check('phone settings notification preserves approval mode', modes.current(), 'auto')
    f.fake.notify(NOTIFY.configWarning, { summary: 'bubblewrap is unavailable' })
    await settle()
    check('approval mode does not advise disabling its approvals for bubblewrap', f.events.some(event => event.type === 'notice' && event.key === 'codex-bwrap'), false)
    await f.submit('first')
    await modes.set('auto')
    await f.complete('turn-1')
    await f.submit('second')
    check('deferred phone approval sends no kernel sandbox', [f.last(CLIENT.turnStart).approvalPolicy, object(f.last(CLIENT.turnStart).sandboxPolicy).type], ['untrusted', 'dangerFullAccess'])
    await f.complete('turn-2')
    f.fake.crash()
    await settle()
    f.clock.advance(1000)
    await f.fake.waitForRequest(CLIENT.threadResume)
    await settle()
    check('phone approval reconnect keeps its wire policy and display', [f.last(CLIENT.threadResume).approvalPolicy, f.last(CLIENT.threadResume).sandbox, modes.current()], ['untrusted', 'danger-full-access', 'auto'])
  } finally { await f.close() }
})

await scenario('an existing phone read-only choice remains intact across Plan', async () => {
  const f = await fixture({ sandboxAvailable: false, prefs: { mode: 'read-only' }, answer: threadAnswer({ approvalPolicy: 'on-request', sandbox: { type: 'readOnly' } }) })
  try {
    const modes = f.session.capabilities.modes!
    await modes.set('plan')
    await modes.set('read-only')
    check('leaving Plan preserves explicit read-only without reselecting its sandbox', [modes.current(), f.prefs.read().mode, Object.hasOwn(f.last(CLIENT.threadSettingsUpdate), 'sandboxPolicy')], ['read-only', 'read-only', false])
  } finally { await f.close() }
})

await scenario('permission orthogonal Plan cycle and deferred mode/model', async () => {
  const f = await fixture()
  try {
    const c = f.session.capabilities
    await c.modes!.set('full-access')
    check('permissions wire policy', f.last(CLIENT.threadSettingsUpdate).approvalPolicy, 'never')
    check('permissions wire sandbox', object(f.last(CLIENT.threadSettingsUpdate).sandboxPolicy).type, 'dangerFullAccess')
    check('permission selector does not gratuitously rewrite Default', Object.hasOwn(f.last(CLIENT.threadSettingsUpdate), 'collaborationMode'), false)
    await c.modes!.set('plan')
    check('Plan preserves permission in cycle', c.modes!.cycle!().map(row => row.id), ['full-access', 'plan'])
    check('Plan does not overwrite permission preference', f.prefs.read().mode, 'full-access')
    await c.modes!.set('full-access')
    check('Plan exit returns saved permission', c.modes!.current(), 'full-access')
    check('Plan toggle preference saved false', f.prefs.read().plan, false)
    await f.submit('busy')
    await c.modes!.set('plan')
    await c.models!.set({ model: 'limited' })
    await f.complete('turn-1')
    await f.submit('plan next')
    const override = object(f.last(CLIENT.turnStart).collaborationMode)
    check('busy mode/model merge keeps Plan', override.mode, 'plan')
    check('pending collaboration embeds latest model not stale model', object(override.settings).model, 'limited')
  } finally { await f.close() }
})

for (const code of [-32601, -32602]) await scenario('settings unsupported ' + code + ' stable next-turn fallback', async () => {
  const f = await fixture({ configure: fake => {
    fake.on(CLIENT.threadSettingsUpdate, () => { throw new FakeRpcError(code, 'settings unsupported') })
    fake.on(CLIENT.turnStart, params => { if (params.collaborationMode !== undefined) throw new FakeRpcError(-32602, 'collaborationMode unsupported'); return { turn: { id: 'fallback', status: 'inProgress', items: [] } } })
  } })
  try {
    await f.session.capabilities.models!.set({ model: 'limited' })
    await f.session.capabilities.effort!.set('medium')
    check('unsupported settings warns only once', f.events.filter(event => event.type === 'notice' && event.key === 'codex-settings-deferred').length, 1)
    check('unsupported settings not retried', f.sent(CLIENT.threadSettingsUpdate).length, 1)
    check('stable fallback turn accepted without gratuitous experimental field', (await f.submit('fallback')).accepted)
    check('fallback transmits model', f.last(CLIENT.turnStart).model, 'limited')
    check('fallback transmits effort', f.last(CLIENT.turnStart).effort, 'medium')
  } finally { await f.close() }
})

await scenario('context raw last.totalTokens/account/MCP/rename/init', async () => {
  const f = await fixture({ configure: fake => {
    fake.on(CLIENT.accountRead, () => ({ account: { type: 'chatgpt', planType: 'plus', email: 'must-not-project@example.invalid' } }))
    fake.on(CLIENT.mcpServerStatusList, params => params.cursor === undefined ? { data: [{ name: 'alpha', authStatus: 'oauth', runtimeStatus: 'ready', tools: { one: {}, two: {} } }], nextCursor: 'mcp-next' } : { data: [{ name: 'beta', authStatus: 'notLoggedIn', tools: {} }], nextCursor: null })
    fake.on(CLIENT.mcpServerReload, () => ({}))
    fake.on(CLIENT.threadNameSet, params => { fake.notify(NOTIFY.threadNameUpdated, { threadId: THREAD, threadName: params.name }); return {} })
  } })
  try {
    await f.notify(NOTIFY.threadTokenUsageUpdated, { tokenUsage: { total: { totalTokens: 999999 }, last: { totalTokens: 24000, inputTokens: 22000, outputTokens: 2000 }, modelContextWindow: 200000 } })
    check('context raw uses last not cumulative total', (await f.session.capabilities.context!.usage('summary')).used, 24000)
    check('context raw includes original capacity', (await f.session.capabilities.context!.usage('summary')).max, 200000)
    check('shared occupancy baseline remains distinct', f.events.some(event => event.type === 'context.usage' && event.used === 12000 && event.max === 188000))
    const account = await f.session.capabilities.account!.info()
    check('account view omits email', Object.hasOwn(account, 'email'), false)
    check('account subscription projected', account.subscription, 'plus')
    const mcp = await f.session.capabilities.mcp!.status()
    check('MCP pagination and runtime/auth mapping', mcp.map(row => [row.name, row.status, row.toolCount]), [['alpha', 'ready', 2], ['beta', 'notLoggedIn', 0]])
    check('MCP status carries active thread', f.last(CLIENT.mcpServerStatusList).threadId, THREAD)
    await f.session.capabilities.mcp!.reconnect!('alpha')
    check('MCP reconnect reloads then refetches', f.sent(CLIENT.mcpServerReload).length === 1 && f.sent(CLIENT.mcpServerStatusList).length === 4)
    await f.session.capabilities.rename!.rename('New title')
    await settle()
    check('rename notification source is user', f.events.some(event => event.type === 'session.title' && event.title === 'New title' && event.source === 'user'))
    await f.session.capabilities.init!.run()
    check('init actual turn prompt', JSON.stringify(f.last(CLIENT.turnStart).input).includes('AGENTS.md'))
  } finally { await f.close() }
})

await scenario('late token usage after turn/completed still meters', async () => {
  const f = await fixture()
  try {
    await f.submit('meter me')
    await f.complete('turn-1')
    const snapshot = (type: AgentEvent['type']): number => f.events.filter(event => event.type === type).length
    const before = { turnStart: snapshot('turn.start'), turnEnd: snapshot('turn.end'), assistant: snapshot('assistant.message') }
    // The report of the turn’s final model call arrives after the turn closed.
    await f.notify(NOTIFY.threadTokenUsageUpdated, { turnId: 'turn-1', tokenUsage: { total: { totalTokens: 60_000 }, last: { totalTokens: 21_000, inputTokens: 20_000, cachedInputTokens: 1_000, outputTokens: 1_000 }, modelContextWindow: 40_000 } })
    const usage = f.events.find(event => event.type === 'usage')
    check('late metering: the usage event survives the closed-turn gate', usage !== undefined && usage.usage.input === 19_000 && usage.usage.output === 1_000)
    check('late metering: the context reading refreshes', f.events.some(event => event.type === 'context.usage' && event.used === 9_000 && event.max === 28_000))
    check('late metering: no turn reopen and no assistant rows follow the late report', [snapshot('turn.start'), snapshot('turn.end'), snapshot('assistant.message')], [before.turnStart, before.turnEnd, before.assistant])
  } finally { await f.close() }
})

await scenario('review wire targets and lifecycle', async () => {
  let reviewTurn = 0
  const f = await fixture({ configure: fake => fake.on(CLIENT.reviewStart, () => ({ turn: { id: 'review-' + ++reviewTurn, status: 'inProgress', items: [] } })) })
  try {
    for (const [command, target] of [['/review', { type: 'uncommittedChanges' }], ['/review base main', { type: 'baseBranch', branch: 'main' }], ['/review commit abc123', { type: 'commit', sha: 'abc123', title: null }], ['/review check the API', { type: 'custom', instructions: 'check the API' }]] as const) {
      check(command + ' accepted', (await f.submit(command)).accepted)
      check(command + ' exact target', f.last(CLIENT.reviewStart).target, target)
      check(command + ' delivery inline', f.last(CLIENT.reviewStart).delivery, 'inline')
      check(command + ' consumes its command preview without a clientId echo', f.events.some(event => event.type === 'pending.changed' && event.claimed?.includes(command)))
      check(command + ' second review refuses active turn', (await f.submit('/review')).accepted, false)
      const id = 'review-' + reviewTurn
      await f.notify(NOTIFY.itemStarted, { turnId: id, item: { type: 'enteredReviewMode', id: 'enter-' + id, review: 'API' } })
      // Native 0.160.1 uses another id for turn/started and interrupts.
      await f.notify(NOTIFY.turnStarted, { turn: { id: 'lifecycle-' + id, status: 'inProgress', items: [] } })
      await f.notify(NOTIFY.itemCompleted, { turnId: id, item: { type: 'exitedReviewMode', id: 'exit-' + id, review: 'No issues.' } })
      await f.complete(id)
    }
    check('review completion creates matched neutral turn boundaries', f.events.filter(event => event.type === 'turn.start').length === 4 && f.events.filter(event => event.type === 'turn.end').length === 4)
  } finally { await f.close() }
})

await scenario('review completion drains queued input and an early interrupt waits for its lifecycle id', async () => {
  const f = await fixture({ configure: fake => fake.on(CLIENT.reviewStart, () => ({ turn: { id: 'review', status: 'inProgress', items: [] } })) })
  try {
    await f.submit('/review')
    await f.notify(NOTIFY.itemStarted, { turnId: 'review', item: { type: 'enteredReviewMode', id: 'enter-review', review: 'changes' } })
    await f.submit('next turn', 'queued')
    const interrupt = f.session.cancel('user')
    await settle()
    check('review interrupt waits instead of using the uninterruptible review id', f.sent(CLIENT.turnInterrupt).length, 0)
    await f.notify(NOTIFY.turnStarted, { turn: { id: 'lifecycle', status: 'inProgress', items: [] } })
    await interrupt
    check('review interrupt uses the lifecycle id', f.last(CLIENT.turnInterrupt).turnId, 'lifecycle')
    await f.complete('unrelated')
    check('unrelated completion cannot drain the review queue', f.sent(CLIENT.turnStart).length, 0)
    await f.complete('review')
    await settle()
    check('review completion under its own id drains the next turn', f.last(CLIENT.turnStart).clientUserMessageId, 'queued')
  } finally { await f.close() }
})

await scenario('cancel while review/start awaits its first response or notification', async () => {
  const f = await fixture({ configure: fake => fake.on(CLIENT.reviewStart, () => NO_REPLY) })
  try {
    const submitting = f.submit('/review')
    const request = await f.fake.waitForRequest(CLIENT.reviewStart)
    await f.submit('queued while starting', 'starting-followup')
    check('an in-flight review holds ordinary followups', f.sent(CLIENT.turnStart).length, 0)
    check('an in-flight review refuses a second review', (await f.submit('/review')).accepted, false)
    let cancelled = false
    const cancelling = f.session.cancel('interrupt').then(receipt => { cancelled = true; return receipt })
    await settle()
    check('cancel cannot confirm before the review start is known', cancelled, false)
    f.fake.reply(request.id, { turn: { id: 'review', status: 'inProgress', items: [] } })
    await submitting
    check('the review response still waits for the interruptible lifecycle id', cancelled, false)
    await f.notify(NOTIFY.itemStarted, { turnId: 'review', item: { type: 'enteredReviewMode', id: 'enter-review', review: 'changes' } })
    await f.notify(NOTIFY.turnStarted, { turn: { id: 'lifecycle', status: 'inProgress', items: [] } })
    const receipt = await cancelling
    check('the early cancel sends exactly one interrupt to the lifecycle id', f.sent(CLIENT.turnInterrupt).map(params => params.turnId), ['lifecycle'])
    check('cancel confirms only after its interrupt is accepted', receipt.outcome, 'confirmed')
    await f.complete('review')
    check('the cancelled followup does not start after the review completes', f.sent(CLIENT.turnStart).length, 0)
    await f.submit('after cancellation', 'after-cancel')
    check('input starts normally after the early cancel settles', f.last(CLIENT.turnStart).clientUserMessageId, 'after-cancel')
  } finally { await f.close() }
})

await scenario('a refused review/start releases cancellation and retained followups', async () => {
  const f = await fixture({ configure: fake => fake.on(CLIENT.reviewStart, () => NO_REPLY) })
  try {
    const submitting = f.submit('/review').then(() => undefined, (error: unknown) => error instanceof Error ? error.message : String(error))
    const request = await f.fake.waitForRequest(CLIENT.reviewStart)
    await f.submit('retained followup', 'retained')
    let cancelled = false
    const cancelling = f.session.cancel('user').then(receipt => { cancelled = true; return receipt })
    await settle()
    check('a user cancel waits for an in-flight review/start', cancelled, false)
    f.fake.replyError(request.id, -32602, 'review refused')
    check('review/start refusal still reaches its caller', await submitting, 'review refused')
    check('a failed review start releases the pending cancel', (await cancelling).outcome, 'confirmed')
    await settle()
    check('a failed review start drains the retained followup', f.last(CLIENT.turnStart).clientUserMessageId, 'retained')
    check('a failed review start needs no turn/interrupt', f.sent(CLIENT.turnInterrupt).length, 0)
  } finally { await f.close() }
})

await scenario('review notifications can complete before review/start answers', async () => {
  const f = await fixture({ configure: fake => fake.on(CLIENT.reviewStart, (_params, request) => {
    fake.notify(NOTIFY.itemStarted, { threadId: THREAD, turnId: 'fast-review', item: { type: 'enteredReviewMode', id: 'enter-fast', review: 'changes' } })
    fake.notify(NOTIFY.turnStarted, { threadId: THREAD, turn: { id: 'fast-lifecycle', status: 'inProgress', items: [] } })
    fake.notify(NOTIFY.turnCompleted, { threadId: THREAD, turn: { id: 'fast-review', status: 'completed', items: [] } })
    fake.reply(request.id, { turn: { id: 'fast-review', status: 'inProgress', items: [] } })
    return NO_REPLY
  }) })
  try {
    await f.submit('/review')
    await f.submit('after fast review', 'after-fast')
    check('a late review answer never resurrects the completed turn', f.last(CLIENT.turnStart).clientUserMessageId, 'after-fast')
  } finally { await f.close() }
})

await scenario('diff fallback and usage windows/credits', async () => {
  const f = await fixture({ configure: fake => {
    fake.on(CLIENT.gitDiffToRemote, () => ({ sha: 'abc', diff: '+fallback diff' }))
    fake.on(CLIENT.accountRateLimitsRead, () => ({ rateLimits: { primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1800000000 }, secondary: { usedPercent: 50, windowDurationMins: 10080, resetsAt: 1800001000 }, credits: { balance: '42.5', unlimited: false, hasCredits: true } } }))
  } })
  try {
    await f.submit('/diff')
    check('diff falls back to git remote RPC', f.sent(CLIENT.gitDiffToRemote).length, 1)
    await f.notify(NOTIFY.turnDiffUpdated, { turnId: 'diff-turn', diff: '+live diff' })
    await f.submit('/diff')
    check('last aggregate diff avoids fallback', f.sent(CLIENT.gitDiffToRemote).length, 1)
    check('diff writes command-output not assistant', f.events.some(event => event.type === 'user.message' && event.source === 'command-output' && event.text === '+live diff' && event.displayLive === true))
    f.fake.off(CLIENT.gitDiffToRemote)
    await f.notify(NOTIFY.turnDiffUpdated, { turnId: 'diff-turn', diff: '' })
    let accepted = false
    try { accepted = (await f.submit('/diff')).accepted } catch { /* asserted below */ }
    check('unsupported diff fallback returns empty notice without rejecting command', accepted)
    await f.submit('/usage')
    const output = f.events.filter(event => event.type === 'user.message' && event.source === 'command-output').at(-1)
    check('usage includes both percentage windows and credits', output?.type === 'user.message' && output.text.includes('25%') && output.text.includes('50%') && output.text.includes('42.5') && output.displayLive === true)
    const rate = f.events.find(event => event.type === 'rate-limit')
    check('usage reset unix seconds becomes epoch ms', rate?.type === 'rate-limit' ? rate.info.windows?.[0]?.resetsAt : undefined, 1800000000000)
  } finally { await f.close() }
})

await scenario('channel usage does not read or display account quotas', async () => {
  const f = await fixture({ channel: true, configure: fake => {
    fake.on(CLIENT.accountRateLimitsRead, () => ({ rateLimits: { primary: { usedPercent: 100, windowDurationMins: 300 } } }))
  } })
  try {
    check('channel usage remains an accepted local command', (await f.submit('/usage', 'channel-usage')).accepted)
    check('channel usage never asks for account rate limits', f.sent(CLIENT.accountRateLimitsRead).length, 0)
    check('channel usage explains unavailable account data visibly', f.events.some(event => event.type === 'user.message' && event.label === '/usage' && event.displayLive === true && event.text === codexText('codex-usage-unavailable')))
    check('channel usage retires the optimistic input', f.events.some(event => event.type === 'pending.changed' && event.claimed?.includes('channel-usage')))
    f.fake.notify(NOTIFY.accountRateLimitsUpdated, { rateLimits: { primary: { usedPercent: 100, windowDurationMins: 300 } } })
    await settle()
    check('channel ignores account quota responses and notifications', f.events.some(event => event.type === 'rate-limit' || (event.type === 'notice' && event.key === 'codex-rate-limit')), false)
  } finally { await f.close() }
})

await scenario('skills collision filtering, cache, dynamic refresh and actual skill input', async () => {
  let skills = [{ name: 'Init', path: '/TMP/init/SKILL.md' }, { name: 'review', path: '/TMP/review/SKILL.md' }, { name: 'permission', path: '/TMP/permission/SKILL.md' }, { name: 'disabled', enabled: false, path: '/TMP/disabled/SKILL.md' }, { name: 'deploy', path: '/TMP/deploy/SKILL.md' }]
  const f = await fixture({ configure: fake => fake.on(CLIENT.skillsList, () => ({ data: [{ cwd: CWD, skills }] })) })
  try {
    const commands = await f.session.capabilities.commands!.list()
    // A name colliding with a *local* command is no longer filtered here (B-5):
    // the host drops it when it merges the backend's list after the local ones
    // ("local names win", dsh-adapter/channel/core/session-controls.ts —
    // verify-init-capability pins that a backend /init never shows). What this
    // backend still filters is what it answers itself: its own four plus the
    // names its own manifest declares.
    check('a skill colliding with a local name is reported; the host merge drops it', commands.some(row => row.name.toLowerCase() === 'init'), true)
    check('skills backend reserved names not duplicated', commands.filter(row => row.name === 'review').length, 1)
    check('skills capability-owned names not advertised', commands.some(row => row.name === 'permission'), false)
    check('disabled skill omitted', commands.some(row => row.name === 'disabled'), false)
    await f.session.capabilities.commands!.list()
    check('skill catalog cached', f.sent(CLIENT.skillsList).length, 1)
    await f.submit('/deploy stage', 'skill-message')
    check('actual skill input name/path preserved', object((f.last(CLIENT.turnStart).input as unknown[])[0]), { type: 'skill', name: 'deploy', path: '/TMP/deploy/SKILL.md' })
    check('actual skill text args retained', object((f.last(CLIENT.turnStart).input as unknown[])[1]).text, 'stage')
    await f.complete('turn-1')
    skills = [{ name: 'newskill', path: '/TMP/newskill/SKILL.md' }]
    f.fake.notify(NOTIFY.skillsChanged, {})
    await settle()
    await settle()
    check('skills changed refreshes menu event', f.events.some(event => event.type === 'commands.changed' && event.commands.some(row => row.name === 'newskill') && !event.commands.some(row => row.name === 'deploy')))
    const list = await f.session.capabilities.commands!.list()
    check('skills changed invalidates current list cache', list.some(row => row.name === 'newskill'))
    // An older in-flight list must not overwrite a catalog invalidated mid-request.
    let held: number | string | undefined
    f.fake.on(CLIENT.skillsList, (_params, request) => { held = request.id; return NO_REPLY })
    const after = f.fake.requests.length
    f.fake.notify(NOTIFY.skillsChanged, {})
    held = (await f.fake.waitForRequest(CLIENT.skillsList, { after })).id
    f.fake.on(CLIENT.skillsList, () => ({ data: [{ cwd: CWD, skills: [{ name: 'latest', path: '/TMP/latest/SKILL.md' }] }] }))
    f.fake.notify(NOTIFY.skillsChanged, {})
    await settle()
    await settle()
    if (held !== undefined) f.fake.reply(held, { data: [{ cwd: CWD, skills: [{ name: 'stale', path: '/TMP/stale/SKILL.md' }] }] })
    await settle()
    check('stale skills reply cannot replace latest generation', (await f.session.capabilities.commands!.list()).some(row => row.name === 'latest'))
  } finally { await f.close() }
})


await scenario('multi-bucket usage includes every native quota and credits', async () => {
  const f = await fixture({ configure: fake => fake.on(CLIENT.accountRateLimitsRead, () => ({
    rateLimits: { primary: { usedPercent: 5, windowDurationMins: 300 }, credits: { balance: '1', unlimited: false } },
    rateLimitsByLimitId: {
      codex: { limitName: 'Codex', primary: { usedPercent: 5, windowDurationMins: 300 }, credits: { balance: '1', unlimited: false } },
      review: { limitName: 'Code review', primary: { usedPercent: 87, windowDurationMins: 10080 }, credits: { balance: '9', unlimited: true } },
    },
  })) })
  try {
    await f.submit('/usage')
    const output = f.events.filter(event => event.type === 'user.message' && event.source === 'command-output').at(-1)
    check('usage renders non-legacy native buckets', output?.type === 'user.message' && output.text.includes('Code review') && output.text.includes('87%') && output.displayLive === true)
    check('usage bucket window labels localized not wire identifiers', output?.type === 'user.message' && output.text.includes('5h') && !output.text.includes('five_hour'))
  } finally { await f.close() }
})


await scenario('unsupported Plan field cannot poison later ordinary turns', async () => {
  const f = await fixture({ configure: fake => {
    fake.on(CLIENT.threadSettingsUpdate, params => { if (params.collaborationMode !== undefined) throw new FakeRpcError(-32602, 'collaborationMode unsupported'); return {} })
    fake.on(CLIENT.turnStart, params => { if (params.collaborationMode !== undefined) throw new FakeRpcError(-32602, 'collaborationMode unsupported'); return { turn: { id: 'stable-after-plan', status: 'inProgress', items: [] } } })
  } })
  try {
    let refused = false
    try { await f.session.capabilities.modes!.set('plan') } catch { refused = true }
    check('unsupported Plan field refuses explicit mode instead of claiming success', refused)
    check('unsupported Plan removed from mode options', f.session.capabilities.modes!.list().some(row => row.id === 'plan'), false)
    await f.session.capabilities.models!.set({ model: 'limited' })
    check('ordinary turn survives previously rejected collaboration field', (await f.submit('stable after Plan')).accepted)
  } finally { await f.close() }
})

await scenario('failed idle update does not persist or leak rejected knobs', async () => {
  const f = await fixture({ configure: fake => fake.on(CLIENT.threadSettingsUpdate, () => { throw new FakeRpcError(-32000, 'model unavailable') }) })
  try {
    let refused = false
    try { await f.session.capabilities.models!.set({ model: 'limited' }) } catch { refused = true }
    check('non-capability model error propagates', refused)
    check('failed model update does not mutate current model', f.session.capabilities.models!.current().model, 'gpt-5.6-terra')
    await f.submit('after failed update')
    check('failed idle update not leaked into next turn', Object.hasOwn(f.last(CLIENT.turnStart), 'model'), false)
  } finally { await f.close() }
})


await scenario('busy Plan rejected on next turn rolls back only experimental knobs', async () => {
  let stableTurns = 0
  const f = await fixture({ answer: threadAnswer({ collaborationMode: { mode: 'default', settings: { model: 'gpt-5.6-terra', reasoning_effort: 'low', developer_instructions: 'Preserve native developer instructions.' } } }), configure: fake => {
    fake.on(CLIENT.turnStart, params => {
      if (params.collaborationMode !== undefined) throw new FakeRpcError(-32602, 'collaborationMode unsupported')
      return { turn: { id: 'stable-' + ++stableTurns, status: 'inProgress', items: [] } }
    })
  } })
  try {
    await f.submit('running')
    await f.session.capabilities.modes!.set('read-only')
    await f.session.capabilities.modes!.set('plan')
    await f.session.capabilities.models!.set({ model: 'limited' })
    await f.session.capabilities.effort!.set('medium')
    check('busy control changes do not probe idle settings', f.sent(CLIENT.threadSettingsUpdate).length, 0)
    await f.complete('stable-1')
    check('unsupported Plan turn remains observably refused', (await f.submit('Plan rejected')).accepted, false)
    check('failed next-turn Plan restores permission snapshot', f.session.capabilities.modes!.current(), 'read-only')
    check('failed next-turn Plan closes only Plan selection', f.session.capabilities.modes!.list().some(row => row.id === 'plan'), false)
    check('failed next-turn Plan rolls back saved toggle', f.prefs.read().plan, false)
    check('failed next-turn Plan emits one localized notice', f.events.filter(event => event.type === 'notice' && event.key === 'codex-plan-unavailable').length, 1)
    check('next ordinary turn succeeds after failed experimental field', (await f.submit('ordinary recovery')).accepted)
    const recovered = f.last(CLIENT.turnStart)
    check('turn failure preserves stable model selection', recovered.model, 'limited')
    check('turn failure preserves stable effort selection', recovered.effort, 'medium')
    check('turn failure preserves stable permission selection', recovered.approvalPolicy === 'on-request' && object(recovered.sandboxPolicy).type === 'readOnly')
    check('turn failure removes experimental mode without clearing stable pending', Object.hasOwn(recovered, 'collaborationMode'), false)
  } finally { await f.close() }
})

await scenario('inventory keeps native MCP states, skill metadata and session instruction paths', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'codex-inventory-'))
  const project = join(temp, 'recorded-project')
  const home = join(temp, 'server-home')
  mkdirSync(project)
  mkdirSync(home)
  writeFileSync(join(project, 'AGENTS.md'), '# Project\n')
  const statuses = ['notStarted', 'starting', 'connected', 'authenticationRequired', 'failed', 'cancelled', 'disabled']
  const f = await fixture({
    initialize: { codexHome: home },
    target: { kind: 'resume', sessionId: THREAD },
    answer: threadAnswer({ cwd: project, initialTurnsPage: { data: [], nextCursor: null } }),
    configure: fake => {
      fake.on(CLIENT.mcpServerStatusList, params => params.cursor === undefined ? {
        data: statuses.map(runtimeStatus => ({ name: runtimeStatus, runtimeStatus, authStatus: 'oAuth', tools: { a: {}, b: {} }, httpUrl: 'https://example.invalid/?secret=synthetic' })), nextCursor: 'inventory-next',
      } : { data: [
        { name: 'login', runtimeStatus: null, authStatus: 'notLoggedIn', tools: {} },
        { name: 'discovery', runtimeStatus: null, toolsError: 'catalog unavailable', tools: {} },
        { name: 'token-only', runtimeStatus: null, authStatus: 'bearerToken', tools: {} },
        { name: 'unknown', runtimeStatus: 'future-state', tools: {} },
        { name: 'no-catalog', runtimeStatus: 'starting' },
      ], nextCursor: null })
      fake.on(CLIENT.skillsList, () => ({ data: [{ cwd: project, skills: [
        { name: 'review', description: 'Native reserved-name skill', scope: 'repo', path: '/unused/review' },
        { name: 'With Spaces', description: 'Not a slash-command spelling', scope: 'user' },
        { name: 'disabled', description: 'A configured disabled skill', scope: 'admin', enabled: false },
      ] }] }))
    },
  })
  try {
    check('Codex session exposes inventory', typeof f.session.capabilities.inventory, 'function')
    check('Codex session stays within its declared capability set', Object.keys(f.session.capabilities).filter(key => !codexManifest.capabilities?.includes(key)), [])
    if (f.session.capabilities.inventory === undefined) return
    const inventory = await f.session.capabilities.inventory()
    check('inventory has exactly the four agreed arrays', Object.keys(inventory).sort(), ['instructionFiles', 'mcpServers', 'skills', 'subagents'])
    check('inventory maps runtime and fallback states', inventory.mcpServers.map(row => [row.name, row.status, row.toolCount, row.scope]), [
      ['notStarted', 'pending', 2, null], ['starting', 'pending', 2, null], ['connected', 'connected', 2, null],
      ['authenticationRequired', 'needs-auth', 2, null], ['failed', 'failed', 2, null], ['cancelled', 'failed', 2, null], ['disabled', 'disabled', 2, null],
      ['login', 'needs-auth', 0, null], ['discovery', 'failed', undefined, null], ['token-only', 'pending', 0, null], ['unknown', 'pending', 0, null],
      ['no-catalog', 'pending', undefined, null],
    ])
    check('inventory strips private MCP fields', inventory.mcpServers.every(row => Object.keys(row).every(key => ['name', 'status', 'toolCount', 'scope'].includes(key))))
    check('inventory MCP request is bound to the session and paginated', f.sent(CLIENT.mcpServerStatusList).map(params => [params.threadId, params.detail, params.cursor]), [[THREAD, 'toolsAndAuthOnly', undefined], [THREAD, 'toolsAndAuthOnly', 'inventory-next']])
    check('inventory skill list does not apply command-menu filters', inventory.skills, [
      { name: 'review', description: 'Native reserved-name skill', scope: 'repo' },
      { name: 'With Spaces', description: 'Not a slash-command spelling', scope: 'user' },
      { name: 'disabled', description: 'A configured disabled skill', scope: 'admin' },
    ])
    check('inventory skills use the resumed thread directory', f.last(CLIENT.skillsList).cwds, [project])
    check('inventory does not invent subagent definitions', inventory.subagents, [])
    check('inventory binds instruction paths to the resumed cwd and server home', inventory.instructionFiles, [
      { path: join(project, 'AGENTS.md'), scope: 'project', exists: true },
      { path: join(home, 'AGENTS.md'), scope: 'user', exists: false },
    ])
    writeFileSync(join(home, 'AGENTS.md'), '# User\n')
    check('inventory refreshes instruction file existence', (await f.session.capabilities.inventory()).instructionFiles[1]?.exists, true)
  } finally { await f.close(); rmSync(temp, { recursive: true, force: true }) }
})

await scenario('inventory only treats unsupported skill RPC as an empty skill list', async () => {
  const f = await fixture({ configure: fake => fake.on(CLIENT.mcpServerStatusList, () => ({ data: [], nextCursor: null })) })
  try {
    if (f.session.capabilities.inventory === undefined) return
    check('unsupported skills return an empty array', (await f.session.capabilities.inventory()).skills, [])
    f.fake.on(CLIENT.skillsList, () => { throw new FakeRpcError(-32603, 'skill scan failed') })
    await assert.rejects(f.session.capabilities.inventory(), /skill scan failed/u)
    check('skill scan failure remains an error', true)
  } finally { await f.close() }
})

await scenario('inventory captures a launch CODEX_HOME when the handshake has none', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'codex-inventory-home-'))
  const env = { CODEX_HOME: join(temp, 'configured-home') }
  const f = await channelFixture(memoryCodexChannels(), memoryCodexPrefs(), { initialize: { codexHome: '' }, env })
  f.fake.on(CLIENT.mcpServerStatusList, () => ({ data: [], nextCursor: null }))
  f.fake.on(CLIENT.skillsList, () => ({ data: [] }))
  try {
    if (f.session.capabilities.inventory === undefined) return
    env.CODEX_HOME = join(temp, 'later-home')
    check('inventory preserves the captured launch home', (await f.session.capabilities.inventory()).instructionFiles.find(file => file.scope === 'user')?.path, join(temp, 'configured-home', 'AGENTS.md'))
  } finally { await f.close(); rmSync(temp, { recursive: true, force: true }) }
})

console.log('\nCodex controls/commands: ' + passed + ' passed, ' + failures.length + ' failed')
if (failures.length > 0) process.exitCode = 1
