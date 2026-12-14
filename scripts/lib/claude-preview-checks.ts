/** Local JSONL preview through the production catalog; no SDK or agent.
 * Called by verify-session-preview.ts. The SDK seam fails on any access. */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentEvent } from '../../src/agent/events.js'
import { createClaudeCatalog } from '../../src/backends/claude/catalog.js'
import { replayClaudeTranscript } from '../../src/backends/claude/replay.js'
import { olderSlice, readTranscriptEntries } from '../../src/backends/claude/transcript-file.js'

function identities(events: readonly AgentEvent[]): unknown[] {
  return events.flatMap((event): unknown[] => {
    switch (event.type) {
      case 'user.message': return [[event.type, event.id, event.anchor]]
      case 'assistant.message': return [[event.type, event.attemptId, event.anchor]]
      case 'tool.call': return [[event.type, event.callId, event.anchor]]
      case 'tool.result': return [[event.type, event.callId]]
      default: return []
    }
  })
}

export async function verifyClaudeSessionPreview(): Promise<number> {
  const fixtureDir = mkdtempSync(join(tmpdir(), 'dsh-claude-preview-'))
  const previousConfig = process.env.CLAUDE_CONFIG_DIR
  const cwd = join(fixtureDir, 'working directory')
  // Directory encoding belongs to the CLI, not the preview reader.
  const project = join(fixtureDir, 'projects', 'opaque 项目')
  const sessionId = 'preview-main'
  const path = join(project, `${sessionId}.jsonl`)
  let checks = 0
  const check = (value: unknown, label: string): void => { assert.ok(value, label); checks += 1 }
  const same = (actual: unknown, expected: unknown, label: string): void => { assert.deepEqual(actual, expected, label); checks += 1 }
  let sdkLoads = 0
  const catalog = createClaudeCatalog({
    cwd: () => cwd,
    loadSdk: async () => { sdkLoads += 1; throw new Error(`offline Claude preview attempted SDK load (${sdkLoads})`) },
  })
  let clock = Date.UTC(2026, 11, 14)
  const row = (uuid: string, parentUuid: string | null, type: string, message: unknown, extra: Record<string, unknown> = {}) => ({
    sessionId, cwd, uuid, parentUuid, type, isSidechain: false,
    timestamp: new Date(clock += 1000).toISOString(),
    ...(message === undefined ? {} : { message }), ...extra,
  })
  const user = (uuid: string, parent: string | null, content: unknown, extra: Record<string, unknown> = {}) =>
    row(uuid, parent, 'user', { role: 'user', content }, extra)
  const assistant = (uuid: string, parent: string, id: string, content: unknown, extra: Record<string, unknown> = {}) =>
    row(uuid, parent, 'assistant', { role: 'assistant', id, model: 'fixture-model', content }, extra)
  const text = (value: string) => [{ type: 'text', text: value }]
  const oldUser = user('old-user', null, 'older prompt')
  const oldAnswer = assistant('old-answer', 'old-user', 'msg-old', text('older answer'))
  const kept = assistant('kept', 'old-answer', 'msg-kept', text('preserved answer'))
  const boundary = row('boundary', null, 'system', undefined, {
    subtype: 'compact_boundary', logicalParentUuid: 'kept',
    compactMetadata: { preservedMessages: { anchorUuid: 'summary', uuids: ['kept'] } },
  })
  const summary = user('summary', 'boundary', 'compacted history', { isCompactSummary: true })
  const prompt = user('current-user', 'summary', 'read the file')
  const attachment = row('attachment', 'current-user', 'attachment', undefined, { attachment: { type: 'noise' } })
  const call = assistant('call', 'attachment', 'msg-call', [{ type: 'tool_use', id: 'toolu-read', name: 'Read', input: { file_path: join(cwd, 'a.txt') } }])
  const result = user('result', 'call', [{ type: 'tool_result', tool_use_id: 'toolu-read', content: 'file text' }])
  const answer = assistant('answer', 'result', 'msg-answer', text('current answer'))
  const child = assistant('child', 'answer', 'msg-child', text('child output'), { isSidechain: true })
  const entries = [oldUser, oldAnswer, kept, boundary, summary, prompt, attachment, call, result, answer, child,
    { type: 'custom-title', sessionId, customTitle: 'preview fixture' }]
  const write = (values: readonly unknown[]): void => { writeFileSync(path, values.map(value => JSON.stringify(value)).join('\n') + '\n') }
  try {
    process.env.CLAUDE_CONFIG_DIR = fixtureDir
    mkdirSync(project, { recursive: true })
    write(entries)
    const preview = await catalog.preview!(sessionId, { cwd })
    check(preview !== undefined, 'Claude preview reads a local transcript without loading the optional SDK')
    assert.ok(preview)

    // Read the same physical JSONL through the existing history parser/replayer.
    // The fixture's known tail is independent of the new preview selector.
    const parsed = readTranscriptEntries(path).entries
    const byUuid = new Map(parsed.filter(entry => typeof entry.uuid === 'string').map(entry => [entry.uuid as string, entry]))
    const chain = olderSlice(byUuid, { end: 'answer', exclude: new Set() }, Number.MAX_SAFE_INTEGER).entries
    const replayed = replayClaudeTranscript(chain, { cwd }).events
    same(identities(preview.events), identities(replayed), 'the same JSONL keeps formal replay ids and anchors, including preserved content')
    check(preview.hasEarlier, 'a visible compacted segment reports earlier recorded history')
    check(preview.events.filter(event => event.type === 'tool.call' && event.callId === 'toolu-read').length === 1
      && preview.events.filter(event => event.type === 'tool.result' && event.callId === 'toolu-read').length === 1,
    'one recorded call has exactly one settlement')
    check(!preview.events.some(event => event.type === 'assistant.message' && ['msg-old', 'msg-child'].includes(event.attemptId ?? '')),
      'compacted-away and child messages do not enter the preview')

    const start = replayed.findLastIndex(event => event.type === 'turn.start' && event.origin === 'user')
    assert.ok(start >= 0)
    const limited = await catalog.preview!(sessionId, { cwd, limit: replayed.length - start - 1 })
    assert.ok(limited)
    const limitedIds = identities(limited.events)
    const replayIds = identities(replayed)
    check(limitedIds.length > 0 && limitedIds.length < replayIds.length, 'the explicit event budget produces a nonempty tail')
    same(limitedIds, replayIds.slice(-limitedIds.length), 'ADD15: preview event ids are a suffix of formal replay of the same Claude JSONL')
    check(limited.events.filter(event => event.type === 'tool.call' && event.callId === 'toolu-read').length === 1
      && limited.events.filter(event => event.type === 'tool.result' && event.callId === 'toolu-read').length === 1 && limited.hasEarlier,
    'the narrowed tail keeps its call/result pair and reports omitted earlier content')

    same(await catalog.preview!('missing-local-session', { cwd }), undefined, 'missing local history is unavailable, not an empty preview')
    const duplicate = join(fixtureDir, 'projects', 'other-project')
    mkdirSync(duplicate)
    writeFileSync(join(duplicate, `${sessionId}.jsonl`), entries.map(value => JSON.stringify(value)).join('\n') + '\n')
    same(await catalog.preview!(sessionId, { cwd }), undefined, 'multiple physical candidates are not resolved by guessed encoding or mtime')
    rmSync(duplicate, { recursive: true, force: true })
    write([user('broken', 'missing-parent', 'not a complete chain')])
    same(await catalog.preview!(sessionId, { cwd }), undefined, 'a missing parent is not trusted partial history')
    write([user('cycle-user', 'cycle-answer', 'cycle'), assistant('cycle-answer', 'cycle-user', 'cycle-message', text('cycle'))])
    same(await catalog.preview!(sessionId, { cwd }), undefined, 'a cyclic chain is unavailable')
    writeFileSync(path, '')
    same(await catalog.preview!(sessionId, { cwd }), { events: [], hasEarlier: false }, 'a unique empty file is known empty history')
    truncateSync(path, 64 * 1024 * 1024 + 1)
    same(await catalog.preview!(sessionId, { cwd }), undefined, 'ADD15: a transcript larger than 64 MiB is unavailable')
    check(sdkLoads === 0, 'every offline preview path leaves the SDK seam untouched')
    return checks
  } finally {
    if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previousConfig
    rmSync(fixtureDir, { recursive: true, force: true })
  }
}
