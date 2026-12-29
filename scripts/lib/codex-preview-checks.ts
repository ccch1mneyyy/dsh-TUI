/** Offline catalog checks with disposable rollout files; never starts Codex.
 * Raw legacy/canonical fields and expected native items follow Codex 0.177.4,
 * 50c90d2e9294930c2a5ee77eb106498f1e2a096e: protocol/thread_history.rs and v2/item.rs.
 * The expected projection is source-derived, not an execution of the Rust reader. */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { zstdCompressSync } from 'node:zlib'
import type { AgentEvent } from '../../src/agent/events.js'
import { createCodexCatalog } from '../../src/backends/codex/catalog.js'
import { createItemContext } from '../../src/backends/codex/translate/items.js'
import { replayTurns } from '../../src/backends/codex/translate/replay.js'

type Preview = { readonly events: readonly AgentEvent[]; readonly hasEarlier: boolean }
const previewOf = (value: unknown): Preview => {
  assert.ok(value !== null && typeof value === 'object' && 'events' in value && Array.isArray(value.events))
  assert.ok('hasEarlier' in value && typeof value.hasEarlier === 'boolean')
  return value as Preview
}
const keys = (events: readonly AgentEvent[]): unknown[] => events.flatMap<unknown>(event => {
  if (event.type === 'user.message') return [{ type: event.type, id: event.id, anchor: event.anchor, text: event.text }]
  if (event.type === 'assistant.message') return [{ type: event.type, attemptId: event.attemptId, anchor: event.anchor, blocks: event.blocks }]
  if (event.type === 'tool.call' || event.type === 'tool.result') return [{ type: event.type, callId: event.callId }]
  return []
})
// Keep lifecycle positions and sequence numbers too: a shorter replay must not
// renumber the retained transcript when the App later replaces it by identity.
const identities = (events: readonly AgentEvent[]): unknown[] => events.map(event => [
  event.type,
  'id' in event ? event.id : undefined,
  'anchor' in event ? event.anchor : undefined,
  'seq' in event ? event.seq : undefined,
  'turn' in event ? event.turn : undefined,
  'step' in event ? event.step : undefined,
  'attemptId' in event ? event.attemptId : undefined,
  'callId' in event ? event.callId : undefined,
  'parentCallId' in event ? event.parentCallId : undefined,
  'userMessageId' in event ? event.userMessageId : undefined,
])

