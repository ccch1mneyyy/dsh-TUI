/** JediTerm appended repaints own the frame, not the shell rows above it. */
import './lib/fake-home.mjs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { stripVTControlCharacters } from 'node:util'

const ordinary = process.argv.includes('--ordinary')
process.env.DSH_TUI_LANG = 'en'
process.env.TERMINAL_EMULATOR = ordinary ? '' : 'JetBrains-JediTerm'
process.env.TERM_PROGRAM = ordinary ? 'WezTerm' : ''
for (const key of ['TMUX', 'ZELLIJ', 'DSH_TUI_RENDER_LOG', 'DSH_TUI_DEBUG_MOUSE']) delete process.env[key]

const [React, { PassThrough, Writable }, { Terminal }, ui, { default: instances }, { settled, writeParsed, viewportLines }, { isInputSuppressed }] = await Promise.all([
  import('react'), import('node:stream'), import('@xterm/headless'), import('../src/ui.js'),
  import('../src/ink/instances.js'), import('./lib/term-test.mjs'), import('../src/ink/input-suppression.js'),
])
let checks = 0, failed = 0
function check(label: string, ok: boolean): void {
  checks++; if (!ok) failed++
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}`)
}
async function mount(cols: number, rows: number, tall = false, atBottom = false) {
  const term = new Terminal({ cols, rows, scrollback: 500, allowProposedApi: true })
  await writeParsed(term, atBottom
    ? '\r\n'.repeat(rows - 2) + 'PREVIOUS-SHELL-LINE\r\n'
    : 'SHELL-HISTORY-ANCHOR\r\nprompt$ dsh\r\n')
  if (atBottom && (term.buffer.active.cursorY !== rows - 1 || viewportLines(term)[rows - 2] !== 'PREVIOUS-SHELL-LINE')) {
    throw new Error('Expected the shell line directly above a bottom-row launch')
  }
  class Input extends PassThrough {
    isTTY = true
    isRaw = false
    setRawMode(value: boolean): this { this.isRaw = value; return this }
    ref(): this { return this }
    unref(): this { return this }
  }
  const stdin = new Input(), chunks: string[] = [], inputs: string[] = [], expectedInputs: string[] = []
  const replies: ReturnType<typeof setTimeout>[] = []
  let frames = 0
  class Output extends Writable {
    isTTY = true
    columns = cols
    rows = rows
    _write(value: unknown, _encoding: BufferEncoding, done: () => void): void {
      const text = String(value); chunks.push(text)
      if (text.includes('\x1b[c')) replies.push(setTimeout(() => stdin.write('\x1b[?1;2c'), 0))
      term.write(text, done)
    }
  }
  const stdout = new Output()
  const stderr = new Writable({ write(_value, _encoding, done) { done() } })
  const allLines = (): string[] => Array.from({ length: term.buffer.active.length }, (_, y) => term.buffer.active.getLine(y)?.translateToString(true) ?? '')
  const viewport = (): string[] => viewportLines(term)
  const has = (value: string): boolean => allLines().some(line => line.includes(value))
  function Scene(): React.ReactNode {
    const [phase, setPhase] = React.useState(0)
    ui.useInput((input, key) => {
      inputs.push(key.ctrl ? `ctrl+${input}` : input)
      if (key.ctrl && input === 'l') instances.get(stdout as never)?.forceRedraw()
      else if (input === 'n') setPhase(value => value + 1)
    })
    const label = `ANCHOR_${String.fromCharCode(65 + phase)}`
    return <ui.Text>{tall ? Array.from({ length: rows + 5 }, (_, y) => `row-${String(y).padStart(2, '0')} ${label}`).join('\n') : label}</ui.Text>
  }
  const instance = await ui.render(<Scene />, {
    stdin: stdin as never, stdout: stdout as never, stderr: stderr as never,
    patchConsole: false, exitOnCtrlC: false, terminalImages: false, onFrame: () => { frames++ },
  })
  const exited = instance.waitUntilExit()
  const ink = instances.get(stdout as never)
  if (!ink) throw new Error('Mounted renderer not found')
  // onFrame witnesses real renders even if a one-row diff writes no text.
  // The Writable callback also waits for all queued xterm parsing to finish.
  const parsed = (): Promise<void> => new Promise(resolve => stdout.write('', () => resolve()))
  const afterFrame = async (before: number): Promise<void> => {
    if (!await settled(() => frames > before)) throw new Error('Expected actual renderer frame')
    await parsed()
  }
  const key = (value: string): void => {
    expectedInputs.push(value === '\x0c' ? 'ctrl+l' : value)
    stdin.write(value)
  }
  const close = async (): Promise<void> => {
    await instance.unmount(); await exited
    for (const reply of replies) clearTimeout(reply)
    term.dispose(); stdin.destroy(); stdout.destroy(); stderr.destroy()
  }
  return { term, stdin, stdout, chunks, inputs, expectedInputs, allLines, viewport, has, ink, key, parsed, afterFrame, close, frames: () => frames }
}
if (!ordinary) {
  const h = await mount(80, 24, false, true)
  try {
    check('bottom-row launch paints the first frame', await settled(() => h.has('ANCHOR_A')))
    await h.parsed()
    check('first frame preserves the preceding shell line', h.has('PREVIOUS-SHELL-LINE'))
    const depth = h.term.buffer.active.baseY
    h.key('n')
    check('next frame retains shell history without scrolling again', await settled(() => h.has('ANCHOR_B')) &&
      h.has('PREVIOUS-SHELL-LINE') && h.term.buffer.active.baseY === depth)
  } finally { await h.close() }
}
const cases = ordinary ? [[80, 24, false]] as const : [[80, 24, false], [36, 12, false], [80, 24, true], [36, 12, true]] as const
for (const [cols, rows, tall] of cases) {
  const name = `${ordinary ? 'WezTerm' : 'JediTerm'}/${cols}x${rows}/${tall ? 'tall' : 'short'}`
  const h = await mount(cols, rows, tall)
  const historyOnce = (): boolean => h.allLines().filter(line => line.includes('SHELL-HISTORY-ANCHOR')).length === 1
  try {
    if (!await settled(() => h.has('ANCHOR_A'))) throw new Error(`${name}: first actual cells missing`)
    check(`${name}: first paint retains shell history exactly once`, historyOnce())
    const before = h.chunks.length
    h.key('n')
    check(`${name}: ordinary input paints next frame`, await settled(() => h.has('ANCHOR_B')))
    check(`${name}: next paint retains shell history exactly once`, historyOnce())
    // JediTerm rewrites the label in full. The ordinary sparse diff writes
    // only its changed character. Select by paint payload before checking
    // the wrappers, so an unwrapped paint cannot disappear from this check.
    const frames = h.chunks.slice(before).filter(value => stripVTControlCharacters(value).includes(ordinary ? 'B' : 'ANCHOR_B'))
    check(`${name}: actual changed frame stays sync-wrapped`, frames.length > 0 && frames.every(value => value.startsWith('\x1b[?2026h') && value.endsWith('\x1b[?2026l')))
    if (!tall) {
      await writeParsed(h.term, `\x1b[${rows};1H`)
      h.ink.reanchorViewport(); h.key('n')
      check(`${name}: explicit viewport recovery paints`, await settled(() => h.has('ANCHOR_C')))
      check(`${name}: viewport recovery keeps its bottom anchor`, h.viewport().findIndex(line => line.includes('ANCHOR_C')) === rows - 2)
      h.key('n')
      check(`${name}: next appended repaint keeps recovered geometry`, await settled(() => h.viewport()[rows - 2]?.includes('ANCHOR_D') === true))
      // These real clear/handoff entry points deliberately own the viewport.
      // Ordinary terminals keep their existing top-anchored clear behavior.
      let phase = 3
      for (const action of ['Ctrl+L', 'clearScrollbackAndRedraw', 'editor return'] as const) {
        const frame = h.frames()
        if (action === 'clearScrollbackAndRedraw') {
          await writeParsed(h.term, `\x1b[HSCROLLBACK-PRECONDITION\x1b[${rows};1H\r\n`)
          const mark = h.allLines().findIndex(line => line.includes('SCROLLBACK-PRECONDITION'))
          check(`${name}: unique marker in native scrollback before clear`, mark >= 0 && mark < h.term.buffer.active.baseY)
        }
        if (action === 'Ctrl+L') h.key('\x0c')
        else if (action === 'clearScrollbackAndRedraw') h.ink.clearScrollbackAndRedraw()
        else { h.ink.enterAlternateScreen(); h.ink.exitAlternateScreen() }
        await h.afterFrame(frame)
        if (action === 'clearScrollbackAndRedraw') check(`${name}: native mark removed by immediate clear`, !h.has('SCROLLBACK-PRECONDITION'))
        const row = ordinary ? 0 : rows - 2
        check(`${name}: ${action} restores expected row ${row}`, h.viewport()[row]?.includes(`ANCHOR_${String.fromCharCode(65 + phase)}`) === true)
        if (!await settled(() => !isInputSuppressed())) throw new Error('Editor input quarantine did not finish')
        phase++; h.key('n')
        check(`${name}: next frame retains ${action} anchor`, await settled(() => h.viewport()[row]?.includes(`ANCHOR_${String.fromCharCode(65 + phase)}`) === true))
      }
      check(`${name}: clear-scrollback removes old shell history`, !h.has('SHELL-HISTORY-ANCHOR'))
      check(`${name}: editor returns to the normal buffer`, h.term.buffer.active.type === 'normal')
    }
    check(`${name}: each key reaches the real input handler once`, JSON.stringify(h.inputs) === JSON.stringify(h.expectedInputs))
    console.log(`SCREEN ${JSON.stringify({ name, viewport: h.viewport(), scope: 'synthetic terminal identity; actual Ink/xterm cells, not a physical IDE' })}`)
  } finally { await h.close() }
  check(`${name}: raw mode restored`, h.stdin.isRaw === false)
}
if (!ordinary) {
  for (const drift of [false, true]) {
    for (const action of ['forceRedraw', 'clearScrollbackAndRedraw', 'editor return'] as const) {
      const name = `JediTerm/${drift ? '24-to-1-before-resize-event' : 'stable-one-row'}/${action}`
      const h = await mount(80, 24)
      try {
        if (!await settled(() => h.has('ANCHOR_A'))) throw new Error(`${name}: first actual cells missing`)
        if (action === 'editor return' && drift) h.ink.enterAlternateScreen()
        const resized = h.frames()
        h.term.resize(80, 1); h.stdout.rows = 1
        if (!drift) { h.stdout.emit('resize'); await h.afterFrame(resized) }
        if (action === 'editor return' && !drift) h.ink.enterAlternateScreen()
        const before = h.chunks.length, frame = h.frames()
        if (action === 'editor return') h.ink.exitAlternateScreen()
        else h.ink[action]()
        await h.afterFrame(frame)
        if (!await settled(() => !isInputSuppressed())) throw new Error('Editor input quarantine did not finish')
        const next = h.frames()
        h.key('n'); await h.afterFrame(next)
        // A one-row viewport has no separate cursor-park row. No queued
        // viewport repaint may erase its only row without painting content.
        check(`${name}: no empty absolute viewport erase`, !h.chunks.slice(before).join('').includes('\x1b[H\x1b[J'))
        if (drift) check(`${name}: resized content survives the following frame`, h.viewport().some(line => line.includes('ANCHOR_')))
        check(`${name}: real input dispatch remains single`, JSON.stringify(h.inputs) === JSON.stringify(h.expectedInputs))
        console.log(`SCREEN ${JSON.stringify({ name, viewport: h.viewport() })}`)
      } finally { await h.close() }
      check(`${name}: raw mode restored`, h.stdin.isRaw === false)
    }
  }
  // A fresh process ensures import-time terminal capabilities also use the
  // ordinary host identity, rather than mutating only the dynamic detector.
  const control = spawnSync(process.execPath, ['--import', 'tsx/esm', fileURLToPath(import.meta.url), '--ordinary'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)), env: process.env, encoding: 'utf8',
  })
  process.stdout.write(control.stdout)
  process.stderr.write(control.stderr)
  check('ordinary-terminal control exits successfully', control.status === 0)
}
console.log(`verify-jediterm-frame-anchor${ordinary ? '/ordinary' : ''}: ${checks} checks, ${failed} failed`)
if (failed) process.exitCode = 1
