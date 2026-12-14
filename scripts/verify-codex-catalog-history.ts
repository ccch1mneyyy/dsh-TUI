/** C3 catalog + synchronous prefetch against the real Codex hub/replay.
 * No personal logs or network; only the version fixture starts a Node process.
 * Run: node --import tsx/esm scripts/verify-codex-catalog-history.ts */
import fakeHome from './lib/fake-home.mjs'
import './lib/default-lang-zh.mjs'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, watch, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { AgentEvent } from '../src/agent/events.js'
import type { SessionSummary } from '../src/adapter/ports/channel-session.js'
import { codexSessionSummary, createCodexCatalog } from '../src/backends/codex/catalog.js'
import { createCodexTranscriptHistory } from '../src/backends/codex/session/history.js'
import { closeAllCodexHubs, createCodexHub, type HubSettings } from '../src/backends/codex/rpc/hub.js'
import { createItemContext } from '../src/backends/codex/translate/items.js'
import { createFakeAppServer, FakeRpcError, NO_REPLY } from './lib/codex-fake-app-server.js'
import { manualClock, threadAnswer } from './lib/codex-session-harness.js'

let passed = 0
const check = (label: string, ok: boolean): void => { assert.ok(ok, label); passed += 1; console.log('PASS ' + label) }
const tick = (): Promise<void> => new Promise(resolve => { setTimeout(resolve, 0) })
const SETTINGS: HubSettings = { executable: '/fake/codex', args: ['app-server'], env: {}, cwd: '/TMP/project' }
const turn = (id: string) => ({ id, status: 'completed', startedAt: 100, completedAt: 101, items: [{ type: 'userMessage', id: 'user-' + id, clientId: null, content: [{ type: 'text', text: 'prompt-' + id }] }, { type: 'agentMessage', id: 'reply-' + id, text: 'answer-' + id, phase: 'final_answer' }] })
const userTexts = (events: readonly AgentEvent[]) => events.filter(event => event.type === 'user.message').map(event => event.text)
const row = (id: string, extra: Record<string, unknown> = {}) => ({ id, cwd: SETTINGS.cwd, createdAt: 10, updatedAt: 20, preview: 'first prompt', model: 'gpt-fixture', ...extra })

