/** Offline catalog events, safe windows, and the existing text-preview action.
 * Uses production readers over temporary transcripts; no SDK, agent, or network.
 * Run: node --import tsx/esm scripts/verify-session-preview.ts */
import './lib/default-lang-zh.mjs'
import assert from 'node:assert/strict'
import type { AgentEvent, AgentEventOf } from '../src/agent/events.js'
import { createCoreSessionActions } from '../src/dsh-adapter/channel/core/sessions.js'
import { createChannelOwner } from '../src/dsh-adapter/channel/owner.js'

let checks = 0
const user = (id: string, turn: number, text: string): AgentEventOf<'user.message'> =>
  ({ type: 'user.message', id, anchor: id, seq: turn * 10, turn, time: 100 + turn, source: 'user', text, blocks: [{ type: 'text', text }] })
const assistant = (id: string, turn: number, text: string): AgentEventOf<'assistant.message'> =>
  ({ type: 'assistant.message', anchor: id, attemptId: id, seq: turn * 10 + 1, turn, step: 1, time: 200 + turn, canonical: true, blocks: [{ type: 'text', text }] })
const call = (callId: string, turn: number): AgentEventOf<'tool.call'> =>
  ({ type: 'tool.call', seq: turn * 10 + 2, anchor: callId, turn, step: 1, callId, name: 'Read', argsJson: '{}', time: 300 + turn })
const result = (callId: string, turn: number): AgentEventOf<'tool.result'> =>
  ({ type: 'tool.result', seq: turn * 10 + 3, turn, step: 1, callId, isError: false, time: 400 + turn, text: 'read result', content: [{ type: 'text', text: 'read result' }] })
const start = (turn: number): AgentEvent => ({ type: 'turn.start', turn, origin: 'user', time: 100 + turn })
const end = (turn: number): AgentEvent => ({ type: 'turn.end', turn, reason: { kind: 'completed' }, time: 500 + turn })

const previewEvents: readonly AgentEvent[] = [
  user('old-user', 0, 'old question'), assistant('old-answer', 0, 'old answer'),
  user('user-one', 1, 'question one'), call('read-one', 1), result('read-one', 1),
  { ...assistant('child', 1, 'child text'), parentCallId: 'delegation' },
  { ...assistant('answer-one', 1, 'answer one'), blocks: [{ type: 'reasoning', text: 'hidden reasoning' }, { type: 'text', text: 'answer one' }] },
  user('user-two', 2, 'question two'), assistant('answer-two', 2, 'answer two'),
  { ...user('image-user', 3, ''), blocks: [{ type: 'image' }] },
  { ...assistant('answer-three', 3, 'provisional'), canonical: false },
  assistant('answer-three', 3, 'answer three'),
]
const owner = createChannelOwner()
const forbidden = (): never => { throw new Error('a text preview must not open or operate a session') }
let available = true
const { delegates } = createCoreSessionActions({
  owner, session: forbidden, state: forbidden, notify: forbidden, unavailable: forbidden,
  catalog: {
    list: async () => [],
    preview: async () => available ? { events: previewEvents, hasEarlier: true } : undefined,
  },
  prefs: undefined, resumeCommand: undefined, resume: async () => forbidden(), canOpen: false,
})
try {
  // This assertion reaches the existing production action before importing any
  // new helper: an unadapted catalog result fails as an object, not an import.
  assert.deepEqual(await delegates.previewSession!('preview-session'), [
    { role: 'user', text: 'question one', at: 101 },
    { role: 'assistant', text: 'answer one', at: 201 },
    { role: 'user', text: 'question two', at: 102 },
    { role: 'assistant', text: 'answer two', at: 202 },
    { role: 'user', text: '[图片]', at: 103 },
    { role: 'assistant', text: 'answer three', at: 203 },
  ], 'the existing browser receives its last six text exchanges from catalog events')
  checks += 1
  available = false
  assert.deepEqual(await delegates.previewSession!('unavailable-session'), [], 'an unavailable offline snapshot has no text preview and does not open a session')
  checks += 1
} finally {
  owner.dispose()
}

const { previewLimit, sessionPreview } = await import('../src/agent/session-preview.js')
const events: readonly AgentEvent[] = [
  start(0), user('earliest', 0, 'earlier history'), end(0),
  start(1), user('first', 1, 'first'), { type: 'step.start', turn: 1, step: 1 }, call('A', 1), { type: 'step.end', turn: 1, step: 1 }, end(1),
  start(2), user('second', 2, 'second'), { type: 'step.start', turn: 2, step: 1 }, call('B', 2), { type: 'step.end', turn: 2, step: 1 }, end(2),
  start(3), user('third', 3, 'third'), result('A', 1), result('B', 2), assistant('third-answer', 3, 'done'), end(3),
]
const window = sessionPreview(events, previewLimit(4), false)
assert.deepEqual(window, { events: events.slice(3), hasEarlier: true }, 'a small tail expands across both intersecting call/result intervals to existing turn starts')
assert.deepEqual(window.events.filter(event => event.type === 'tool.result').map(event => event.callId), ['A', 'B'], 'each recorded tool settlement occurs once')
checks += 2
assert.deepEqual(sessionPreview(events, previewLimit(), false), { events, hasEarlier: false }, 'a complete small history keeps the original event identities')
assert.equal(sessionPreview(events, previewLimit(), true).hasEarlier, true, 'a confirmed older source segment remains earlier than this local window')
checks += 2
const metadataPrefix: readonly AgentEvent[] = [{ type: 'model.changed', model: 'recorded-model', source: 'resume' }, start(4), user('only', 4, 'only visible turn'), end(4)]
assert.deepEqual(sessionPreview(metadataPrefix, previewLimit(1), false), { events: metadataPrefix.slice(1), hasEarlier: false }, 'omitted metadata alone does not claim earlier conversation')
checks += 1
for (const limit of [0, -1, 1.5, Infinity, NaN]) assert.throws(() => previewLimit(limit), RangeError, 'an event budget must be a finite positive integer')
checks += 1

const { verifyClaudeSessionPreview } = await import('./lib/claude-preview-checks.js')
const { verifyCodexSessionPreview } = await import('./lib/codex-preview-checks.js')
checks += await verifyClaudeSessionPreview()
checks += await verifyCodexSessionPreview()
console.log(`verify-session-preview OK (${checks} checks)`)
