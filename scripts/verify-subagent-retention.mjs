/** Run after compile: node --expose-gc scripts/verify-subagent-retention.mjs */
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { SubagentActivityStore } from '../lib/types/dsh-adapter/subagents.js'

function recordResult(store, id, content, isError = false) {
  store.onSessionEvent(id, { type: 'tool/call', data: { callId: id, name: 'read' } })
  store.onSessionEvent(id, { type: 'tool/result', data: { message: { source: { callId: id }, content, isError } } })
}

const routes = new SubagentActivityStore()
routes.onSpawned('a')
routes.onSpawned('b')
const keys = [{}, Object.create(null), () => {}, 'session-b', 0, false, NaN, 1n, Symbol('session')]
for (const key of keys) {
  routes.linkSession('a', key)
  assert.equal(routes.getSubagentIdBySession(key), 'a')
  routes.linkSession('b', key)
  assert.equal(routes.getSubagentIdBySession(key), 'b')
}
for (const key of [null, undefined]) {
  routes.linkSession('b', key)
  assert.equal(routes.getSubagentIdBySession(key), undefined)
}
assert.equal(routes.get('b').sessionId, 'session-b')
routes.reset()
for (const key of keys) assert.equal(routes.getSubagentIdBySession(key), undefined)

const previews = new SubagentActivityStore()
for (const [id, content, expected] of [
  ['blocks', [{ text: ' one\n' }, { type: 'image' }, { text: '\t two ' }], 'one two'],
  ['empty', [{ text: ' \t\n' }], undefined],
  ['exact', 'x'.repeat(80), 'x'.repeat(80)],
  ['split', 'x'.repeat(79) + '😀', 'x'.repeat(79) + '\ud83d…'],
  ['error', [{ text: '\udc00\n detail' }], '\udc00 detail'],
]) {
  previews.onSpawned(id)
  recordResult(previews, id, content, id === 'error')
  const call = previews.get(id).toolCalls[0]
  assert.equal(id === 'error' ? call.error : call.resultPreview, expected)
}

// Keep the cards live while measuring, but let each session handle and result
// leave scope. Each cohort supplies 16 MiB of distinct, flat JS strings.
function finishChild(store, index, mode) {
  const id = String(index)
  const text = Array(2048).fill(id.padStart(128, 'x')).join('')
  store.onSpawned(id)
  if (mode === 'session') store.linkSession(id, { text })
  // A short input can itself be a slice of a large result.
  const result = mode === 'short-result' ? text.slice(0, 80) : text
  recordResult(store, id, [{ text: mode === 'session' ? 'ok' : result }])
  store.onCompleted(id)
}

async function heapUsed() {
  await setImmediate()
  global.gc()
  return process.memoryUsage().heapUsed
}

const deltas = {}
for (const [mode, expected] of [['session', 'ok'], ['result', 'x'.repeat(80) + '…'], ['short-result', 'x'.repeat(80)]]) {
  const store = new SubagentActivityStore()
  const before = await heapUsed()
  for (let i = 0; i < 64; i++) finishChild(store, i, mode)
  deltas[mode] = (await heapUsed()) - before
  const cards = store.snapshot()
  assert.equal(cards.length, 64)
  for (const card of cards) {
    assert.equal(card.status, 'completed')
    assert.equal(card.toolCalls.length, 1)
    assert.equal(card.toolCalls[0].resultPreview, expected)
  }
}
console.log('Retained heap growth (bytes):', deltas)
for (const [mode, delta] of Object.entries(deltas)) {
  assert.ok(delta < 8 * 1024 * 1024, `${mode}: retained at least half of the discarded payloads`)
}
