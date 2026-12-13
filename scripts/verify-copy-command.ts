/**
 * `/copy [N]` regression: argument parsing, per-turn reply extraction, and
 * the folded-record restore path.
 *
 * The feature's contract:
 *   - `/copy` addresses the latest assistant REPLY, `/copy N` the Nth-latest
 *     (1 = latest); the argument is a positive decimal integer, never coerced;
 *   - a reply is one TURN: an assistant narration followed by tool calls and
 *     a final answer yields the final answer alone;
 *   - reasoning, tool cards, notices and empty steps are not copy sources;
 *   - a streaming reply is refused, a folded reply is restored once and then
 *     either copied in full or refused (never pasted as its 200-char preview);
 *   - a non-folded copy never touches the transcript restore path.
 *
 * Run: node --import tsx/esm scripts/verify-copy-command.ts
 */
import assert from 'node:assert/strict'
import type { ChatRow } from '../src/adapter/ports/channel-view.js'
import { assistantReplies, parseCopyCount, resolveCopyReply } from '../src/channel/copy-reply.js'
import { LOCAL_COMMANDS, supportedLocalCommandNames } from '../src/commands.js'

let failures = 0

function check(name: string, run: () => void): void {
  try {
    run()
    console.log(`PASS  ${name}`)
  } catch (error) {
    failures += 1
    console.error(`FAIL  ${name}`)
    console.error(error instanceof Error ? error.message : String(error))
  }
}

function row(
  id: number,
  kind: ChatRow['kind'],
  text: string,
  extra: Partial<ChatRow> = {},
): ChatRow {
  return { id, kind, text, ...extra }
}

// --- catalog ----------------------------------------------------------------

check('copy is a built-in command every backend serves', () => {
  assert.ok(LOCAL_COMMANDS.some(command => command.name === 'copy'))
  assert.ok(supportedLocalCommandNames({ dsh: true, has: () => true }).includes('copy'))
  assert.ok(supportedLocalCommandNames({ dsh: false, has: () => false }).includes('copy'))
})

// --- argument parsing -------------------------------------------------------

check('parseCopyCount: absent or blank means the latest reply', () => {
  assert.equal(parseCopyCount(''), 1)
  assert.equal(parseCopyCount('   '), 1)
})

check('parseCopyCount: positive decimal integers, surrounding space allowed', () => {
  assert.equal(parseCopyCount('1'), 1)
  assert.equal(parseCopyCount(' 12 '), 12)
  assert.equal(parseCopyCount('007'), 7)
})

check('parseCopyCount: rejects zero, signs, fractions, junk and overflow', () => {
  for (const raw of ['0', '-1', '+1', '1.5', 'abc', '1 2', '1e3', '99999999999999999999']) {
    assert.equal(parseCopyCount(raw), undefined, `expected ${JSON.stringify(raw)} to be rejected`)
  }
})

// --- per-turn extraction ----------------------------------------------------

check('assistantReplies: empty transcript has no reply', () => {
  assert.deepEqual(assistantReplies([]), [])
})

check('assistantReplies: one turn keeps the final answer after tool calls', () => {
  const replies = assistantReplies([
    row(0, 'user', 'q1'),
    row(1, 'assistant', 'let me look'),
    row(2, 'tool', ''),
    row(3, 'assistant', 'the answer'),
    row(4, 'turn-summary', ''),
  ])
  assert.deepEqual(replies.map(reply => reply.text), ['the answer'])
})

check('assistantReplies: a trailing empty assistant step does not erase the answer', () => {
  const replies = assistantReplies([
    row(0, 'user', 'q'),
    row(1, 'assistant', 'answer'),
    row(2, 'tool', ''),
    row(3, 'assistant', ''),
  ])
  assert.deepEqual(replies.map(reply => reply.text), ['answer'])
})

check('assistantReplies: each user row starts a new reply, oldest first', () => {
  const replies = assistantReplies([
    row(0, 'user', 'q1'),
    row(1, 'assistant', 'a1'),
    row(2, 'reasoning', 'hidden thinking'),
    row(3, 'user', 'q2'),
    row(4, 'assistant', 'a2'),
    row(5, 'notice', 'notice'),
  ])
  assert.deepEqual(replies.map(reply => reply.text), ['a1', 'a2'])
})

