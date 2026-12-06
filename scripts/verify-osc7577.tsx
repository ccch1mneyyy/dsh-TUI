/**
 * OSC 7577 (Program Resume Protocol) regression.
 *
 * Covers:
 * - The three official spec test vectors byte-for-byte (rev 0.6), including
 *   the clear form and a `cwd`
 * - Grammar/limits: token shape, `argv[0]` bare-vs-absolute rules (POSIX and
 *   Windows), control characters, relative `cwd`, 64-element and 2048-byte caps
 * - The launch command: launcher bin, standalone binary, `dsh --profile`, and
 *   the backend flag for non-DSH sessions
 * - Token claiming: removed from the environment before children, restored
 *   only for a replacement, feature-detect/opt-out gates
 * - Reporter state: dedupe, forced SIGCONT re-report, clear on a
 *   non-resumable session, a record removed when a new command cannot be
 *   encoded, never throwing on a dead terminal
 * - The hook end to end through a real Ink mount: session switches re-report,
 *   a fresh session clears, SIGCONT re-reports, disabling clears, and
 *   UNMOUNTING DOES NOT CLEAR (the exit funnel decides that, because SIGHUP/
 *   SIGTERM must keep the record)
 *
 * Run: node --import tsx/esm scripts/verify-osc7577.tsx
 */

import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { PassThrough, Writable } from 'node:stream'
import React from 'react'
import { renderSync, Text } from '../src/ui.js'
import { TerminalWriteProvider } from '../src/ink/useTerminalNotification.js'
import { useProgramResume, type ProgramResumeInput } from '../src/ink/hooks/use-program-resume.js'
import {
  encodeProgramResume,
  encodeProgramResumeClear,
  isAbsoluteProgramPath,
  isValidOsc7577Token,
} from '../src/ink/termio/osc7577.js'
import {
  clearProgramResumeOnExit,
  consumeProgramResumeEnv,
  programResumeCommand,
  programResumeEnabled,
  programResumeReported,
  programResumeToken,
  resetProgramResumeForTests,
  restoreProgramResumeToken,
  resumeCommandPrefix,
  setProgramResumeWriter,
  syncProgramResume,
} from '../src/programResume.js'

let failed = 0
function check(name: string, fn: () => void): void {
  try {
    fn()
    console.log(`  ok - ${name}`)
  } catch (error) {
    failed++
    console.log(`  FAIL - ${name}`)
    console.log(`    ${error instanceof Error ? error.message : String(error)}`)
  }
}