export async function verifyCodexSessionPreview(): Promise<number> {
  let passed = 0
  const check = (label: string, ok: boolean): void => { assert.ok(ok, label); passed += 1; console.log('PASS ' + label) }
  const dir = mkdtempSync(join(tmpdir(), 'codex-preview-'))
  const home = join(dir, 'home'), cwd = join(dir, 'project')
  const folder = join(home, 'sessions', '2026', '01', '02')
  mkdirSync(folder, { recursive: true }); mkdirSync(cwd)
  const previousHome = process.env.CODEX_HOME
  process.env.CODEX_HOME = home
  const ids = { legacy: '11111111-1111-4111-8111-111111111111', paginated: '22222222-2222-4222-8222-222222222222' }
  const timestamp = '2026-01-02T03:04:05.000Z'
  const meta = (id: string, history_mode: string, extra: Record<string, unknown> = {}) => ({
    timestamp, type: 'session_meta', payload: { id, session_id: id, timestamp, cwd, originator: 'preview-fixture', cli_version: '0.177.4', source: 'cli', model_provider: 'openai', history_mode, ...extra },
  })
  const event = (type: string, payload: Record<string, unknown>) => ({ timestamp, type: 'event_msg', payload: { type, ...payload } })
  const start = (turn_id: string, started_at: number) => event('task_started', { turn_id, started_at, model_context_window: 128000 })
  const end = (turn_id: string, completed_at: number) => event('task_complete', { turn_id, completed_at, last_agent_message: 'done' })
  const user = (message: string, client_id?: string) => event('user_message', { message, images: [], local_images: [], text_elements: [], ...(client_id === undefined ? {} : { client_id }) })
  const agent = (message: string) => event('agent_message', { message, phase: 'final_answer' })
  const command = { command: ['echo', 'preview'], cwd: pathToFileURL(cwd).href, parsed_cmd: [], source: 'agent' }
  const legacy = [
    meta(ids.legacy, 'legacy'), start('older', 100), user('older question'), agent('older answer'), end('older', 101),
    start('latest', 200), user('latest question', 'client-latest'), event('agent_reasoning', { text: 'thinking' }), agent('before tool'),
    event('exec_command_begin', { ...command, call_id: 'call-preview', turn_id: 'latest', started_at_ms: 200010 }),
    event('exec_command_end', { ...command, call_id: 'call-preview', turn_id: 'latest', completed_at_ms: 200011, aggregated_output: 'preview\n', exit_code: 0, duration: { secs: 0, nanos: 1000000 }, status: 'completed' }),
    agent('after tool'), end('latest', 201),
  ]
  const canonical = (turn_id: string, item: Record<string, unknown>) => event('item_completed', { thread_id: ids.paginated, turn_id, item, completed_at_ms: 200011 })
  const input = (text: string) => [{ type: 'text', text, text_elements: [] }]
  const paginated = [
    meta(ids.paginated, 'paginated'), start('older', 100),
    canonical('older', { type: 'UserMessage', id: 'older-user', content: input('older question') }),
    canonical('older', { type: 'AgentMessage', id: 'older-agent', content: [{ type: 'Text', text: 'older answer' }], phase: 'final_answer' }), end('older', 101),
    start('latest', 200),
    canonical('latest', { type: 'UserMessage', id: 'latest-user', client_id: 'client-latest', content: input('latest question') }),
    canonical('latest', { type: 'Reasoning', id: 'latest-reasoning', summary_text: ['thinking'], raw_content: [] }),
    canonical('latest', { type: 'AgentMessage', id: 'before-agent', content: [{ type: 'Text', text: 'before tool' }], phase: 'final_answer' }),
    canonical('latest', { type: 'CommandExecution', id: 'call-preview', ...command, status: 'completed', aggregated_output: 'preview\n', exit_code: 0, duration: { secs: 0, nanos: 1000000 } }),
    canonical('latest', { type: 'AgentMessage', id: 'after-agent', content: [{ type: 'Text', text: 'after tool' }], phase: 'final_answer' }), end('latest', 201),
  ]
  const native = (mode: keyof typeof ids) => {
    const id = (index: number, canonical: string) => mode === 'legacy' ? `item-${index}` : canonical
    const message = (itemId: string, text: string) => ({ type: 'agentMessage', id: itemId, text, phase: 'final_answer' })
    return [
      { id: 'older', status: 'completed', startedAt: 100, completedAt: 101, items: [
        { type: 'userMessage', id: id(1, 'older-user'), content: input('older question') }, message(id(2, 'older-agent'), 'older answer'),
      ] },
      { id: 'latest', status: 'completed', startedAt: 200, completedAt: 201, items: [
        { type: 'userMessage', id: id(3, 'latest-user'), clientId: 'client-latest', content: input('latest question') },
        { type: 'reasoning', id: id(4, 'latest-reasoning'), summary: ['thinking'], content: [] }, message(id(5, 'before-agent'), 'before tool'),
        { type: 'commandExecution', id: 'call-preview', command: 'echo preview', cwd, source: 'agent', status: 'completed', commandActions: [], aggregatedOutput: 'preview\n', exitCode: 0, durationMs: 1 },
        message(id(6, 'after-agent'), 'after tool'),
      ] },
    ]
  }
  const pathOf = (id: string) => join(folder, `rollout-2026-01-02T03-04-05-${id}.jsonl`)
  const paths = { legacy: pathOf(ids.legacy), paginated: pathOf(ids.paginated) }
  const save = (path: string, rows: readonly unknown[]): void => { writeFileSync(path, rows.map(row => JSON.stringify(row)).join('\n') + '\n') }
  save(paths.legacy, legacy); save(paths.paginated, paginated)
  let acquisitions = 0
  const catalog = createCodexCatalog({ cwd: () => cwd, acquire: async () => {
    acquisitions += 1
    throw new Error('offline preview attempted to acquire an app-server')
  } })
  try {
    for (const mode of ['legacy', 'paginated'] as const) {
      const preview = previewOf(await catalog.preview!(ids[mode]))
      // `native(mode)` independently reconstructs the items of this exact
      // saved fixture using the pinned Rust reader's rules; replayTurns is
      // the production formal replay. No real Codex/Rust reader runs here.
      const expected = replayTurns(native(mode), createItemContext({ cwd }))
      check(`${mode} preview: local rollout uses the same user/assistant/tool identities as native replay`, JSON.stringify(keys(preview.events)) === JSON.stringify(keys(expected))
        && JSON.stringify(identities(preview.events)) === JSON.stringify(identities(expected)))
      check(`${mode} preview: complete small history is not reported as truncated`, preview.hasEarlier === false)
      const resultAt = expected.findIndex(event => event.type === 'tool.result')
      const small = previewOf(await catalog.preview!(ids[mode], { limit: expected.length - resultAt }))
      check(`${mode} preview: a cut inside the latest tool pair retains its turn and reports the older turn`, small.hasEarlier && small.events[0]?.type === 'turn.start'
        && small.events.filter(event => event.type === 'tool.call' && event.callId === 'call-preview').length === 1
        && small.events.filter(event => event.type === 'tool.result' && event.callId === 'call-preview').length === 1
        && !small.events.some(event => event.type === 'user.message' && event.text === 'older question'))
      check(`${mode} preview: the window's exact event identity sequence is a suffix of formal replay of the same rollout`, small.events.length > 0 && small.events.length < expected.length
        && JSON.stringify(identities(small.events)) === JSON.stringify(identities(expected.slice(-small.events.length))))
    }
    // The same file's unfinished prefix is not a failed, completed turn.
    const begin = legacy.findIndex(row => row.type === 'event_msg' && 'type' in row.payload && row.payload.type === 'exec_command_begin')
    save(paths.legacy, legacy.slice(0, begin + 1))
    const running = previewOf(await catalog.preview!(ids.legacy))
    check('preview: an unfinished command tail stays unpaired in its running turn', running.events.some(event => event.type === 'tool.call' && event.callId === 'call-preview')
      && !running.events.some(event => event.type === 'tool.result' && event.callId === 'call-preview')
      && !running.events.some(event => event.type === 'turn.end' && event.turn === 2))
    // An implicit turn has an upstream default status, not recorded terminal
    // evidence. Re-read successive snapshots of the same physical rollout.
    const implicitUser = [meta(ids.legacy, 'legacy'), user('implicit question')]
    save(paths.legacy, implicitUser)
    const userOnly = await catalog.preview!(ids.legacy)
    const implicitBegin = [...implicitUser, event('exec_command_begin', { ...command, call_id: 'call-preview', turn_id: 'rollout-1', started_at_ms: 200010 })]
    save(paths.legacy, implicitBegin)
    const beginOnly = await catalog.preview!(ids.legacy)
    const implicitTurnEnded = [...implicitBegin, end('rollout-1', 201)]
    save(paths.legacy, implicitTurnEnded)
    const turnEndedBeforeCommand = await catalog.preview!(ids.legacy)
    save(paths.legacy, [...implicitTurnEnded,
      event('exec_command_end', { ...command, call_id: 'call-preview', turn_id: 'rollout-1', completed_at_ms: 200011, aggregated_output: 'preview\n', exit_code: 0, duration: { secs: 0, nanos: 1000000 }, status: 'completed' }),
    ])
    const implicitClosed = previewOf(await catalog.preview!(ids.legacy))
    const implicitExpected = replayTurns([{ id: 'rollout-1', status: 'completed', completedAt: 201, items: [
      { type: 'userMessage', id: 'item-1', content: input('implicit question') },
      { type: 'commandExecution', id: 'call-preview', command: 'echo preview', cwd, source: 'agent', status: 'completed', commandActions: [], aggregatedOutput: 'preview\n', exitCode: 0, durationMs: 1 },
    ] }], createItemContext({ cwd }))
    check('preview: a command end arriving after turn completion restores one pair with formal replay identities',
      implicitClosed.events.filter(event => event.type === 'tool.call' && event.callId === 'call-preview').length === 1
      && implicitClosed.events.filter(event => event.type === 'tool.result' && event.callId === 'call-preview' && !event.isError).length === 1
      && JSON.stringify(identities(implicitClosed.events)) === JSON.stringify(identities(implicitExpected)))
    console.log('Codex implicit EOF snapshots:', JSON.stringify({ userOnlyUnavailable: userOnly === undefined, beginOnlyUnavailable: beginOnly === undefined, turnEndedBeforeCommandUnavailable: turnEndedBeforeCommand === undefined }))
    check('preview: implicit user-only EOF is unavailable without terminal evidence', userOnly === undefined)
    check('preview: implicit command-begin EOF is unavailable without a settlement', beginOnly === undefined)
    check('preview: turn completion cannot stand in for an absent command settlement', turnEndedBeforeCommand === undefined)
    // A later completed turn cannot close an earlier still-running turn.
    const overlapping = [
      meta(ids.legacy, 'legacy'), start('overlap-first', 100), user('first question'),
      event('exec_command_begin', { ...command, call_id: 'call-overlap', turn_id: 'overlap-first', started_at_ms: 100010 }),
      start('overlap-next', 200), user('second question'), end('overlap-next', 201),
    ]
    save(paths.legacy, overlapping)
    check('preview: a nonfinal running turn is unavailable before another turn can settle its pending call',
      await catalog.preview!(ids.legacy) === undefined)
    // Late records in the same file can satisfy the replay precondition.
    save(paths.legacy, [...overlapping,
      event('exec_command_end', { ...command, call_id: 'call-overlap', turn_id: 'overlap-first', completed_at_ms: 100011, aggregated_output: 'preview\n', exit_code: 0, duration: { secs: 0, nanos: 1000000 }, status: 'completed' }),
      end('overlap-first', 101),
    ])
    const settledOverlap = previewOf(await catalog.preview!(ids.legacy))
    check('preview: late earlier completion restores separate turns and one recorded successful settlement',
      JSON.stringify(settledOverlap.events.flatMap(event => event.type === 'user.message' ? [[event.text, event.turn]] : []))
        === JSON.stringify([['first question', 1], ['second question', 2]])
      && settledOverlap.events.filter(event => event.type === 'tool.result' && event.callId === 'call-overlap').length === 1
      && settledOverlap.events.some(event => event.type === 'tool.result' && event.callId === 'call-overlap' && !event.isError))
    save(paths.paginated, [meta(ids.paginated, 'paginated', { history_base: { thread_id: ids.legacy, end_ordinal_exclusive: 3, end_byte_offset: 100 } }), ...paginated.slice(1)])
    check('preview: unhandled inherited history is unavailable instead of a false empty transcript', await catalog.preview!(ids.paginated) === undefined)
    check('preview: a missing local session is unavailable without starting a runtime', await catalog.preview!('33333333-3333-4333-8333-333333333333') === undefined)
    check('preview: all local reads avoid acquiring an app-server', acquisitions === 0)
    // The same bytes in native compressed storage retain the same identities.
    rmSync(paths.paginated)
    const compressed = paths.paginated + '.zst'
    const encode = (rows: readonly unknown[]): string => rows.map(row => JSON.stringify(row)).join('\n') + '\n'
    writeFileSync(compressed, zstdCompressSync(Buffer.from(encode(paginated))))
    const zipped = previewOf(await catalog.preview!(ids.paginated))
    check('preview: the same compressed rollout preserves formal replay identities', JSON.stringify(identities(zipped.events)) === JSON.stringify(identities(replayTurns(native('paginated'), createItemContext({ cwd })))))
    // Both are valid JSONL: the first has a large metadata string, the second
    // only trailing whitespace. Sparse NUL-filled files would be a false RED.
    writeFileSync(compressed, zstdCompressSync(Buffer.from(encode([
      meta(ids.paginated, 'paginated', { base_instructions: { text: ' '.repeat(1024 * 1024) } }), ...paginated.slice(1),
    ]))))
    const largeHeader = await catalog.preview!(ids.paginated)
    writeFileSync(compressed, zstdCompressSync(Buffer.from(encode(paginated) + ' '.repeat(64 * 1024 * 1024))))
    const largeBody = await catalog.preview!(ids.paginated)
    console.log('Codex preview decoded read limits:', JSON.stringify({ headerUnavailable: largeHeader === undefined, bodyUnavailable: largeBody === undefined }))
    check('preview: decoded headers over 1 MiB and whole files over 64 MiB are unavailable', largeHeader === undefined && largeBody === undefined)
    rmSync(compressed)
    // The production backend captures this host before detection completes.
    // A nonexistent executable prevents a real agent or app-server startup.
    const { codexBackend } = await import('../../src/backends/codex/backend.js')
    const { fileCodexChannels } = await import('../../src/backends/codex/channels.js')
    const channelHome = join(dir, 'channel-home'), channelDir = join(dir, 'channels')
    const channelFolder = join(channelHome, 'sessions', '2026', '01', '02')
    mkdirSync(channelFolder, { recursive: true })
    save(join(channelFolder, `rollout-2026-01-02T03-04-05-${ids.legacy}.jsonl`), [
      meta(ids.legacy, 'legacy'), start('channel-turn', 300), user('channel-owned question'), end('channel-turn', 301),
    ])
    const channels = fileCodexChannels(channelDir)
    channels.save({ id: 'preview-home', name: 'Preview home', baseUrl: 'https://example.invalid/v1', tokenRef: 'fixture-token-ref', env: { CODEX_HOME: channelHome } })
    channels.setActive('preview-home')
    const previousExecutable = process.env.CODEX_EXECUTABLE
    process.env.CODEX_EXECUTABLE = join(dir, 'missing-codex')
    let tokenReads = 0
    const noToken = (): never => { tokenReads += 1; throw new Error('offline preview read a credential') }
    try {
      await codexBackend.detect!({ cwd, dataDir: channelDir, locale: () => 'zh', debug: () => {}, warn: () => {},
        tokenStore: { read: noToken, write: noToken, erase: noToken, declared: noToken } })
      const setupTokenReads = tokenReads // Detection may ask the throwing fake store; preview must not.
      const selected = previewOf(await codexBackend.catalog.preview!(ids.legacy))
      const messages = selected.events.flatMap(event => event.type === 'user.message' ? [event.text] : [])
      console.log('Codex preview selected home messages:', JSON.stringify({ messages, setupTokenReads, previewTokenReads: tokenReads - setupTokenReads }))
      check('preview: the active channel home wins over the ambient store for the same session ID', messages.length === 1 && messages[0] === 'channel-owned question')
      check('preview: locating a channel rollout does not read credentials', tokenReads === setupTokenReads)
    } finally {
      if (previousExecutable === undefined) delete process.env.CODEX_EXECUTABLE
      else process.env.CODEX_EXECUTABLE = previousExecutable
    }
  } finally {
    if (previousHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previousHome
    rmSync(dir, { recursive: true, force: true })
    console.log(`Codex preview app-server acquisitions: ${acquisitions}`)
  }
  return passed
}
