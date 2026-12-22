/**
 * `/copy [N]` end-to-end regression: the real Chat screen, a fake channel
 * exposing detached frozen `rows` snapshots (like production `ChannelUi`),
 * and typed `/copy` / `/copy 2` commands.
 *
 * Asserts the user-visible contract:
 *   - `/copy` is recognized as the built-in command and never calls `submit`;
 *   - the OSC 52 sequence carries the reply's raw Markdown without the
 *     screen-invisible leading `⏵` narration line;
 *   - the toast reports the copied character count on the rendered screen;
 *   - `/copy 2` restores a folded earlier reply across detached frozen
 *     snapshots in a single invocation;
 *   - a late `ChannelUi` lifetime-ended throw inside the async `setClipboard`
 *     continuation never escapes as an unhandled rejection.
 *
 * The channel fake follows scripts/smoke.tsx: Chat only reads the fields it
 * needs, so a partial object is cast once at the boundary. `SSH_CONNECTION`
 * forces the pure OSC 52 path (no pbcopy/wl-copy) so the assertion only
 * depends on stdout frames. Run:
 *   node --import tsx/esm scripts/verify-copy-command-chat.tsx
 */
import './lib/fake-home.mjs' // must stay first: DATA_DIR resolves at import time

process.env.FORCE_COLOR = '3'
process.env.SSH_CONNECTION = 'headless-test'
delete process.env.TMUX

const [
  { PassThrough, Writable },
  React,
  { render },
  { Chat },
  { CHANNEL_UI_LIFETIME_ENDED },
  { QuestionStore },
  { ApprovalStore },
  { setLang, t },
  { Terminal },
  { settle, settled, viewportLines, writeParsed },
] = await Promise.all([
  import('node:stream'),
  import('react'),
  import('../src/ui.js'),
  import('../src/screens/Chat.js'),
  import('../src/adapter/channel/ui.js'),
  import('../src/dsh-adapter/questions.js'),
  import('../src/dsh-adapter/approvals.js'),
  import('../src/i18n.js'),
  import('@xterm/headless'),
  import('./lib/term-test.mjs'),
])

setLang('zh')

const OLDER_REPLY = '## 早先结论\n\n折叠恢复后的**完整 Markdown**。'
const REPLY = '## 结论\n\n`/copy` 会复制**最近一条**助手回复。\n\n```ts\nconst answer = 42\n```'

class FakeStdout extends Writable {
  columns = 100
  rows = 28
  isTTY = true
  frames: string[] = []
  _write(chunk: unknown, _encoding: BufferEncoding, callback: () => void) {
    this.frames.push(String(chunk))
    callback()
  }
}

class FakeStderr extends Writable {
  isTTY = true
  _write(_chunk: unknown, _encoding: BufferEncoding, callback: () => void) {
    callback()
  }
}

class FakeStdin extends PassThrough {
  isTTY = true
  setRawMode() { return this }
  ref() { return this }
  unref() { return this }
}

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

function osc52Payloads(raw: string): string[] {
  const out: string[] = []
  for (const match of raw.matchAll(/\x1b\]52;c;([A-Za-z0-9+/=]+)(?:\x07|\x1b\\)/g)) {
    out.push(Buffer.from(match[1]!, 'base64').toString('utf8'))
  }
  return out
}

const backingRows: Array<{ id: number; kind: string; text: string; folded?: boolean }> = [
  { id: 0, kind: 'user', text: '早先的提问' },
  { id: 1, kind: 'assistant', text: '⏵ 正在总结早先结论 折叠预览…', folded: true },
  { id: 2, kind: 'user', text: '把上一轮回答复制出来' },
  { id: 3, kind: 'assistant', text: `⏵ 正在总结结论\n\n${REPLY}` },
]

let submitCalls = 0
let loadOlderCalls = 0
let notifyLifetimeEnded = false
let notifyThrewEnded = false
let rerender = (): void => {}
const channel = {
  whaleIdle: false,
  version: 0,
  // Mirror production `ChannelUi.rows`: each read returns a detached frozen
  // snapshot so `loadOlder()` never mutates a previously read array or row.
  get rows() {
    return Object.freeze(backingRows.map(row => Object.freeze({ ...row })))
  },
  notifications: [] as { id: number; text: string; color?: string; timeoutMs?: number }[],
  status: 'idle',
  sessionTitle: 'copy-probe',
  agentId: 'copy-probe',
  model: 'deepseek-chat',
  tokens: { input: 12, output: 34 },
  cwd: '/tmp/copy-probe',
  displayCwd: '/tmp/copy-probe',
  gitBranch: 'main',
  working: false,
  spinnerMode: 'requesting',
  responseChars: 0,
  activeToolCount: 0,
  mode: { id: 'default', plan: false },
  modeIndex: 0,
  cycleMode() {},
  turnStart: 0,
  lastUserText: '把上一轮回答复制出来',
  pending: [],
  commandList: [],
  commandCompletions: () => [],
  subscribe: () => () => {},
  submit() { submitCalls += 1 },
  cancel() {},
  clear() {},
  loadOlder() {
    loadOlderCalls += 1
    backingRows[1] = { id: 1, kind: 'assistant', text: `⏵ 正在总结早先结论\n\n${OLDER_REPLY}`, folded: false }
    this.version += 1
    rerender()
    return 1
  },
  notify(text: string, options: { color?: string; timeoutMs?: number } = {}) {
    if (notifyLifetimeEnded) {
      notifyThrewEnded = true
      throw new Error(CHANNEL_UI_LIFETIME_ENDED)
    }
    this.notifications.push({ id: this.notifications.length + 1, text, ...options })
    this.version += 1
    rerender()
  },
  listModels: () => Promise.resolve([]),
  listSessions: () => [],
  setResumeTarget() {},
} as never

