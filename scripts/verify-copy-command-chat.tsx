/**
 * `/copy [N]` end-to-end regression: the real Chat screen, a fake channel
 * with one projected assistant reply, and a typed `/copy`.
 *
 * Asserts the three user-visible effects:
 *   - the composed line is recognized as the built-in command, not sent to
 *     the model;
 *   - the clipboard OSC 52 sequence carries the reply's raw Markdown;
 *   - the toast reports the copied character count on the rendered screen.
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
  { QuestionStore },
  { ApprovalStore },
  { setLang, t },
  { Terminal },
  { settled, viewportLines },
] = await Promise.all([
  import('node:stream'),
  import('react'),
  import('../src/ui.js'),
  import('../src/screens/Chat.js'),
  import('../src/dsh-adapter/questions.js'),
  import('../src/dsh-adapter/approvals.js'),
  import('../src/i18n.js'),
  import('@xterm/headless'),
  import('./lib/term-test.mjs'),
])

setLang('zh')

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

let rerender = (): void => {}
const channel = {
  whaleIdle: false,
  version: 0,
  rows: [
    { id: 0, kind: 'user', text: '把上一轮回答复制出来' },
    { id: 1, kind: 'assistant', text: REPLY },
  ],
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
  submit() {},
  cancel() {},
  clear() {},
  loadOlder: () => 0,
  notify(text: string, options: { color?: string; timeoutMs?: number } = {}) {
    this.notifications.push({ id: this.notifications.length + 1, text, ...options })
    this.version += 1
    rerender()
  },
  listModels: () => Promise.resolve([]),
  listSessions: () => [],
  setResumeTarget() {},
} as never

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

// Let the App shell's terminal queries and first commits settle.
await new Promise(resolve => setTimeout(resolve, 600))
stdin.write('/copy\r')

const copied = await settled(
  () => stdout.frames.join('').includes('\x1b]52;c;') && channel.notifications.length > 0,
  { timeoutMs: 4000 },
)
const raw = stdout.frames.join('')
const sequence = /\x1b\]52;c;([A-Za-z0-9+/=]+)(?:\x07|\x1b\\)/.exec(raw)

check('the typed /copy reaches the clipboard', () => {
  if (!copied) throw new Error('no OSC 52 write or toast within 4s')
  if (sequence === null) throw new Error('OSC 52 clipboard sequence missing')
})

check('the clipboard carries the reply raw Markdown, not its rendered form', () => {
  if (sequence === null) throw new Error('missing OSC 52 sequence')
  const text = Buffer.from(sequence[1]!, 'base64').toString('utf8')
  if (text !== REPLY) throw new Error(`clipboard mismatch: ${JSON.stringify(text)}`)
})

check('the success toast reports the copied character count', () => {
  const expected = t('copied-chars', { n: REPLY.length })
  if (channel.notifications.at(-1)?.text !== expected) {
    throw new Error(`toast mismatch: ${JSON.stringify(channel.notifications.at(-1))}`)
  }
})

const term = new Terminal({ cols: 100, rows: 28, scrollback: 0, allowProposedApi: true })
await new Promise(resolve => term.write(raw, resolve))
const screen = viewportLines(term, 28).join('\n')

check('the rendered screen shows the toast', () => {
  if (!screen.includes(t('copied-chars', { n: REPLY.length }))) throw new Error('toast not painted')
})

check('the reply stays in the transcript after copying', () => {
  if (!screen.includes('结论') || !screen.includes('const answer = 42')) throw new Error('transcript missing')
})

app.unmount()

if (failures > 0) {
  console.error(`\n${failures} check(s) failed`)
  process.exit(1)
}
console.log('\nall checks passed')
