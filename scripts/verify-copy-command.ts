/**
 * `/copy [N]` regression: argument parsing, per-turn reply extraction,
 * invisible `⏵` narration stripping, running multi-step turn gating, and
 * folded-record restoration across detached frozen `ChannelUi` snapshots.
 *
 * The feature's contract:
 *   - `/copy` addresses the latest assistant REPLY, `/copy N` the Nth-latest
 *     (1 = latest); the argument is a positive decimal integer, never coerced;
 *   - a reply is one TURN: an assistant narration followed by tool calls and
 *     a final answer yields the final answer alone;
 *   - reasoning, tool cards, notices and empty steps are not copy sources;
 *   - screen-invisible leading `⏵` self-narration lines are stripped (matching
 *     MessageList), while settled narration-only replies remain copyable when
 *     no real body exists and folded `⏵` previews are preserved until restore;
 *   - a running turn (`working: true` or streaming assistant delta, including
 *     leading whitespace) refuses `/copy 1` while `/copy 2+` still resolves
 *     settled earlier turns;
 *   - a folded reply is restored once through `restore()` returning fresh rows
 *     (never assuming in-place mutation of detached frozen `ChannelUi.rows`)
 *     and then copied in full or refused (never pasted as its 200-char preview);
 *   - a non-folded copy never touches the transcript restore path.
 *
 * Run: node --import tsx/esm scripts/verify-copy-command.ts
 */
import assert from 'node:assert/strict'
import { markChannelReadDirty } from '../src/adapter/channel/read-view.js'
import { createChannelUi, createChannelUiLease } from '../src/adapter/channel/ui.js'
import type { ChatRow } from '../src/adapter/ports/channel-view.js'
import { assistantReplies, parseCopyCount, resolveCopyReply } from '../src/channel/copy-reply.js'
import { createChannelProjection, type ProjectionState } from '../src/channel/projection.js'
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

function blankProjectionState(): ProjectionState {
  const bucket = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })
  return {
    thinkingFold: 'compact',
    activeToolCount: 0,
    spinnerMode: 'requesting',
    goal: undefined,
    contextSegments: { system: 0, prompt: 0, assistant: 0, thinking: 0, tools: 0 },
    tokens: { ...bucket(), peak: bucket(), idle: bucket() },
    mainCost: {},
    model: 'deepseek-chat',
    lastUsage: undefined,
    turnUsage: undefined,
    turnOutcome: undefined,
    lastUserText: '',
    responseChars: 0,
    tps: undefined,
    cancelPending: false,
    working: false,
    compaction: undefined,
    turnStart: 0,
    contextWindow: undefined,
    reasoningEffort: undefined,
    sessionTitle: '',
    agentPreset: undefined,
    sessionColor: '',
    costReport: undefined,
    workingDirectory: undefined,
    rows: [],
    tpsSamples: [],
    todos: [],
  }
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

check('assistantReplies: each user or turn-summary starts a new reply, oldest first', () => {
  const replies = assistantReplies([
    row(0, 'user', 'q1'),
    row(1, 'assistant', 'a1'),
    row(2, 'reasoning', 'hidden thinking'),
    row(3, 'user', 'q2'),
    row(4, 'assistant', 'a2'),
    row(5, 'turn-summary', ''),
    row(6, 'assistant', 'goal round 2'),
    row(7, 'notice', 'notice'),
  ])
  assert.deepEqual(replies.map(reply => reply.text), ['a1', 'a2', 'goal round 2'])
})

check('assistantReplies: rows before the first user row form a reply of their own', () => {
  const replies = assistantReplies([
    row(0, 'assistant', 'resumed answer'),
    row(1, 'user', 'next question'),
  ])
  assert.deepEqual(replies.map(reply => reply.text), ['resumed answer'])
})

check('assistantReplies: whitespace-only settled assistant text is skipped', () => {
  const replies = assistantReplies([
    row(0, 'user', 'q'),
    row(1, 'assistant', '   '),
    row(2, 'assistant', 'real answer'),
  ])
  assert.deepEqual(replies.map(reply => reply.text), ['real answer'])
})

check('assistantReplies: strips screen-invisible leading ⏵ narration line', () => {
  const replies = assistantReplies([
    row(0, 'user', 'q1'),
    row(1, 'assistant', '⏵ Summarizing\n\n## Answer\n\nBody text'),
    row(2, 'user', 'q2'),
    row(3, 'assistant', '  ⏵ Leading spaces\nSecond reply'),
  ])
  assert.deepEqual(replies.map(reply => reply.text), ['## Answer\n\nBody text', 'Second reply'])
})

check('assistantReplies: trailing narration-only step does not erase an earlier real answer', () => {
  const replies = assistantReplies([
    row(0, 'user', 'q'),
    row(1, 'assistant', 'real answer'),
    row(2, 'tool', ''),
    row(3, 'assistant', '⏵ Cleaning up'),
  ])
  assert.deepEqual(replies.map(reply => reply.text), ['real answer'])
})