check('assistantReplies: rows before the first user row form a reply of their own', () => {
  const replies = assistantReplies([
    row(0, 'assistant', 'resumed answer'),
    row(1, 'user', 'next question'),
  ])
  assert.deepEqual(replies.map(reply => reply.text), ['resumed answer'])
})

check('assistantReplies: whitespace-only assistant text is skipped', () => {
  const replies = assistantReplies([
    row(0, 'user', 'q'),
    row(1, 'assistant', '   '),
    row(2, 'assistant', 'real answer'),
  ])
  assert.deepEqual(replies.map(reply => reply.text), ['real answer'])
})

check('assistantReplies: folded and streaming flags follow the selected row', () => {
  const [folded] = assistantReplies([row(0, 'assistant', 'preview…', { folded: true })])
  assert.deepEqual(folded, { text: 'preview…', folded: true, streaming: false })
  const [streaming] = assistantReplies([row(0, 'assistant', 'partial', { streaming: true })])
  assert.deepEqual(streaming, { text: 'partial', folded: false, streaming: true })
})

// --- resolving /copy N ------------------------------------------------------

check('resolveCopyReply: a settled reply is ready without restoring', () => {
  let restored = false
  const result = resolveCopyReply(
    [row(0, 'user', 'q'), row(1, 'assistant', 'answer')],
    1,
    () => { restored = true },
  )
  assert.deepEqual(result, { kind: 'ready', text: 'answer' })
  assert.equal(restored, false)
})

check('resolveCopyReply: an empty transcript reports empty', () => {
  assert.deepEqual(resolveCopyReply([], 1, () => {}), { kind: 'empty' })
})

check('resolveCopyReply: an index past the available replies reports the count', () => {
  assert.deepEqual(
    resolveCopyReply([row(0, 'user', 'q'), row(1, 'assistant', 'only')], 2, () => {}),
    { kind: 'out-of-range', count: 1 },
  )
})

check('resolveCopyReply: a streaming reply is refused for that index only', () => {
  const rows = [
    row(0, 'user', 'q1'),
    row(1, 'assistant', 'settled'),
    row(2, 'user', 'q2'),
    row(3, 'assistant', 'partial', { streaming: true }),
  ]
  assert.deepEqual(resolveCopyReply(rows, 1, () => {}), { kind: 'streaming' })
  assert.deepEqual(resolveCopyReply(rows, 2, () => {}), { kind: 'ready', text: 'settled' })
})

check('resolveCopyReply: a folded reply is restored, then copied in full', () => {
  const target = row(0, 'assistant', 'preview…', { folded: true })
  const result = resolveCopyReply([target], 1, () => {
    target.folded = false
    target.text = 'full answer'
  })
  assert.deepEqual(result, { kind: 'ready', text: 'full answer' })
})

check('resolveCopyReply: a reply that stays folded is refused, never its preview', () => {
  const target = row(0, 'assistant', 'preview…', { folded: true })
  const result = resolveCopyReply([target], 1, () => {})
  assert.deepEqual(result, { kind: 'folded' })
})

check('resolveCopyReply: prepended older history does not shift the Nth-latest target', () => {
  const target = row(3, 'assistant', 'preview…', { folded: true })
  const rows = [
    row(0, 'user', 'q1'),
    row(1, 'assistant', 'first answer'),
    row(2, 'user', 'q2'),
    target,
  ]
  const result = resolveCopyReply(rows, 1, () => {
    target.folded = false
    target.text = 'second answer'
    rows.unshift(row(-1, 'user', 'older q'), row(-2, 'assistant', 'older answer'))
  })
  assert.deepEqual(result, { kind: 'ready', text: 'second answer' })
})

if (failures > 0) {
  console.error(`\n${failures} check(s) failed`)
  process.exit(1)
}
console.log('\nall checks passed')