const unhandled: unknown[] = []
const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }
process.on('unhandledRejection', onUnhandled)

const stdout = new FakeStdout()
const stdin = new FakeStdin()
const questionStore = new QuestionStore()
const approvalStore = new ApprovalStore()
const app = await render(
  React.createElement(Chat, { channel, questionStore, approvalStore }),
  { stdout, stdin, stderr: new FakeStderr(), exitOnCtrlC: false, patchConsole: false },
)
rerender = () => {
  app.rerender(React.createElement(Chat, { channel, questionStore, approvalStore }))
}

// Wait for Chat and PromptInput to commit the initial frame before typing.
await settle(() => {
  const raw = stdout.frames.join('')
  return raw.includes('const answer = 42') && raw.includes('❯')
}, { timeoutMs: 4000 })

// --- 1. `/copy`: strips invisible ⏵ prefix, copies raw Markdown, never submits ---
stdin.write('/copy\r')

const copiedFirst = await settled(
  () => osc52Payloads(stdout.frames.join('')).length >= 1 && channel.notifications.length >= 1,
  { timeoutMs: 4000 },
)
const rawAfterFirst = stdout.frames.join('')
const payloadsAfterFirst = osc52Payloads(rawAfterFirst)

check('the typed /copy reaches the clipboard without sending to the model', () => {
  if (!copiedFirst) throw new Error('no OSC 52 write or toast within 4s')
  if (submitCalls !== 0) throw new Error(`expected submitCalls === 0, got ${submitCalls}`)
  if (loadOlderCalls !== 0) throw new Error(`non-folded copy must not call loadOlder, got ${loadOlderCalls}`)
})

check('the clipboard carries raw Markdown without the invisible ⏵ narration line', () => {
  if (payloadsAfterFirst[0] !== REPLY) {
    throw new Error(`clipboard mismatch: ${JSON.stringify(payloadsAfterFirst[0])}`)
  }
})

check('the success toast reports the copied character count', () => {
  const expected = t('copied-chars', { n: REPLY.length })
  if (channel.notifications.at(-1)?.text !== expected) {
    throw new Error(`toast mismatch: ${JSON.stringify(channel.notifications.at(-1))}`)
  }
})

const term = new Terminal({ cols: 100, rows: 28, scrollback: 0, allowProposedApi: true })
await writeParsed(term, rawAfterFirst)
const screen = viewportLines(term, 28).join('\n')

check('the rendered screen shows the toast and keeps the reply in transcript', () => {
  if (!screen.includes(t('copied-chars', { n: REPLY.length }))) throw new Error('toast not painted')
  if (!screen.includes('结论') || !screen.includes('const answer = 42')) throw new Error('transcript missing')
  if (screen.includes('正在总结结论')) throw new Error('invisible ⏵ line leaked into screen')
})

// --- 2. `/copy 2`: restores folded row across detached frozen snapshots in one call ---
stdin.write('/copy 2\r')

const copiedSecond = await settled(
  () => osc52Payloads(stdout.frames.join('')).length >= 2 && channel.notifications.length >= 2,
  { timeoutMs: 4000 },
)
const payloadsAfterSecond = osc52Payloads(stdout.frames.join(''))

check('/copy 2 restores a folded reply across frozen snapshots in one call and strips ⏵', () => {
  if (!copiedSecond) throw new Error('folded /copy 2 did not copy within 4s')
  if (loadOlderCalls !== 1) throw new Error(`expected 1 loadOlder call, got ${loadOlderCalls}`)
  if (payloadsAfterSecond[1] !== OLDER_REPLY) {
    throw new Error(`restored clipboard mismatch: ${JSON.stringify(payloadsAfterSecond[1])}`)
  }
  const expected = t('copied-chars', { n: OLDER_REPLY.length })
  if (channel.notifications.at(-1)?.text !== expected) {
    throw new Error(`restored toast mismatch: ${JSON.stringify(channel.notifications.at(-1))}`)
  }
  if (submitCalls !== 0) throw new Error(`expected submitCalls === 0, got ${submitCalls}`)
})

// --- 3. Bad argument toast hints the `/copy N` form ---
stdin.write('/copy nope\r')
const hitUsage = await settled(
  () => channel.notifications.at(-1)?.text === t('copy-usage'),
  { timeoutMs: 4000 },
)

check('invalid /copy argument toast hints the /copy N usage', () => {
  if (!hitUsage) throw new Error('usage toast not shown within 4s')
  const text = channel.notifications.at(-1)?.text ?? ''
  if (!text.includes('/copy [N]') || !text.includes('/copy 2')) {
    throw new Error(`usage toast does not hint /copy N: ${JSON.stringify(text)}`)
  }
  if (submitCalls !== 0) throw new Error(`expected submitCalls === 0, got ${submitCalls}`)
})

// --- 4. Late notify after ChannelUi lifetime ended must not reject unhandled ---
notifyLifetimeEnded = true
stdin.write('/copy\r')

const hitEndedLease = await settled(() => notifyThrewEnded, { timeoutMs: 4000 })
await new Promise<void>(resolve => setImmediate(resolve))

check('late clipboard notify after ChannelUi disposal causes no unhandled rejection', () => {
  if (!hitEndedLease) throw new Error('notify path did not run after /copy')
  if (unhandled.length > 0) throw new Error(`unhandled rejection escaped: ${String(unhandled[0])}`)
})

process.off('unhandledRejection', onUnhandled)
app.unmount()

if (failures > 0) {
  console.error(`\n${failures} check(s) failed`)
  process.exit(1)
}
console.log('\nall checks passed')