{
  const summary = codexSessionSummary(row('root', { name: 'Named', recencyAt: 30, gitInfo: { branch: 'feature' } }), { root: 40_000 })!
  check('catalog summary: native id/backend/model/title/provenance map to browser shape', summary.id === 'root' && summary.backendId === 'codex' && summary.title.text === 'Named' && summary.title.source === 'auto' && summary.model === 'gpt-fixture')
  check('catalog summary: seconds convert to ms and local last-use is a lower bound', summary.createdAt === 10_000 && summary.updatedAt === 40_000 && summary.branch === 'feature')
  check('catalog summary: missing byte statistics are honestly undefined', summary.bytes === undefined && summary.hasPrompt)
  check('catalog summary: fork and nested subagent metadata remain distinct', codexSessionSummary(row('fork', { forkedFromId: 'parent' }))?.kind.kind === 'fork' && codexSessionSummary(row('child', { parentThreadId: 'parent', source: { subAgent: { thread_spawn: { depth: 3 } } } }))?.kind.kind === 'subagent')
  check('catalog summary: ephemeral threads do not invent persistent rows', codexSessionSummary(row('ephemeral', { ephemeral: true })) === undefined)
}
{
  const fake = createFakeAppServer()
  fake.on('thread/list', params => params.useStateDbOnly === true
    ? { data: [row('A')], nextCursor: null }
    : params.cursor === 'next' ? { data: [row('B', { updatedAt: 30 })], nextCursor: null } : { data: [row('A'), row('child', { parentThreadId: 'A' })], nextCursor: 'next' })
  fake.on('thread/read', params => { if (params.threadId === 'absent') throw new FakeRpcError(-32600, 'thread not found'); return { thread: row(String(params.threadId)) } })
  fake.on('thread/turns/list', () => ({ data: [turn('newer'), turn('older')], nextCursor: null }))
  fake.on('thread/name/set', () => ({}))
  fake.on('thread/archive', params => { if (params.threadId === 'worker') throw new FakeRpcError(-32600, 'thread has an active internal worker'); return {} })
  const hub = createCodexHub(SETTINGS, { transportFactory: fake.transportFactory })
  await hub.ready
  let releases = 0
  let preferenceReads = 0
  const catalog = createCodexCatalog({ acquire: async () => ({ hub, release: () => { releases += 1 } }), cwd: () => SETTINGS.cwd, lastUsed: () => { preferenceReads += 1; return {} } })
  const batches: string[][] = []
  const rows = await catalog.list({}, rows => { batches.push(rows.map(row => row.id)) })
  check('catalog list: preferences are read once across all pages', preferenceReads === 1)
  check('catalog list: the state DB and regular pages publish before the full result', JSON.stringify(batches) === JSON.stringify([['A'], ['A'], ['B', 'A']]))
  check('catalog list: native paging/scoped cwd/all provider filter excludes children', rows.map(row => row.id).join(',') === 'B,A' && fake.requests.filter(request => request.method === 'thread/list').length === 3 && fake.requests.find(request => request.method === 'thread/list')?.params.cwd === SETTINGS.cwd && JSON.stringify(fake.requests.find(request => request.method === 'thread/list')?.params.modelProviders) === '[]')
  await catalog.list({ allProjects: true })
  check('catalog list: all-projects omits cwd, archived threads stay excluded', fake.requests.filter(request => request.method === 'thread/list').at(-1)?.params.cwd === undefined && fake.requests.filter(request => request.method === 'thread/list').at(-1)?.params.archived === false)
  check('catalog info: uses thread/read metadata without full turns', (await catalog.info!('A'))?.id === 'A' && fake.requests.find(request => request.method === 'thread/read')?.params.includeTurns === false)
  check('catalog info: native not-found returns undefined without creating a thread', await catalog.info!('absent') === undefined && !fake.requests.some(request => request.method === 'thread/start'))
  const preview = await catalog.preview!('A', { limit: 3 })
  check('catalog preview: bounded summary rows are chronological and retain role/time', preview.map(row => row.role).join(',') === 'assistant,user,assistant' && preview[0]?.text === 'answer-older' && preview[0]?.at === 100_000 && fake.requests.find(request => request.method === 'thread/turns/list')?.params.itemsView === 'summary')
  await catalog.rename!('A', 'New name')
  await catalog.delete!('A')
  check('catalog mutations: rename uses native name/set; delete only archives', fake.requests.some(request => request.method === 'thread/name/set' && request.params.name === 'New name') && fake.requests.some(request => request.method === 'thread/archive' && request.params.threadId === 'A'))
  let failed = false
  try { await catalog.delete!('worker') } catch (error) { failed = error instanceof Error && !error.message.includes('active internal worker') }
  check('catalog: active worker archive refusal is localized', failed)
  check('catalog: every success/failure releases its borrowed runtime', releases === 8)
  await hub.close()
}
{
  const fake = createFakeAppServer()
  fake.on('thread/list', params => params.useStateDbOnly === true
    ? { data: [row('first', { name: 'Old title' }), row('stale'), row('child', { parentThreadId: 'first' }), row('ephemeral', { ephemeral: true })], nextCursor: null }
    : NO_REPLY)
  const hub = createCodexHub(SETTINGS, { transportFactory: fake.transportFactory })
  await hub.ready
  const batches: string[][] = []
  const titles: (string | undefined)[] = []
  let done = false
  const catalog = createCodexCatalog({ acquire: async () => ({ hub, release: () => {} }), cwd: () => SETTINGS.cwd })
  const listing = catalog.list({}, rows => {
    batches.push(rows.map(row => row.id))
    titles.push(rows.find(row => row.id === 'first')?.title.text)
  }).then(rows => { done = true; return rows })
  const first = await fake.waitForRequest('thread/list')
  const regular = await fake.waitForRequest('thread/list', { after: fake.requests.indexOf(first) + 1 })
  await tick()
  check('catalog cold load: bounded DB rows arrive while the rollout repair scan is pending', !done && first.params.useStateDbOnly === true && first.params.limit === 32 && JSON.stringify(batches) === JSON.stringify([['first', 'stale']]))
  fake.reply(regular.id, { data: [row('first', { name: 'Repaired title' })], nextCursor: 'slow-page' })
  const request = await fake.waitForRequest('thread/list', { after: fake.requests.indexOf(regular) + 1 })
  check('catalog cold load: progress keeps all announced DB rows while the next page is pending', !done && JSON.stringify(batches) === JSON.stringify([['first', 'stale'], ['first', 'stale']]) && regular.params.useStateDbOnly === undefined && regular.params.cursor === undefined)
  check('catalog cold load: repair updates metadata without withdrawing other announced rows', titles[0] === 'Old title' && titles[1] === 'Repaired title')
  check('catalog cold load: repaired first page is bounded to 32 rows', regular.params.limit === 32)
  fake.reply(request.id, { data: [row('second')], nextCursor: null })
  const complete = await listing
  check('catalog cold load: every progress batch retains initial IDs through the last page', batches.every(batch => batch.includes('first') && batch.includes('stale')) && batches.at(-1)?.includes('second') === true)
  check('catalog cold load: completion retains both repaired pages and drops DB-only rows', complete.map(row => row.id).sort().join(',') === 'first,second' && complete.find(row => row.id === 'first')?.title.text === 'Repaired title')
  await hub.close()
}
for (const unavailable of ['empty', 'unsupported', 'timeout']) {
  const fake = createFakeAppServer()
  fake.on('thread/list', params => {
    if (params.useStateDbOnly !== true) return { data: [row('repaired')], nextCursor: null }
    if (unavailable === 'unsupported') throw new FakeRpcError(-32602, 'unknown field useStateDbOnly')
    if (unavailable === 'timeout') return NO_REPLY
    return { data: [], nextCursor: null }
  })
  const clock = manualClock()
  const hub = createCodexHub(SETTINGS, { transportFactory: fake.transportFactory, clock })
  await hub.ready
  let released = false
  const catalog = createCodexCatalog({ acquire: async () => ({ hub, release: () => { released = true } }), cwd: () => SETTINGS.cwd })
  const batches: string[][] = []
  const listing = catalog.list({ allProjects: true }, rows => { batches.push(rows.map(row => row.id)) })
  if (unavailable === 'timeout') {
    const first = await fake.waitForRequest('thread/list')
    const regular = await fake.waitForRequest('thread/list', { after: fake.requests.indexOf(first) + 1 })
    check('catalog cold load: a pending DB shortcut does not delay the regular request', regular.params.useStateDbOnly === undefined && regular.params.limit === 32)
  }
  const complete = await listing
  check(`catalog cold load: ${unavailable} DB falls back to repaired all-projects rows`, complete[0]?.id === 'repaired' && JSON.stringify(batches) === JSON.stringify([['repaired']]) && fake.requests.filter(request => request.method === 'thread/list').every(request => request.params.cwd === undefined) && released)
  await hub.close()
}
{
  const fake = createFakeAppServer()
  fake.on('thread/list', () => NO_REPLY)
  const hub = createCodexHub(SETTINGS, { transportFactory: fake.transportFactory })
  await hub.ready
  const batches: (readonly SessionSummary[])[] = []
  let released = false
  const catalog = createCodexCatalog({ acquire: async () => ({ hub, release: () => { released = true } }), cwd: () => SETTINGS.cwd })
  const listing = catalog.list({}, rows => { batches.push(rows) })
  const db = await fake.waitForRequest('thread/list')
  const regular = await fake.waitForRequest('thread/list', { after: fake.requests.indexOf(db) + 1 })
  fake.reply(regular.id, { data: [row('new', { name: 'Fresh title' })], nextCursor: 'tail' })
  const tail = await fake.waitForRequest('thread/list', { after: fake.requests.indexOf(regular) + 1 })
  check('catalog latency: repaired rows publish while the DB request is still pending', batches.at(-1)?.[0]?.title.text === 'Fresh title')
  fake.reply(db.id, { data: [row('new', { name: 'Stale title' }), row('db-only')], nextCursor: null })
  await tick()
  check('catalog latency: a late DB page cannot roll back repaired metadata', batches.at(-1)?.find(row => row?.id === 'new')?.title.text === 'Fresh title')
  check('catalog latency: late DB progress preserves repaired and DB-only IDs until completion', batches.at(-1)?.length === 2)
  fake.reply(tail.id, { data: [row('tail')], nextCursor: null })
  check('catalog latency: only repaired pages survive completion', (await listing).map(row => row.id).sort().join(',') === 'new,tail' && released)
  await hub.close()
}
{
  const fake = createFakeAppServer()
  fake.on('thread/list', params => {
    if (params.useStateDbOnly === true) return { data: [], nextCursor: null }
    const offset = Number(params.cursor ?? 0)
    const count = Math.min(100, Number(params.limit), 500 - offset)
    return { data: Array.from({ length: count }, (_, index) => row('capped-' + (offset + index))), nextCursor: offset + count < 500 ? String(offset + count) : null }
  })
  const hub = createCodexHub(SETTINGS, { transportFactory: fake.transportFactory })
  await hub.ready
  const catalog = createCodexCatalog({ acquire: async () => ({ hub, release: () => {} }), cwd: () => SETTINGS.cwd })
  const rows = await catalog.list({}, () => {})
  const requests = fake.requests.filter(request => request.method === 'thread/list' && request.params.useStateDbOnly !== true)
  check('catalog paging: server-capped pages still fill the 500-row budget', rows.length === 500 && rows.some(row => row.id === 'capped-499'))
  check('catalog paging: only the first regular page is small', requests[0]?.params.limit === 32 && requests[1]?.params.limit === 200 && requests.at(-1)?.params.limit === 68)
  await hub.close()
}
{
  const fake = createFakeAppServer()
  fake.on('thread/turns/list', () => NO_REPLY)
  const hub = createCodexHub(SETTINGS, { transportFactory: fake.transportFactory })
  await hub.ready
  const ctx = createItemContext({ cwd: SETTINGS.cwd, now: () => 100_000 })
  const history = createCodexTranscriptHistory({ hub, threadId: 'T', cwd: SETTINGS.cwd, ctx, response: { initialTurnsPage: { data: [turn('3'), turn('2')], nextCursor: 'older' } } })
  const initial = history.takeInitial()
  const seq = ctx.seq
  check('history seed: newest page replays oldest first and is consumed once', userTexts(initial).join(',') === 'prompt-2,prompt-3' && history.takeInitial().length === 0 && ctx.turn === 2)
  check('history prefetch: empty cache returns immediately without hiding older entry', history.capability.older().length === 0 && history.capability.hasOlder())
  const request = await fake.waitForRequest('thread/turns/list')
  check('history prefetch: full items and backwards cursor are requested', request.params.itemsView === 'full' && request.params.cursor === 'older' && request.params.sortDirection === 'desc')
  fake.reply(request.id, { data: [turn('2'), turn('1')], nextCursor: null })
  await tick()
  check('history turns: prefetched predecessor is available before display for rewind', history.turns.map(turn => turn.id).join(',') === '1,2,3' && history.previousTurnId('user-2') === '1')
  check('history record: still contains loaded turns only, not pending older display', userTexts(history.capability.record()!).join(',') === 'prompt-2,prompt-3')
  const older = history.capability.older()
  check('history older: a ready page is synchronous and overlap is deduplicated', userTexts(older).join(',') === 'prompt-1' && !history.capability.hasOlder() && history.capability.older().length === 0)
  check('history record: loaded events are chronological and do not alter live sequence', userTexts(history.capability.record()!).join(',') === 'prompt-1,prompt-2,prompt-3' && ctx.seq === seq)
  history.notification('turn/started', { threadId: 'T', turn: { id: '4', status: 'inProgress', startedAt: 102, items: [] } })
  history.notification('item/completed', { threadId: 'T', turnId: '4', item: { type: 'commandExecution', id: 'cmd-4', command: 'echo hi', status: 'completed', aggregatedOutput: 'full output', exitCode: 0, durationMs: 12, cwd: SETTINGS.cwd } })
  history.notification('turn/completed', { threadId: 'T', turn: { id: '4', status: 'completed', completedAt: 103, items: [{ type: 'commandExecution', id: 'cmd-4', aggregatedOutput: null }, { type: 'agentMessage', id: 'reply-4', text: 'finished', phase: 'final_answer' }] } })
  const result = history.capability.record()!.find(event => event.type === 'tool.result' && event.callId === 'cmd-4')
  check('history live: completed summary cannot erase full tool output', result?.type === 'tool.result' && result.text === 'full output' && history.turns.at(-1)?.status === 'completed')
  history.notification('item/started', { threadId: 'T', turnId: '4', item: { type: 'commandExecution', id: 'unsaved' } })
  history.notification('turn/completed', { threadId: 'child', turn: turn('foreign') })
  check('history live: transient/unrelated child facts do not enter durable record', !history.turns.some(turn => turn.id === 'foreign') && !history.capability.record()!.some(event => event.type === 'tool.call' && event.callId === 'unsaved'))
  history.reset({ initialTurnsPage: { data: [turn('replacement')], nextCursor: null } })
  check('history reset: paging/record reset without advancing live translator counters', userTexts(history.takeInitial()).join(',') === 'prompt-replacement' && userTexts(history.capability.record()!).join(',') === 'prompt-replacement' && ctx.seq === seq)
  history.close()
  check('history close: record/cache are invalidated and future older calls stay empty', history.capability.record() === undefined && !history.capability.hasOlder() && history.capability.older().length === 0)
  await hub.close()
}
{
  const fake = createFakeAppServer()
  fake.on('thread/turns/list', () => { throw new FakeRpcError(-32603, 'fixture unavailable') })
  const hub = createCodexHub(SETTINGS, { transportFactory: fake.transportFactory })
  await hub.ready
  const notices: AgentEvent[] = []
  const history = createCodexTranscriptHistory({ hub, threadId: 'T', cwd: SETTINGS.cwd, ctx: createItemContext({ cwd: SETTINGS.cwd }), response: { initialTurnsPage: { data: [turn('2')], nextCursor: 'older' } }, notice: event => notices.push(event) })
  await tick()
  check('history failure: first prefetch failure preserves the entry and cursor', history.capability.hasOlder())
  history.capability.older()
  await tick()
  history.capability.older()
  await tick()
  check('history failure: three attempts stop prefetch with one actionable notice', !history.capability.hasOlder() && notices.length === 1 && fake.requests.filter(request => request.method === 'thread/turns/list').length === 3)
  history.close()
  await hub.close()
}
{
  const fake = createFakeAppServer()
  fake.on('thread/turns/list', () => NO_REPLY)
  const hub = createCodexHub(SETTINGS, { transportFactory: fake.transportFactory })
  await hub.ready
  const history = createCodexTranscriptHistory({ hub, threadId: 'T', cwd: SETTINGS.cwd, ctx: createItemContext({ cwd: SETTINGS.cwd }), response: { initialTurnsPage: { data: [turn('old')], nextCursor: 'old-page' } } })
  const read = await fake.waitForRequest('thread/turns/list')
  history.reset({ initialTurnsPage: { data: [turn('new')], nextCursor: null } })
  fake.reply(read.id, { data: [turn('stale')], nextCursor: 'stale-page' })
  await tick()
  check('history reset: stale in-flight page cannot attach to the new record', history.turns.length === 1 && history.turns[0]?.id === 'new' && !history.capability.hasOlder())
  history.close()
  await hub.close()
}
{
  const { codexBackend, openCodexBackendSession } = await import('../src/backends/codex/backend.js')
  const { fileCodexChannels } = await import('../src/backends/codex/channels.js')
  const { createCoreSessionActions } = await import('../src/dsh-adapter/channel/core/sessions.js')
  const { createChannelOwner } = await import('../src/dsh-adapter/channel/owner.js')
  const { readListingSnapshot } = await import('../src/sessions/listSnapshot.js')
  const homeA = join(fakeHome, 'home-a'), sqliteA = join(fakeHome, 'sqlite-a')
  const homeB = join(fakeHome, 'home-b'), sqliteB = join(fakeHome, 'sqlite-b')
  const gate = join(fakeHome, 'version-gate')
  const versionProgram = join(fakeHome, 'version.cjs')
  const executable = join(fakeHome, process.platform === 'win32' ? 'version.cmd' : 'version')
  const quote = (value: string): string => "'" + value.replaceAll("'", "'\\''") + "'"
  // A controlled version response, never an actual Codex process. File signals
  // place a channel change inside the real executable-resolution await.
  writeFileSync(versionProgram, `
const fs = require('node:fs');
const path = require('node:path');
if (process.argv[2] !== '--version') process.exit(91);
const gate = process.env.CODEX_TEST_VERSION_GATE;
const done = () => process.stdout.write('codex-cli 0.177.4\\n');
if (!fs.existsSync(gate + '.armed')) done();
else {
  let released = false;
  const observer = fs.watch(path.dirname(gate), () => {
    if (!released && fs.existsSync(gate + '.release')) { released = true; observer.close(); done(); }
  });
  fs.writeFileSync(gate + '.ready', '1');
}
`)
  writeFileSync(executable, process.platform === 'win32'
    ? `@"${process.execPath}" "${versionProgram}" %*\r\n`
    : `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(versionProgram)} "$@"\n`, { mode: 0o755 })
  const saved = { CODEX_EXECUTABLE: process.env.CODEX_EXECUTABLE, CODEX_HOME: process.env.CODEX_HOME, CODEX_SQLITE_HOME: process.env.CODEX_SQLITE_HOME, CODEX_TEST_VERSION_GATE: process.env.CODEX_TEST_VERSION_GATE }
  const host = { cwd: fakeHome, dataDir: join(fakeHome, 'backend'), debug: () => {}, warn: () => {}, locale: () => 'en' as const }
  const channels = fileCodexChannels(host.dataDir)
  const sessions: Awaited<ReturnType<typeof openCodexBackendSession>>[] = []
  const owner = createChannelOwner()
  let holdLocal = false
  let localReceived!: () => void
  const localReady = new Promise<void>(resolve => { localReceived = resolve })
  const held: { readonly fake: ReturnType<typeof createFakeAppServer>; readonly id: number | string; readonly channel: string }[] = []
  const fakeFor = (id: string, home: string) => {
    const fake = createFakeAppServer({ initialize: { userAgent: 'catalog-capture-fixture', codexHome: home } })
    fake.on('config/read', () => ({ config: { model_provider: 'dshtui-' + id } }))
    fake.on('account/read', () => ({ account: null, requiresOpenaiAuth: false }))
    fake.on('thread/start', () => threadAnswer({ cwd: fakeHome, thread: { id: 'session-' + id, cwd: fakeHome, turns: [] } }))
    fake.on('thread/unsubscribe', () => ({}))
    fake.on('model/list', () => ({ data: [], nextCursor: null }))
    fake.on('thread/list', (params, request) => {
      if (!holdLocal) return { data: [row('row-' + id, { cwd: fakeHome })], nextCursor: null }
      held.push({ fake, id: request.id, channel: id })
      if (params.useStateDbOnly !== true) localReceived()
      return NO_REPLY
    })
    return fake
  }
  const a = fakeFor('a', homeA), b = fakeFor('b', homeB)
  const waitForFile = (file: string): Promise<void> => new Promise((resolve, reject) => {
    const observer = watch(dirname(file), () => { if (existsSync(file)) finish() })
    const timeout = setTimeout(() => { observer.close(); reject(new Error('version gate timed out')) }, 5000)
    function finish(): void { clearTimeout(timeout); observer.close(); resolve() }
    if (existsSync(file)) finish()
  })
  try {
    process.env.CODEX_EXECUTABLE = executable
    process.env.CODEX_HOME = homeA
    process.env.CODEX_SQLITE_HOME = sqliteA
    process.env.CODEX_TEST_VERSION_GATE = gate
    for (const [id, home, sqlite, fake] of [['a', homeA, sqliteA, a], ['b', homeB, sqliteB, b]] as const) {
      channels.save({ id, name: id, baseUrl: 'http://localhost:18801/v1', env: { CODEX_HOME: home, CODEX_SQLITE_HOME: sqlite } })
      channels.setActive(id)
      // Preserve the production catalog-runtime registration path.
      sessions.push(await openCodexBackendSession({ kind: 'create', cwd: fakeHome }, host, { hubDeps: { transportFactory: fake.transportFactory } }))
    }
    channels.setActive('a')
    const catalog = codexBackend.catalog!
    const key = catalog.snapshotKey!()!
    const forbidden = (): never => { throw new Error('unexpected non-listing action') }
    const { delegates } = createCoreSessionActions({
      owner, session: () => sessions[0]!, state: () => ({ cwd: fakeHome, ready: true, agentBindingGeneration: 0 }) as never,
      notify: forbidden, unavailable: forbidden, catalog, prefs: undefined, resumeCommand: undefined, resume: async () => forbidden(), canOpen: false,
    })
    holdLocal = true
    writeFileSync(gate + '.armed', '1')
    const listing = delegates.listSessions!()
    await waitForFile(gate + '.ready')
    channels.setActive('b')
    rmSync(gate + '.armed')
    writeFileSync(gate + '.release', '1')
    await Promise.race([localReady, listing.then(() => { throw new Error('listing completed before its gated local reply') })])
    channels.setActive('a')
    holdLocal = false
    for (const request of held) request.fake.reply(request.id, { data: [row('row-' + request.channel, { cwd: fakeHome })], nextCursor: null })
    const result = await listing
    const observed = {
      sourceUnchanged: catalog.snapshotKey!() === key,
      localSources: [...new Set(held.map(request => request.channel))],
      result: result.map(row => row.id), memory: delegates.cachedSessions!()?.map(row => row.id),
      disk: readListingSnapshot(key)?.map(row => row.id),
    }
    console.log('catalog capture observations', JSON.stringify(observed))
    assert.deepEqual(observed, { sourceUnchanged: true, localSources: ['a'], result: ['row-a'], memory: ['row-a'], disk: ['row-a'] }, 'a channel change during executable discovery cannot put B rows in an A snapshot')
    check('catalog capture: runtime preparation keeps the original store through both asynchronous gates', true)
  } finally {
    owner.dispose()
    for (const session of sessions) await session.dispose()
    await closeAllCodexHubs()
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(fakeHome, { recursive: true, force: true })
  }
}
{
  const { codexBackend, openCodexBackendSession } = await import('../src/backends/codex/backend.js')
  const { fileCodexChannels } = await import('../src/backends/codex/channels.js')
  const dir = mkdtempSync(join(tmpdir(), 'codex-catalog-source-'))
  const homeA = join(dir, 'home-a'), sqliteA = join(dir, 'sqlite-a')
  const homeB = join(dir, 'home-b'), sqliteB = join(dir, 'sqlite-b')
  const versionProgram = join(dir, 'version.cjs')
  const executable = join(dir, process.platform === 'win32' ? 'version.cmd' : 'version')
  const quote = (value: string): string => "'" + value.replaceAll("'", "'\\''") + "'"
  // This reports a fixture version only. App-server I/O always uses the fake
  // transport, including catalog preparation through the production registry.
  writeFileSync(versionProgram, "if (process.argv.length === 3 && process.argv[2] === '--version') process.stdout.write('codex-cli 0.177.4\\n'); else process.exitCode = 91;\n")
  writeFileSync(executable, process.platform === 'win32'
    ? `@"${process.execPath}" "${versionProgram}" %*\r\n`
    : `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(versionProgram)} "$@"\n`, { mode: 0o755 })
  const saved = { CODEX_EXECUTABLE: process.env.CODEX_EXECUTABLE, CODEX_HOME: process.env.CODEX_HOME, CODEX_SQLITE_HOME: process.env.CODEX_SQLITE_HOME }
  const host = { cwd: dir, dataDir: join(dir, 'backend'), debug: () => {}, warn: () => {}, locale: () => 'en' as const }
  const channels = fileCodexChannels(host.dataDir)
  const sessions: Awaited<ReturnType<typeof openCodexBackendSession>>[] = []
  const fakeFor = (id: string, home: string) => {
    const fake = createFakeAppServer({ initialize: { userAgent: 'catalog-fixture', codexHome: home } })
    fake.on('config/read', () => ({ config: { model_provider: 'dshtui-' + id } }))
    fake.on('account/read', () => ({ account: null, requiresOpenaiAuth: false }))
    fake.on('thread/start', () => threadAnswer({ cwd: dir, thread: { id: 'session-' + id, cwd: dir, turns: [] } }))
    fake.on('thread/unsubscribe', () => ({}))
    fake.on('model/list', () => ({ data: [], nextCursor: null }))
    fake.on('thread/list', () => ({ data: [row('row-' + id, { cwd: dir })], nextCursor: null }))
    return fake
  }
  const a = fakeFor('a', homeA), b = fakeFor('b', homeB)
  try {
    process.env.CODEX_EXECUTABLE = executable
    process.env.CODEX_HOME = homeA
    process.env.CODEX_SQLITE_HOME = sqliteA
    channels.save({ id: 'a', name: 'A', baseUrl: 'http://localhost:18801/v1', env: { CODEX_HOME: homeA, CODEX_SQLITE_HOME: sqliteA } })
    channels.save({ id: 'b', name: 'B', baseUrl: 'http://localhost:18802/v1', env: { CODEX_HOME: homeB, CODEX_SQLITE_HOME: sqliteB } })
    channels.setActive('a')
    // Supplying options.env/executable would bypass catalog-runtime registration.
    sessions.push(await openCodexBackendSession({ kind: 'create', cwd: dir }, host, { hubDeps: { transportFactory: a.transportFactory } }))
    const catalog = codexBackend.catalog!
    const keyA = catalog.snapshotKey!()
    channels.setActive('b')
    sessions.push(await openCodexBackendSession({ kind: 'create', cwd: dir }, host, { hubDeps: { transportFactory: b.transportFactory } }))
    assert.deepEqual([b.spawns[0]?.env.CODEX_HOME, b.spawns[0]?.env.CODEX_SQLITE_HOME], [homeB, sqliteB], 'the actual B launch uses the selected channel roots')
    const preparedBefore = b.requests.filter(request => request.method === 'config/read').length
    const firstB = await catalog.list({ allProjects: true })
    const extraPreparation = b.requests.filter(request => request.method === 'config/read').length - preparedBefore
    channels.setActive('a')
    await catalog.list({ allProjects: true })
    channels.setActive('b')
    const switchedB = await catalog.list({ allProjects: true })
    const keyB = catalog.snapshotKey!()
    const observed = {
      firstB: firstB.map(row => row.id), extraPreparation,
      switchedB: switchedB.map(row => row.id),
      sourceB: keyB === undefined ? undefined : JSON.parse(keyB) as unknown,
      isolatedSnapshot: keyA !== keyB,
    }
    console.log('catalog channel source observations', JSON.stringify(observed))
    assert.deepEqual(observed, {
      firstB: ['row-b'], extraPreparation: 0, switchedB: ['row-b'],
      sourceB: ['codex', homeB, sqliteB], isolatedSnapshot: true,
    }, 'catalog borrowing and snapshot identity follow the active channel store')
    check('catalog channel stores: A/B switches select the correct hub and snapshot without re-preparing an active B hub', true)
  } finally {
    for (const session of sessions) await session.dispose()
    await closeAllCodexHubs()
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(dir, { recursive: true, force: true })
  }
}
console.log('\nverify-codex-catalog-history OK (' + passed + ' checks)')