async function scenario(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn()
    console.log(`  ok - ${name}`)
  } catch (error) {
    failed++
    console.log(`  FAIL - ${name}`)
    console.log(`    ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  }
}

const ESC = '\x1b'
const TOKEN = 'dummy-token-replace-me'
const PID = 74877
const TIME = 1795543200
const LAUNCHER = '/usr/local/bin/dsh-tui'
const DSH_SCRIPT = '/home/user/.local/share/pnpm/global/v11/hash/node_modules/@deepseek-ai/dsh/lib/bin.js'

const vectorOptions = { token: TOKEN, now: TIME, pid: PID, platform: 'linux' as const }

function bodyOf(sequence: string): string {
  assert.ok(sequence.startsWith(`${ESC}]7577;`), 'sequence has the OSC 7577 prefix')
  assert.ok(sequence.endsWith(`${ESC}\\`), 'sequence is ST-terminated')
  return sequence.slice(`${ESC}]7577;`.length, -`${ESC}\\`.length)
}

function pairsOf(sequence: string): Map<string, string> {
  const pairs = new Map<string, string>()
  for (const part of bodyOf(sequence).split(':')) {
    const eq = part.indexOf('=')
    assert.ok(eq > 0, `pair "${part}" has a key and a value`)
    pairs.set(part.slice(0, eq), part.slice(eq + 1))
  }
  return pairs
}

function decodedArgv(sequence: string): string[] {
  const argv = pairsOf(sequence).get('argv')
  assert.ok(argv !== undefined, 'argv is present')
  return argv.split(',').map(value => Buffer.from(value, 'base64').toString('utf8'))
}

function decodedCwd(sequence: string): string | undefined {
  const cwd = pairsOf(sequence).get('cwd')
  return cwd === undefined ? undefined : Buffer.from(cwd, 'base64').toString('utf8')
}

function expectedMac(bodyWithoutMac: string): string {
  return createHash('sha256').update(`${bodyWithoutMac}:${TOKEN}`, 'utf8').digest('hex')
}

// -----------------------------------------------------------------------------
// 1. Official test vectors
// -----------------------------------------------------------------------------
console.log('official spec test vectors')

check('neovim report matches the spec byte-for-byte', () => {
  const sequence = encodeProgramResume(
    ['nvim', '-S', '/home/user/.local/state/nvim/sessions/8f2c1d.vim'],
    vectorOptions,
  )
  assert.equal(
    sequence,
    `${ESC}]7577;pid=74877:time=1795543200:` +
      'argv=bnZpbQ==,LVM=,L2hvbWUvdXNlci8ubG9jYWwvc3RhdGUvbnZpbS9zZXNzaW9ucy84ZjJjMWQudmlt:' +
      'mac=9dbb99bfb856749a87563839d7ce9062818d78cf25909db93f309e0cd3b1909b' +
      `${ESC}\\`,
  )
})

check('clear report matches the spec byte-for-byte', () => {
  assert.equal(
    encodeProgramResumeClear({ token: TOKEN, now: TIME, pid: PID }),
    `${ESC}]7577;pid=74877:time=1795543200:clear=1:` +
      'mac=c30603369f98fef581a4098be889175b0c74f0641e49f8b25f4326cb38f97c93' +
      `${ESC}\\`,
  )
})

check('lazygit report with cwd matches the spec byte-for-byte', () => {
  assert.equal(
    encodeProgramResume(['lazygit'], { ...vectorOptions, cwd: '/home/user/src/project' }),
    `${ESC}]7577;pid=74877:time=1795543200:argv=bGF6eWdpdA==:` +
      'cwd=L2hvbWUvdXNlci9zcmMvcHJvamVjdA==:' +
      'mac=35cb909805c380336efd3689a125acc774a9dec8422a1d21492ebec06ca758e1' +
      `${ESC}\\`,
  )
})

check('mac covers every byte before the final :mac= plus ":" plus the token', () => {
  const sequence = encodeProgramResume(['hermes'], vectorOptions)!
  const body = bodyOf(sequence)
  const macAt = body.lastIndexOf(':mac=')
  const before = body.slice(0, macAt)
  assert.equal(body.slice(macAt + ':mac='.length), expectedMac(before))
  assert.match(body.slice(macAt + ':mac='.length), /^[0-9a-f]{64}$/)
})

// -----------------------------------------------------------------------------
// 2. Grammar and limits
// -----------------------------------------------------------------------------
console.log('grammar and limits')

check('tokens are 22-64 characters of [A-Za-z0-9_-], nothing else', () => {
  assert.equal(isValidOsc7577Token(TOKEN), true)
  assert.equal(isValidOsc7577Token('a'.repeat(22)), true)
  assert.equal(isValidOsc7577Token('a'.repeat(64)), true)
  for (const bad of ['', 'short', 'a'.repeat(21), 'a'.repeat(65), `${TOKEN}\n`, ` ${TOKEN}`, 'bad$token_123456789012']) {
    assert.equal(isValidOsc7577Token(bad), false, `"${bad}" must not be a token`)
    assert.equal(encodeProgramResume(['hermes'], { ...vectorOptions, token: bad }), null)
    assert.equal(encodeProgramResumeClear({ token: bad, now: TIME, pid: PID }), null)
  }
})

check('argv[0] must be a bare command name or an absolute path', () => {
  for (const argv of [[], [''], ['./run.sh'], ['bin/run'], ['-hermes'], ['C:hermes.exe']]) {
    assert.equal(encodeProgramResume(argv, vectorOptions), null, `argv ${JSON.stringify(argv)} must be refused`)
  }
  assert.notEqual(encodeProgramResume(['hermes'], vectorOptions), null)
  assert.notEqual(encodeProgramResume(['/usr/local/bin/hermes'], vectorOptions), null)
})

check('Windows argv[0] rules use drive+separator and UNC, not rooted/relative forms', () => {
  const win = (arg: string): boolean =>
    encodeProgramResume([arg], { ...vectorOptions, platform: 'win32' }) !== null
  assert.equal(win('hermes'), true)
  assert.equal(win('C:\\Program Files\\hermes.exe'), true)
  assert.equal(win('c:/hermes/hermes.exe'), true)
  assert.equal(win('\\\\server\\share\\hermes.exe'), true)
  assert.equal(win('//server/share/hermes.exe'), true)
  // Rooted on the current drive and drive-relative are NOT absolute (rev 0.6).
  assert.equal(win('\\hermes.exe'), false)
  assert.equal(win('/hermes.exe'), false)
  assert.equal(win('C:hermes.exe'), false)
  assert.equal(isAbsoluteProgramPath('C:\\x', 'win32'), true)
  assert.equal(isAbsoluteProgramPath('/x', 'linux'), true)
  assert.equal(isAbsoluteProgramPath('x', 'linux'), false)
})

check('empty arguments are legal everywhere except as argv[0]', () => {
  const sequence = encodeProgramResume(['hermes', '', 'x'], vectorOptions)
  assert.notEqual(sequence, null)
  assert.deepEqual(decodedArgv(sequence!), ['hermes', '', 'x'])
})

check('control characters in decoded argv or cwd are refused', () => {
  for (const argv of [['hermes', 'a\nb'], ['hermes', 'a\x1bb'], ['hermes', 'a\x7fb'], ['hermes', 'a\u0085b']]) {
    assert.equal(encodeProgramResume(argv, vectorOptions), null)
  }
  assert.equal(encodeProgramResume(['hermes'], { ...vectorOptions, cwd: '/tmp/a\nb' }), null)
})

check('cwd must be absolute', () => {
  assert.equal(encodeProgramResume(['hermes'], { ...vectorOptions, cwd: 'project' }), null)
  assert.equal(encodeProgramResume(['hermes'], { ...vectorOptions, cwd: './project' }), null)
  assert.notEqual(encodeProgramResume(['hermes'], { ...vectorOptions, cwd: '/tmp/project' }), null)
  assert.equal(
    encodeProgramResume(['hermes'], { ...vectorOptions, platform: 'win32', cwd: 'C:project' }),
    null,
  )
})

check('at most 64 argv elements and at most 2048 bytes for the whole sequence', () => {
  assert.equal(encodeProgramResume(Array<string>(65).fill('a'), vectorOptions), null)
  assert.notEqual(encodeProgramResume(Array<string>(64).fill('a'), vectorOptions), null)
  assert.equal(encodeProgramResume(['hermes', 'x'.repeat(2000)], vectorOptions), null)
  const largest = encodeProgramResume(['hermes', 'x'.repeat(1400)], vectorOptions)
  if (largest !== null) assert.ok(Buffer.byteLength(largest, 'utf8') <= 2048)
})

check('pid and time must be positive integers', () => {
  for (const pid of [0, -1, 1.5]) {
    assert.equal(encodeProgramResume(['hermes'], { ...vectorOptions, pid }), null)
    assert.equal(encodeProgramResumeClear({ token: TOKEN, now: TIME, pid }), null)
  }
  for (const now of [0, -1, 1.5]) {
    assert.equal(encodeProgramResume(['hermes'], { ...vectorOptions, now }), null)
    assert.equal(encodeProgramResumeClear({ token: TOKEN, now, pid: PID }), null)
  }
})

// -----------------------------------------------------------------------------
// 3. The launch command
// -----------------------------------------------------------------------------
console.log('launch command')

check('an absolute launcher bin is the prefix itself', () => {
  assert.deepEqual(
    resumeCommandPrefix({ env: { DSH_TUI_LAUNCHER_PATH: LAUNCHER }, argv: [], platform: 'linux' }),
    [LAUNCHER],
  )
  assert.deepEqual(
    resumeCommandPrefix({ env: { DSH_TUI_LAUNCHER_PATH: '/x/bin/dsh-tui.js' }, argv: [], platform: 'darwin' }),
    ['/x/bin/dsh-tui.js'],
  )
})

check('a relative launcher falls back to the PATH command', () => {
  assert.deepEqual(
    resumeCommandPrefix({ env: { DSH_TUI_LAUNCHER_PATH: 'bin/dsh-tui' }, argv: [], platform: 'linux' }),
    ['dsh-tui'],
  )
})

check('Windows cannot exec a JS bin directly: node runs the launcher', () => {
  assert.deepEqual(
    resumeCommandPrefix({
      env: { DSH_TUI_LAUNCHER_PATH: 'C:\\tools\\dsh-tui\\bin\\dsh-tui.js' },
      argv: [],
      platform: 'win32',
      execPath: 'C:\\Program Files\\nodejs\\node.exe',
    }),
    ['C:\\Program Files\\nodejs\\node.exe', 'C:\\tools\\dsh-tui\\bin\\dsh-tui.js'],
  )
})

check('the standalone binary wins over the npm launcher', () => {
  assert.deepEqual(
    resumeCommandPrefix({
      env: { DSH_TUI_STANDALONE_BINARY: '/opt/dsh-tui', DSH_TUI_LAUNCHER_PATH: LAUNCHER },
      argv: [],
      platform: 'linux',
    }),
    ['/opt/dsh-tui'],
  )
})

check('a non-default profile rides along on the launcher path', () => {
  assert.deepEqual(
    resumeCommandPrefix({
      env: { DSH_TUI_LAUNCHER_PATH: LAUNCHER, DSH_TUI_PROFILE: 'custom' },
      argv: [],
      platform: 'linux',
    }),
    [LAUNCHER, '--profile', 'custom'],
  )
  assert.deepEqual(
    resumeCommandPrefix({ env: { DSH_TUI_LAUNCHER_PATH: LAUNCHER }, argv: ['--profile', 'custom'], platform: 'linux' }),
    [LAUNCHER, '--profile', 'custom'],
  )
  // The launcher's own default stays implicit.
  assert.deepEqual(
    resumeCommandPrefix({
      env: { DSH_TUI_LAUNCHER_PATH: LAUNCHER, DSH_TUI_PROFILE: 'dsh-tui' },
      argv: [],
      platform: 'linux',
    }),
    [LAUNCHER],
  )
})

check('a dsh --profile boot resumes through dsh and its -- separator', () => {
  assert.deepEqual(
    resumeCommandPrefix({
      env: {},
      argv: [process.execPath, DSH_SCRIPT, '--profile', 'dsh-tui', '--'],
      platform: 'linux',
    }),
    ['dsh', '--profile', 'dsh-tui', '--'],
  )
  assert.deepEqual(
    resumeCommandPrefix({
      env: {},
      argv: [process.execPath, DSH_SCRIPT, '--profile=custom', '--'],
      platform: 'linux',
    }),
    ['dsh', '--profile', 'custom', '--'],
  )
  assert.deepEqual(
    resumeCommandPrefix({ env: { DSH_TUI_PROFILE: 'dsh-tui' }, argv: [], platform: 'linux' }),
    ['dsh', '--profile', 'dsh-tui', '--'],
  )
})

check('no launcher and no profile yields no command at all', () => {
  assert.equal(resumeCommandPrefix({ env: {}, argv: ['a prompt'], platform: 'linux' }), undefined)
})

check('the resume command adds --backend only for a non-DSH session', () => {
  resetProgramResumeForTests()
  consumeProgramResumeEnv({
    env: { OSC7577_TOKEN: TOKEN, DSH_TUI_LAUNCHER_PATH: LAUNCHER },
    argv: [],
    platform: 'linux',
  })
  assert.deepEqual(programResumeCommand('dsh', 'sess-1'), [LAUNCHER, '--resume', 'sess-1'])
  assert.deepEqual(programResumeCommand('claude', 'sess-1'), [LAUNCHER, '--backend', 'claude', '--resume', 'sess-1'])
  assert.equal(programResumeCommand('dsh', '-sess'), undefined)
  assert.equal(programResumeCommand('dsh', ''), undefined)
})

check('a direct dsh --profile boot reports no backend it cannot select from argv', () => {
  const previousTitle = process.title
  try {
    resetProgramResumeForTests()
    consumeProgramResumeEnv({
      env: { OSC7577_TOKEN: TOKEN },
      argv: [process.execPath, DSH_SCRIPT, '--profile', 'dsh-tui', '--'],
      platform: 'linux',
    })
    // Rex matches the process by argv0; the direct host reports `dsh`.
    assert.equal(process.title, 'dsh')
    assert.deepEqual(
      programResumeCommand('dsh', 'sess-1'),
      ['dsh', '--profile', 'dsh-tui', '--', '--resume', 'sess-1'],
    )
    assert.equal(programResumeCommand('claude', 'sess-1'), undefined)
  } finally {
    process.title = previousTitle
  }
})

check('a launcher-hosted boot does not rename the process', () => {
  const previousTitle = process.title
  try {
    resetProgramResumeForTests()
    consumeProgramResumeEnv({
      env: { OSC7577_TOKEN: TOKEN, DSH_TUI_LAUNCHER_PATH: LAUNCHER },
      argv: [],
      platform: 'linux',
    })
    assert.equal(process.title, previousTitle)
  } finally {
    process.title = previousTitle
  }
})

// -----------------------------------------------------------------------------
// 4. Token claiming and gates
// -----------------------------------------------------------------------------
console.log('token claiming and gates')

function claim(overrides: NodeJS.ProcessEnv = {}, options: { pid?: number; argv?: readonly string[] } = {}): NodeJS.ProcessEnv {
  resetProgramResumeForTests(TIME)
  const env: NodeJS.ProcessEnv = {
    OSC7577_TOKEN: TOKEN,
    DSH_TUI_LAUNCHER_PATH: LAUNCHER,
    ...overrides,
  }
  consumeProgramResumeEnv({ env, argv: options.argv ?? [], platform: 'linux', pid: options.pid ?? PID })
  return env
}

check('claiming removes the token from the environment before any child sees it', () => {
  const env = claim()
  assert.equal(env.OSC7577_TOKEN, undefined)
  assert.equal(programResumeToken(), TOKEN)
  assert.equal(programResumeEnabled(true, {}), true)
})

check('a malformed token is still scrubbed and disables reporting', () => {
  const env = claim({ OSC7577_TOKEN: 'too-short' })
  assert.equal(env.OSC7577_TOKEN, undefined)
  assert.equal(programResumeToken(), undefined)
  assert.equal(programResumeEnabled(true, {}), false)
})

check('no token means no reporting (feature detection)', () => {
  resetProgramResumeForTests(TIME)
  consumeProgramResumeEnv({ env: { DSH_TUI_LAUNCHER_PATH: LAUNCHER }, argv: [], platform: 'linux' })
  assert.equal(programResumeEnabled(true, {}), false)
})

check('a pane with no safe resume command reports nothing', () => {
  resetProgramResumeForTests(TIME)
  consumeProgramResumeEnv({ env: { OSC7577_TOKEN: TOKEN }, argv: [], platform: 'linux' })
  assert.equal(programResumeEnabled(true, {}), false)
  assert.equal(programResumeCommand('dsh', 'sess-1'), undefined)
})

check('claiming is idempotent', () => {
  claim()
  const second = { OSC7577_TOKEN: 'b'.repeat(32), DSH_TUI_LAUNCHER_PATH: '/other/dsh-tui' }
  consumeProgramResumeEnv({ env: second, argv: [], platform: 'linux' })
  assert.equal(second.OSC7577_TOKEN, 'b'.repeat(32), 'a later claim does not consume again')
  assert.equal(programResumeToken(), TOKEN)
})

check('a replacement gets the token back explicitly, ordinary children do not', () => {
  claim()
  const child: NodeJS.ProcessEnv = { PATH: '/usr/bin' }
  restoreProgramResumeToken(child)
  assert.equal(child.OSC7577_TOKEN, TOKEN)
  assert.equal(process.env.OSC7577_TOKEN, undefined, 'the process environment stays scrubbed')
})

check('the opt-out accepts the usual falsy spellings, and the TTY gate is hard', () => {
  claim()
  for (const off of ['0', 'false', 'no', 'off']) {
    assert.equal(programResumeEnabled(true, { DSH_TUI_PROGRAM_RESUME: off }), false, `${off} disables`)
  }
  for (const on of [undefined, '', '1', 'true', 'yes', 'on']) {
    const env: NodeJS.ProcessEnv = on === undefined ? {} : { DSH_TUI_PROGRAM_RESUME: on }
    assert.equal(programResumeEnabled(true, env), true, `${String(on)} keeps reporting on`)
  }
  assert.equal(programResumeEnabled(false, {}), false)
})

// -----------------------------------------------------------------------------
// 5. Reporter state
// -----------------------------------------------------------------------------
console.log('reporter state')

function reported(sequence: string): { clear: boolean; argv: string[] } {
  const pairs = pairsOf(sequence)
  return { clear: pairs.get('clear') === '1', argv: pairs.has('argv') ? decodedArgv(sequence) : [] }
}

check('an unchanged target is a no-op; force re-reports it', () => {
  claim()
  const writes: string[] = []
  setProgramResumeWriter(sequence => void writes.push(sequence))
  const target = { argv: [LAUNCHER, '--resume', 'sess-1'], cwd: '/tmp/project' }
  assert.equal(syncProgramResume(target), true)
  assert.equal(syncProgramResume(target), false)
  assert.equal(writes.length, 1)
  assert.equal(syncProgramResume(target, { force: true }), true)
  assert.equal(writes.length, 2)
  assert.deepEqual(reported(writes[1]!), { clear: false, argv: target.argv })
  assert.equal(decodedCwd(writes[1]!), '/tmp/project')
  assert.equal(programResumeReported(), true)
})

check('a session switch re-reports the new command', () => {
  claim()
  const writes: string[] = []
  setProgramResumeWriter(sequence => void writes.push(sequence))
  syncProgramResume({ argv: [LAUNCHER, '--resume', 'sess-1'] })
  syncProgramResume({ argv: [LAUNCHER, '--resume', 'sess-2'] })
  assert.equal(writes.length, 2)
  assert.deepEqual(reported(writes[1]!).argv, [LAUNCHER, '--resume', 'sess-2'])
})

check('a non-resumable session clears the record', () => {
  claim()
  const writes: string[] = []
  setProgramResumeWriter(sequence => void writes.push(sequence))
  syncProgramResume({ argv: [LAUNCHER, '--resume', 'sess-1'] })
  assert.equal(syncProgramResume(null), true)
  assert.equal(reported(writes[1]!).clear, true)
  assert.equal(programResumeReported(), false)
  assert.equal(syncProgramResume(null), false, 'a second clear is a no-op')
})

check('an unencodable new command clears the old record instead of keeping it', () => {
  claim()
  const writes: string[] = []
  setProgramResumeWriter(sequence => void writes.push(sequence))
  syncProgramResume({ argv: [LAUNCHER, '--resume', 'sess-1'] })
  syncProgramResume({ argv: [LAUNCHER, '--resume', 'x'.repeat(3000)] })
  assert.equal(writes.length, 2)
  assert.equal(reported(writes[1]!).clear, true)
  assert.equal(programResumeReported(), false)
})

check('exit clear runs once and never throws on a dead terminal', () => {
  claim()
  setProgramResumeWriter(sequence => void voidSequence.push(sequence))
  const voidSequence: string[] = []
  syncProgramResume({ argv: [LAUNCHER, '--resume', 'sess-1'] })
  assert.equal(clearProgramResumeOnExit(), true)
  assert.equal(clearProgramResumeOnExit(), false)
  assert.equal(reported(voidSequence[1]!).clear, true)

  claim()
  syncProgramResume({ argv: [LAUNCHER, '--resume', 'sess-2'] })
  setProgramResumeWriter(() => { throw new Error('EIO') })
  assert.equal(clearProgramResumeOnExit(), false, 'a throwing writer is reported, not raised')
})

// -----------------------------------------------------------------------------
// 6. The hook end to end through a real Ink mount
// -----------------------------------------------------------------------------
console.log('hook end to end')

class FakeStdout extends Writable {
  isTTY = true
  columns = 80
  rows = 24
  output = ''

  _write(chunk: unknown, _encoding: BufferEncoding, callback: () => void): void {
    this.output += String(chunk)
    callback()
  }
}

class FakeStderr extends Writable {
  isTTY = true

  _write(_chunk: unknown, _encoding: BufferEncoding, callback: () => void): void {
    callback()
  }
}

class FakeStdin extends PassThrough {
  isTTY = true
  isRaw = false

  setRawMode(enabled: boolean): this {
    this.isRaw = enabled
    return this
  }
}

type HookInput = ProgramResumeInput

function mountHook(initial: HookInput) {
  const stdout = new FakeStdout()
  const stderr = new FakeStderr()
  const stdin = new FakeStdin()

  function Harness({ input }: { input: HookInput }): React.ReactElement {
    useProgramResume(input)
    return React.createElement(Text, null, 'probe')
  }

  const tree = (input: HookInput): React.ReactElement =>
    React.createElement(
      TerminalWriteProvider,
      { value: (data: string) => { stdout.write(data) } },
      React.createElement(Harness, { input }),
    )

  const instance = renderSync(tree(initial), {
    stdin,
    stdout,
    stderr,
    exitOnCtrlC: false,
    patchConsole: false,
  })

  /** The OSC 7577 bodies this mount wrote, in order. */
  const bodies = (): string[] =>
    [...stdout.output.matchAll(/\x1b\]7577;([^\x1b\x07]*)\x1b\\/g)].map(match => match[1]!)

  return {
    instance,
    set: (next: HookInput) => { instance.rerender(tree(next)) },
    bodies,
  }
}

const flush = async (): Promise<void> => { await new Promise<void>(resolve => setImmediate(resolve)) }

const input = (overrides: Partial<HookInput> = {}): HookInput => ({
  enabled: true,
  sessionId: 'sess-1',
  backendId: 'dsh',
  resumable: true,
  cwd: '/home/user/src/project',
  ...overrides,
})

await scenario('mount reports the active resumable session, deduped on re-render', async () => {
  claim()
  const { instance, set, bodies } = mountHook(input())
  await flush()
  assert.equal(bodies().length, 1)
  const first = `\x1b]7577;${bodies()[0]!}\x1b\\`
  assert.deepEqual(decodedArgv(first), [LAUNCHER, '--resume', 'sess-1'])
  assert.equal(decodedCwd(first), '/home/user/src/project')

  set(input())
  await flush()
  assert.equal(bodies().length, 1, 'an unchanged input writes nothing')
  instance.unmount()
})

await scenario('session switch re-reports; a fresh session clears; a saved one reports again', async () => {
  claim()
  const { instance, set, bodies } = mountHook(input())
  await flush()

  set(input({ sessionId: 'sess-2' }))
  await flush()
  assert.equal(bodies().length, 2)
  assert.deepEqual(decodedArgv(`\x1b]7577;${bodies()[1]!}\x1b\\`), [LAUNCHER, '--resume', 'sess-2'])

  set(input({ sessionId: 'fresh', resumable: false }))
  await flush()
  assert.equal(bodies().length, 3)
  assert.match(bodies()[2]!, /:clear=1:/)

  set(input({ sessionId: 'fresh', resumable: true }))
  await flush()
  assert.equal(bodies().length, 4)
  assert.deepEqual(decodedArgv(`\x1b]7577;${bodies()[3]!}\x1b\\`), [LAUNCHER, '--resume', 'fresh'])
  instance.unmount()
})

await scenario('a non-DSH backend carries --backend', async () => {
  claim()
  const { instance, bodies } = mountHook(input({ backendId: 'claude' }))
  await flush()
  assert.deepEqual(decodedArgv(`\x1b]7577;${bodies()[0]!}\x1b\\`), [LAUNCHER, '--backend', 'claude', '--resume', 'sess-1'])
  instance.unmount()
})

await scenario('a channel with no resolved cwd omits the key instead of failing', async () => {
  claim()
  const { instance, bodies } = mountHook(input({ cwd: '' }))
  await flush()
  assert.equal(bodies().length, 1)
  assert.equal(pairsOf(`\x1b]7577;${bodies()[0]!}\x1b\\`).has('cwd'), false)
  instance.unmount()
})

await scenario('SIGCONT re-reports the same command (another program may have replaced it)', async () => {
  claim()
  const { instance, bodies } = mountHook(input())
  await flush()
  assert.equal(bodies().length, 1)
  process.emit('SIGCONT', 'SIGCONT')
  await flush()
  assert.equal(bodies().length, 2)
  assert.deepEqual(decodedArgv(`\x1b]7577;${bodies()[1]!}\x1b\\`), [LAUNCHER, '--resume', 'sess-1'])
  instance.unmount()
})

await scenario('turning reporting off clears the record', async () => {
  claim()
  const { instance, set, bodies } = mountHook(input())
  await flush()
  set(input({ enabled: false }))
  await flush()
  assert.equal(bodies().length, 2)
  assert.match(bodies()[1]!, /:clear=1:/)
  instance.unmount()
})

await scenario('unmount does NOT clear: the exit funnel decides (signals must keep it)', async () => {
  claim()
  const { instance, bodies } = mountHook(input())
  await flush()
  assert.equal(bodies().length, 1)
  instance.unmount()
  await flush()
  assert.equal(bodies().length, 1, 'unmount leaves the record in place')
  assert.equal(programResumeReported(), true)
  assert.equal(clearProgramResumeOnExit(), true)
})

console.log(failed === 0 ? '\nPASS' : `\nFAIL (${failed})`)
process.exitCode = failed === 0 ? 0 : 1