check('assistantReplies: sole settled narration-only reply stays copyable (visible on screen)', () => {
  const replies = assistantReplies([
    row(0, 'user', 'q'),
    row(1, 'assistant', '⏵ Checking'),
    row(2, 'tool', ''),
    row(3, 'assistant', '⏵ Done'),
  ])
  assert.deepEqual(replies.map(reply => reply.text), ['⏵ Done'])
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
  const rows = [row(0, 'user', 'q'), row(1, 'assistant', 'answer')]
  const result = resolveCopyReply(
    rows,
    1,
    () => {
      restored = true
      return rows
    },
  )
  assert.deepEqual(result, { kind: 'ready', text: 'answer' })
  assert.equal(restored, false)
})

check('resolveCopyReply: an empty transcript reports empty', () => {
  assert.deepEqual(resolveCopyReply([], 1, () => []), { kind: 'empty' })
})

check('resolveCopyReply: an index past the available replies reports the count', () => {
  const rows = [row(0, 'user', 'q'), row(1, 'assistant', 'only')]
  assert.deepEqual(
    resolveCopyReply(rows, 2, () => rows),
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
  assert.deepEqual(resolveCopyReply(rows, 1, () => rows), { kind: 'streaming' })
  assert.deepEqual(resolveCopyReply(rows, 2, () => rows), { kind: 'ready', text: 'settled' })
})

check('resolveCopyReply: multi-step running turn refuses /copy 1 during tools, whitespace delta, and pre-token thinking', () => {
  const state = blankProjectionState()
  const projector = createChannelProjection(state, {
    rowIds: { value: 0 },
    resetContextWarning() {},
    checkContextWarning() {},
    notify: () => () => {},
    jobs: { onOutputSeen() {}, onStarted() {} },
    inputConvergence: { cancelInFlight: false },
    selectionAttached: () => undefined,
  })
  // Turn 1 settles cleanly.
  projector.apply([
    { type: 'user.message', seq: 1, time: 1, id: 'u1', anchor: '1', source: 'user', text: 'q1', blocks: [{ type: 'text', text: 'q1' }] },
    { type: 'turn.start', seq: 2, time: 2, turn: 1 },
    { type: 'step.start', seq: 3, time: 3, turn: 1, step: 1 },
    { type: 'assistant.message', seq: 4, time: 4, turn: 1, step: 1, anchor: '4', canonical: true, blocks: [{ type: 'text', text: 'first answer' }], usage: { input: 10, output: 5 } },
    { type: 'turn.end', seq: 5, time: 5, turn: 1, reason: { kind: 'completed' } },
  ], { replay: false })
  assert.equal(state.working, false)
  assert.deepEqual(resolveCopyReply(state.rows, 1, () => state.rows, { working: state.working }), { kind: 'ready', text: 'first answer' })

  // Turn 2 starts: thinking before any assistant text token.
  projector.apply([
    { type: 'user.message', seq: 6, time: 6, id: 'u2', anchor: '6', source: 'user', text: 'q2', blocks: [{ type: 'text', text: 'q2' }] },
    { type: 'turn.start', seq: 7, time: 7, turn: 2 },
    { type: 'step.start', seq: 8, time: 8, turn: 2, step: 1 },
    { type: 'assistant.attempt.start', seq: 9, time: 9, attemptId: 'a1', turn: 2, step: 1 },
    { type: 'assistant.delta', seq: undefined, time: 10, attemptId: 'a1', delta: { kind: 'reasoning', text: 'thinking…' } },
  ], { replay: false })
  assert.equal(state.working, true)
  assert.deepEqual(resolveCopyReply(state.rows, 1, () => state.rows, { working: state.working }), { kind: 'streaming' })
  assert.deepEqual(resolveCopyReply(state.rows, 2, () => state.rows, { working: state.working }), { kind: 'ready', text: 'first answer' })

  // Step 1 emits pre-tool narration and seals (`streaming: false`), then calls a tool.
  projector.apply([
    { type: 'assistant.delta', seq: undefined, time: 11, attemptId: 'a1', delta: { kind: 'text', text: 'Let me read foo.ts' } },
    { type: 'assistant.message', seq: 12, time: 12, turn: 2, step: 1, anchor: '12', canonical: true, blocks: [{ type: 'text', text: 'Let me read foo.ts' }] },
    { type: 'tool.call', seq: 13, time: 13, callId: 'c1', name: 'read_file', argsJson: '{}' },
  ], { replay: false })
  assert.equal(state.working, true)
  assert.deepEqual(resolveCopyReply(state.rows, 1, () => state.rows, { working: state.working }), { kind: 'streaming' })
  assert.deepEqual(resolveCopyReply(state.rows, 2, () => state.rows, { working: state.working }), { kind: 'ready', text: 'first answer' })

  // Step 2 begins streaming with a leading newline only (`text.trim() === ''`).
  projector.apply([
    { type: 'tool.result', seq: 14, time: 14, callId: 'c1', name: 'read_file', text: 'ok', isError: false },
    { type: 'step.start', seq: 15, time: 15, turn: 2, step: 2 },
    { type: 'assistant.attempt.start', seq: 16, time: 16, attemptId: 'a2', turn: 2, step: 2 },
    { type: 'assistant.delta', seq: undefined, time: 17, attemptId: 'a2', delta: { kind: 'text', text: '\n' } },
  ], { replay: false })
  // Even without `working`, an active whitespace-only streaming row must refuse.
  assert.deepEqual(resolveCopyReply(state.rows, 1, () => state.rows), { kind: 'streaming' })
  assert.deepEqual(resolveCopyReply(state.rows, 1, () => state.rows, { working: state.working }), { kind: 'streaming' })
  assert.deepEqual(resolveCopyReply(state.rows, 2, () => state.rows, { working: state.working }), { kind: 'ready', text: 'first answer' })

  // Turn 2 finishes with a `⏵`-prefixed final answer.
  projector.apply([
    { type: 'assistant.message', seq: 18, time: 18, turn: 2, step: 2, anchor: '18', canonical: true, blocks: [{ type: 'text', text: '⏵ Done\n\nfinal answer' }] },
    { type: 'turn.end', seq: 19, time: 19, turn: 2, reason: { kind: 'completed' } },
  ], { replay: false })
  assert.equal(state.working, false)
  assert.deepEqual(resolveCopyReply(state.rows, 1, () => state.rows, { working: state.working }), { kind: 'ready', text: 'final answer' })
  assert.deepEqual(resolveCopyReply(state.rows, 2, () => state.rows, { working: state.working }), { kind: 'ready', text: 'first answer' })
})

check('resolveCopyReply: folded reply restores in one call through real detached frozen ChannelUi snapshots and strips ⏵', () => {
  const backing = {
    version: 1,
    rows: [
      row(0, 'user', 'q1'),
      // Folded preview collapses `\n` to space, so `⏵` appears on the single line.
      row(1, 'assistant', '⏵ Summarizing ## Full Answer…', { folded: true }),
    ],
    loadOlderCalls: 0,
    loadOlder() {
      this.loadOlderCalls += 1
      this.rows[1]!.folded = false
      this.rows[1]!.text = '⏵ Summarizing\n\n## Full Answer\n\nRestored body'
      markChannelReadDirty(this.rows[1]!)
      markChannelReadDirty(this.rows)
      this.version += 1
      return 1
    },
  }
  const lease = createChannelUiLease(() => true)
  const ui = createChannelUi(backing as never, 'new', lease)
  const before = ui.rows
  assert.equal(Object.isFrozen(before), true)
  assert.equal(Object.isFrozen(before[1]), true)

  const result = resolveCopyReply(before, 1, () => {
    ui.loadOlder()
    return ui.rows
  })
  assert.deepEqual(result, { kind: 'ready', text: '## Full Answer\n\nRestored body' })
  assert.equal(backing.loadOlderCalls, 1)
  // Prove the pre-restore snapshot remained detached and frozen (the real ChannelUi contract).
  assert.equal(before[1]!.folded, true)
  lease.dispose()
})

check('resolveCopyReply: a reply that stays folded is refused, never its preview', () => {
  const rows = Object.freeze([Object.freeze(row(0, 'assistant', 'preview…', { folded: true }))])
  const result = resolveCopyReply(rows, 1, () => rows)
  assert.deepEqual(result, { kind: 'folded' })
})

check('resolveCopyReply: prepended older history does not shift the Nth-latest target', () => {
  const before = Object.freeze([
    Object.freeze(row(0, 'user', 'q1')),
    Object.freeze(row(1, 'assistant', 'first answer')),
    Object.freeze(row(2, 'user', 'q2')),
    Object.freeze(row(3, 'assistant', 'preview…', { folded: true })),
  ])
  const after = Object.freeze([
    Object.freeze(row(-2, 'user', 'older q')),
    Object.freeze(row(-1, 'assistant', 'older answer')),
    Object.freeze(row(0, 'user', 'q1')),
    Object.freeze(row(1, 'assistant', 'first answer')),
    Object.freeze(row(2, 'user', 'q2')),
    Object.freeze(row(3, 'assistant', 'second answer', { folded: false })),
  ])
  const result = resolveCopyReply(before, 1, () => after)
  assert.deepEqual(result, { kind: 'ready', text: 'second answer' })
})

if (failures > 0) {
  console.error(`\n${failures} check(s) failed`)
  process.exit(1)
}
console.log('\nall checks passed')
