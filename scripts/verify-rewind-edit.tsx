/**
 * Rewind -> restore -> edit -> resend through the real Chat and Channel.
 * Uses real V3 sessions, fake durable inboxes and a headless terminal. The
 * inbox fixture follows 0.1.5's full-log projection (inherited insertions are
 * pending again when rewind cuts off the matching claim). Covers repeated
 * rewinds, next-turn/next-step cancellation and restore from the child log.
 * Long retained history must stay at the bottom after rewind/model switches.
 * No model calls or user-profile writes.
 * Run: node --import tsx/esm scripts/verify-rewind-edit.tsx
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import React from 'react'
import xterm from '@xterm/headless'
import { Context } from '@deepseek-ai/cordis'
import { type Session, SessionId } from '@deepseek-ai/dsh-session'
import { createUserMessage, createAssistantMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { CreateAgentOptions } from '@deepseek-ai/dsh-agent'

const home = mkdtempSync(join(tmpdir(), 'dsh-tui-rewind-edit-'))
process.env.HOME = home
process.env.USERPROFILE = home

const { settled, sleep, viewportLines } = await import('./lib/term-test.mjs')
const { createSession, freshHeader, restoreSession } = await import('./lib/dsh-runtime.mjs')
process.env.DSH_TUI_LANG = 'en'
process.env.DSH_TUI_DISABLE_TERMINAL_IMAGES = '1'

const [{ render, AlternateScreen }, { Chat }, { QuestionStore }, { createChannel }, { createChannelUi, createChannelUiLease }] = await Promise.all([
  import('../src/ui.js'),
  import('../src/screens/Chat.js'),
  import('../src/dsh-adapter/questions.js'),
  import('../src/dsh-adapter/channel.js'),
  import('../src/adapter/channel/ui.js'),
])

function appendReply(session: Session, turn: number, message: UserMessage, text = 'Done'): void {
  session.append('step/start', { turn, step: 1 })
  session.append('user/message', message, { surfaceOp: 'append' })
  session.append('assistant/message', {
    turn, step: 1, stream: [],
    message: createAssistantMessage({ source: { provider: 'fake', model: 'model' }, content: [{ type: 'text', text }] }),
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn, step: 1 })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
}

async function verify(fullscreen: boolean, columns: number, entry: 'slash' | 'escape' | 'tree' | 'model' | 'same-text'): Promise<void> {
  const terminal = new xterm.Terminal({ cols: columns, rows: 30, allowProposedApi: true })
  const stdout = Object.assign(new Writable({
    write(chunk, _encoding, callback) { terminal.write(String(chunk), callback) },
  }), { isTTY: true, columns, rows: 30 })
  const stderr = new Writable({ write(_chunk, _encoding, callback) { callback() } })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true, setRawMode() { return this }, ref() { return this }, unref() { return this },
  })
  const ctx = new Context()
  const delivered: Array<{ session: Session; text: string }> = []
  const makeAgent = (session: Session) => {
    // 0.1.5's Inbox projection folds the complete log, including inherited
    // splices. A cut before turn/start keeps insertion but drops its claim.
    const pending: Record<'next-turn' | 'next-step', UserMessage[]> = { 'next-turn': [], 'next-step': [] }
    for (const event of session.snapshotEvents()) {
      if (event.type !== 'agent/inbox/spliced') continue
      const splice = event.data
      pending[splice.target].splice(splice.start, splice.removedCount ?? 0, ...splice.inserted)
    }
    const splice = (target: 'next-turn' | 'next-step', start: number, count: number, inserted: UserMessage[], canceled = false) => {
      if (count === 0 && inserted.length === 0) return []
      const event = session.append('agent/inbox/spliced', {
        target, start, removedCount: count, inserted,
        ...(canceled ? { outcome: 'canceled' as const } : {}),
      })
      const removed = pending[target].splice(start, count, ...inserted)
      ctx.emit('session/event', session, event)
      return removed
    }
    const agent = {
      id: String(session.id), status: 'idle', session,
      ctx: { on: () => () => {} },
      followup(message: UserMessage) {
        splice('next-turn', pending['next-turn'].length, 0, [message])
        while (pending['next-turn'].length > 0) {
          const turn = (session.snapshotEvents().filter(event => event.type === 'turn/start').length) + 1
          const start = session.append('turn/start', { turn })
          ctx.emit('session/event', session, start)
          for (const context of splice('next-step', 0, pending['next-step'].length, [])) {
            ctx.emit('agent/inbox/claimed', { agent: agent as never, message: context, turn })
          }
          const claimed = splice('next-turn', 0, 1, [])[0]!
          ctx.emit('agent/inbox/claimed', { agent: agent as never, message: claimed, turn })
          delivered.push({ session, text: claimed.content.filter(block => block.type === 'text').map(block => block.text).join('\n') })
          const from = session.seq
          appendReply(session, turn, claimed)
          for (const event of session.snapshotEvents(from)) ctx.emit('session/event', session, event)
        }
      },
      steer() { throw new Error('idle rewind must not steer') },
      cancel() {},
      inbox: {
        get nextTurn() { return pending['next-turn'] },
        get nextStep() { return pending['next-step'] },
        clear() {
          splice('next-step', 0, pending['next-step'].length, [], true)
          splice('next-turn', 0, pending['next-turn'].length, [], true)
        },
        remove: () => true,
      },
    }
    return agent
  }
  const source = createSession(SessionId('source'), [], {
    ...freshHeader(SessionId('source')), createdAt: 1, cwd: home,
  })
  source.append('turn/start', { turn: 1 })
  const retainedTail = 'RETAINED-TAIL'
  const retainedReply = [...Array.from({ length: terminal.rows + 10 }, (_, i) => `Retained line ${i}`), retainedTail].join('\n')
  appendReply(source, 1, createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '你好' }] }), retainedReply)
  source.append('agent/inbox/spliced', {
    target: 'next-step', start: 0, inserted: [createUserMessage({
      source: { kind: 'plugin', plugin: 'probe' }, content: [{ type: 'text', text: 'Old step context' }],
    })],
  })
  const forks: Session[] = []
  ctx.provide('agents', {
    async create(options: CreateAgentOptions) {
      const session = createSession(options.sessionId, options.seed, {
        ...freshHeader(options.sessionId), createdAt: 1, ...options.meta,
      }, options.inheritedEventCount)
      const agent = makeAgent(session)
      const setup = await options.setup?.(ctx, agent as never)
      setup?.commit()
      forks.push(session)
      return { agent, dispose: async () => {} }
    },
  } as never)
  const channel = createChannel(ctx, makeAgent(source) as never, {
    model: 'model', provider: 'fake', cwd: home, activity: false, whaleIdle: false,
  })
  const lease = createChannelUiLease(() => true)
  const screen = <Chat channel={createChannelUi(channel, 'legacy', lease)} questionStore={new QuestionStore()} onExit={() => {}} fullscreen={fullscreen} />
  const app = await render(fullscreen ? <AlternateScreen>{screen}</AlternateScreen> : screen, {
    stdin: stdin as never, stdout: stdout as never, stderr: stderr as never,
    exitOnCtrlC: false, patchConsole: false,
  })
  const shows = (text: string) => viewportLines(terminal).some(line => line.includes(text))
  /**
   * A prompt ROW, not just any row carrying the text.
   *
   * The composer's row now begins with the session entry control (`⌸ `) before
   * the caret glyph, so anchoring on `^\s*❯` stopped matching the very row it
   * was written to find: the draft was on screen and the assertion said it was
   * never typed. The anchor therefore skips that leading control.
   */
  const promptShows = (text: string) => viewportLines(terminal).some(line => /^\s*(?:⌸\s*)?❯/u.test(line) && line.includes(text))
  /**
   * The composer is the BOTTOM-MOST prompt row. Transcript user rows above it
   * can carry the same text, so a stale frame after a session swap makes
   * `promptShows` true while the composer is still empty; the same-text
   * rewind regression must read the composer itself.
   *
   * Compare its CONTENT, not a substring: `includes` also accepted a wrong
   * refill (`hihi` for `hi`). The row is `⌸ ❯ <padded value>⛶`; drop the
   * session-entry control, the prompt glyph, the padding and the expand
   * affordance before comparing.
   */
  const composerShows = (text: string) => {
    const rows = viewportLines(terminal).filter(line => /^\s*(?:⌸\s*)?❯/u.test(line))
    const row = rows.at(-1)
    return row !== undefined && row.replace(/^\s*(?:⌸\s*)?❯\s*/u, '').replace(/\s*⛶$/u, '') === text
  }
  const enter = async () => {
    await sleep(120) // 固定窗:墙钟 Enter deduplication is 80 ms in both Chat and PromptInput
    stdin.write('\r')
  }
  try {
    assert.ok(await settled(() => shows(retainedTail) && !shows('你好')), 'long history starts at the bottom with its head offscreen')
    if (entry === 'model') {
      const previousAgentId = channel.agentId
      assert.equal(await channel.switchModel('fake', 'other-model'), true, 'model switch succeeds')
      assert.equal(channel.agentId, previousAgentId, 'model switch preserves the agent and session')
      assert.equal(forks.length, 0, 'model switch creates no historical fork')
      assert.equal(channel.model, 'other-model')
      assert.ok(await settled(() => shows('other-model')), 'new model is rendered before editing its draft')
      stdin.write('draft after model switch')
      assert.ok(await settled(() => promptShows('draft after model switch') && shows(retainedTail)), 'model switch and typing keep the transcript tail visible')
      await sleep(150) // 固定窗:探针 延迟重绘不得把已经落底的模型切换视图拉回顶部
      assert.ok(shows(retainedTail), 'model switch remains at the bottom after delayed repaint')
      console.log(`PASS model switch/typing stays at bottom (${fullscreen ? 'fullscreen' : 'inline'}, ${columns} columns)`)
      return
    }
    stdin.write('hi')
    assert.ok(await settled(() => promptShows('hi')), 'original draft typed')
    await enter()
    assert.ok(await settled(() => delivered.length === 1 && channel.rows.some(row => row.text === 'hi')), 'original prompt sent')
    if (entry === 'same-text') {
      /**
       * Rewind the same message twice without editing. The second fill carries
       * exactly the text the previous fill consumed; the composer used to
       * dedupe by text alone and silently drop it (#1665).
       */
      const rewindSame = async (expectedForks: number) => {
        stdin.write('\x1b')
        await sleep(120) // 固定窗:pacing separate Esc bytes so the parser does not combine them
        stdin.write('\x1b')
        assert.ok(await settled(() => shows('Rewind') && shows('last message')), 'same-text picker opened')
        await enter()
        assert.ok(await settled(() => shows('Rewind conversation')), 'same-text confirmation opened')
        await enter()
        assert.ok(await settled(() => forks.length === expectedForks && composerShows('hi')), `same-text prompt restored (forks ${expectedForks})`)
      }
      await rewindSame(1)
      await enter()
      assert.ok(await settled(() => delivered.length === 2 && delivered.every(item => item.text === 'hi') && !channel.working), 'same-text unchanged prompt delivered')
      await rewindSame(2)
      await enter()
      assert.ok(await settled(() => delivered.length === 3 && delivered.every(item => item.text === 'hi') && !channel.working), 'same-text restored prompt delivered again')
      console.log(`PASS rewind same text twice (${fullscreen ? 'fullscreen' : 'inline'}, ${columns} columns)`)
      return
    }
    let current = source
    let prompt = 'hi'
    for (let round = 0; round < 2; round++) {
      const originalEvents = current.snapshotEvents()
      if (entry === 'tree') {
        const row = channel.rows.findLast(row => row.kind === 'user')!
        assert.equal(await channel.rewindToNode(String(current.id), row.seq!, 'rewind'), prompt)
        // The tree action returns its draft to the UI; this case exercises
        // that backend sibling without coupling to the tree browser layout.
        //
        // Let Chat PROCESS the swap first. `rewindToNode` resolves as soon as
        // the channel has committed the new session, while the screen that
        // notices it — and drops the previous conversation's text — commits a
        // beat later. Typing in that gap is a race, not a requirement, and it
        // used to be won only by accident.
        await sleep(150) // 固定窗:pacing 等 Chat 处理完会话切换再模拟用户输入
        stdin.write(prompt)
      } else if (entry === 'slash') {
        stdin.write('/rewind')
        assert.ok(await settled(() => promptShows('/rewind')), 'slash command typed')
        await enter()
      } else {
        stdin.write('\x1b')
        await sleep(120) // 固定窗:pacing separate Esc bytes so the parser does not combine them
        stdin.write('\x1b')
      }
      if (entry !== 'tree') {
        assert.ok(await settled(() => shows('Rewind') && shows('last message')), 'rewind picker opened')
        await enter()
        assert.ok(await settled(() => shows('Rewind conversation')), 'rewind confirmation opened')
        await enter()
      }
      assert.ok(await settled(() => forks.length === round + 1 && promptShows(prompt)), 'selected prompt restored')
      assert.ok(await settled(() => shows(retainedTail)), 'rewind shows the bottom of the retained history')
      const child = forks[round]!
      const canceled = child.ownEvents().flatMap(event => event.type === 'agent/inbox/spliced' && event.data.outcome === 'canceled' ? [event.data.target] : [])
      assert.deepEqual(canceled, round === 0 ? ['next-step', 'next-turn'] : ['next-turn'], 'restored queues canceled in the child')
      const restored = restoreSession(child.id, [...child.snapshotEvents()], { ...child.header }, child.inheritedEventCount, 'shared-frozen')
      const resumed = makeAgent(restored)
      assert.equal(resumed.inbox.nextTurn.length + resumed.inbox.nextStep.length, 0, 'cancellation survives rehydration')
      stdin.write('hihi')
      const edited = prompt + 'hihi'
      assert.ok(await settled(() => promptShows(edited)), 'edited text is visible')
      await sleep(150) // 固定窗:探针 回填后继续编辑和延迟重绘不得让转录离开底部
      assert.ok(shows(retainedTail), 'editing after rewind keeps the retained tail visible')
      await enter()
      assert.ok(await settled(() => delivered.length >= round + 2), 'edited prompt delivered')
      assert.deepEqual(delivered.map(item => item.text), round === 0 ? ['hi', 'hihihi'] : ['hi', 'hihihi', 'hihihihihi'], 'exactly one delivery per Enter, with no historical replay')
      assert.equal(delivered.at(-1)?.session, child, 'delivery targets the rewound session')
      assert.ok(await settled(() => shows(edited) && shows('Done')), 'resending follows the new reply to the bottom')
      assert.deepEqual(child.deriveMessages().filter(message => message.role === 'user').map(message => message.content[0]), [
        { type: 'text', text: '你好' }, { type: 'text', text: edited },
      ], 'the selected original message is absent from the fork')
      assert.deepEqual(current.snapshotEvents(), originalEvents, 'source history stays untouched')
      current = child
      prompt = edited
    }
    console.log(`PASS rewind/edit/resend (${fullscreen ? 'fullscreen' : 'inline'}, ${columns} columns, ${entry})`)
  } finally {
    await app.unmount()
    lease.dispose()
    channel.releaseContributions()
    terminal.dispose()
  }
}

try {
  let failures = 0
  for (const fullscreen of [false, true]) {
    for (const columns of [40, 80]) {
      for (const entry of ['slash', 'escape', 'tree', 'model'] as const) {
        try {
          await verify(fullscreen, columns, entry)
        } catch (error) {
          failures++
          console.error(`FAIL (${fullscreen ? 'fullscreen' : 'inline'}, ${columns} columns, ${entry})`, error)
        }
      }
    }
  }
  // #1665: a second rewind of the same text must still refill the composer.
  try {
    await verify(false, 80, 'same-text')
  } catch (error) {
    failures++
    console.error('FAIL (inline, 80 columns, same-text)', error)
  }
  assert.equal(failures, 0, `${failures} rewind/model scenarios failed`)
} finally {
  rmSync(home, { recursive: true, force: true })
}
