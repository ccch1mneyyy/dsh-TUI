/**
 * Character-cell image fallback: the pure quantized grid builder, StylePool
 * compaction and overflow safety, the renderer's graphics status (including
 * probe rejection and tmux Sixel overrides), live /settings toggling,
 * transcript half-block thumbnails, and the compact unsupported preview card.
 *
 * Run: node --import tsx/esm scripts/verify-image-text-fallback.tsx
 */
process.env.DSH_TUI_LANG = 'en'
process.env.FORCE_COLOR = '0'

import assert from 'node:assert/strict'
import { PassThrough, Writable } from 'node:stream'
import React from 'react'
import xterm from '@xterm/headless'
import type { TerminalImageSource } from '../src/ink/terminal-image.js'
import type { TranscriptImage } from '../src/dsh-adapter/transcript-images.js'
import type { TerminalImageStatus } from '../src/ui.js'
import { loadSharp } from '../src/dsh-adapter/sharp.js'
import { kittyGraphics } from '../src/ink/terminal-querier.js'
import { stringWidth } from '../src/ink/stringWidth.js'
import {
  CellWidth,
  CharPool,
  HyperlinkPool,
  MAX_STYLE_POOL_SIZE,
  StylePool,
  cellAt,
  createScreen,
  setCellAt,
} from '../src/ink/screen.js'
import instances from '../src/ink/instances.js'
import { applyImageTextFallback } from '../src/tuiDisplayPrefs.js'
import { settled, viewportLines } from './lib/term-test.mjs'

const { Terminal: XTerm } = xterm
const [
  { default: chalk },
  { render, AlternateScreen, Box, Text, useTerminalImages, useTerminalImageStatus },
  { buildImageTextGrid, imageTextMode },
  { ImageTextCells },
  { clearTranscriptImageCacheForTests, TranscriptImages },
  { ImagePreviewOverlay },
] = await Promise.all([
  import('chalk'),
  import('../src/ui.js'),
  import('../src/components/messages/imageTextFallback.js'),
  import('../src/components/messages/ImageTextCells.js'),
  import('../src/components/messages/TranscriptImages.js'),
  import('../src/components/ImagePreviewOverlay.js'),
])
assert.equal(chalk.level, 0, 'FORCE_COLOR=0 must apply before chalk is evaluated')

let passed = 0
function check(name: string, ok: boolean, detail = ''): void {
  assert.ok(ok, detail === '' ? name : `${name}\n${detail}`)
  passed++
}

/** Build an RGBA source from a per-pixel colour function. */
function source(width: number, height: number, pixel: (x: number, y: number) => readonly [number, number, number, number]): TerminalImageSource {
  const data = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) data.set(pixel(x, y), (y * width + x) * 4)
  }
  return { data, width, height }
}

// Quantized on the 6×6×6 palette ({0, 51, 102, 153, 204, 255}):
// RED  (220, 40, 40)  → rgb(204,51,51)
// BLUE (40, 60, 220)  → rgb(51,51,204)
const RED = [220, 40, 40, 255] as const
const BLUE = [40, 60, 220, 255] as const
const CLEAR = [0, 0, 0, 0] as const
const Q_RED = 'rgb(204,51,51)'
const Q_BLUE = 'rgb(51,51,204)'

type Grid = ReturnType<typeof buildImageTextGrid>
const rowText = (grid: Grid, row: number): string => grid[row]!.map(run => run.text).join('')
const rowWidth = (grid: Grid, row: number): number => stringWidth(rowText(grid, row))

// --- pure grid builder ------------------------------------------------------
{
  const grid = buildImageTextGrid(source(2, 2, (_x, y) => y === 0 ? RED : BLUE), 2, 1)
  check('color: one cell stacks the quantized top pixel (fg) over the bottom pixel (bg)',
    grid.length === 1 && rowText(grid, 0) === '▀▀' && grid[0]!.length === 1 &&
      grid[0]![0]!.color === Q_RED && grid[0]![0]!.backgroundColor === Q_BLUE,
    JSON.stringify(grid))
}
{
  const grid = buildImageTextGrid(source(3, 2, (x, y) => x === 0 ? (y === 0 ? CLEAR : BLUE) : x === 1 ? CLEAR : (y === 0 ? RED : CLEAR)), 3, 1)
  check('color: a transparent half becomes ▄ / blank / ▀ with no background',
    rowText(grid, 0) === '▄ ▀' &&
      grid[0]![0]!.color === Q_BLUE && grid[0]![0]!.backgroundColor === undefined &&
      grid[0]![1]!.color === undefined && grid[0]![2]!.color === Q_RED && grid[0]![2]!.backgroundColor === undefined,
    JSON.stringify(grid))
}
{
  // Four pixels wide, one tall, into a 4×2 cell box (a 4×4 pixel grid): the
  // strip lands on pixel row 1 — the lower half of the first cell row.
  const grid = buildImageTextGrid(source(4, 1, () => RED), 4, 2)
  check('color: aspect fit letterboxes into blank cells',
    rowText(grid, 0) === '▄▄▄▄' && rowText(grid, 1) === '    ', JSON.stringify(grid))
}
{
  // 2×4 into one cell (1×2 pixels): each half averages a 2×2 checker block
  // (127.5 → quantized 153). Matching top/bottom emits a single-color space
  // with backgroundColor only, avoiding redundant fg+bg style entries.
  const checker = source(2, 4, (x, y) => (x + y) % 2 === 0 ? [0, 0, 0, 255] : [255, 255, 255, 255])
  const grid = buildImageTextGrid(checker, 1, 1)
  check('color: area average and equal halves emit a single-color background cell',
    rowText(grid, 0) === ' ' && grid[0]![0]!.color === undefined && grid[0]![0]!.backgroundColor === 'rgb(153,153,153)',
    JSON.stringify(grid))
}
{
  // Quantization stays strictly on the 6×6×6 palette ({0, 51, 102, 153, 204, 255}).
  const image = source(37, 23, (x, y) => [(x * 7) % 256, (y * 11) % 256, ((x + y) * 13) % 256, 255])
  const paletteValid = (value: string | undefined): boolean => {
    if (value === undefined) return true
    const m = /^rgb\((\d+),(\d+),(\d+)\)$/u.exec(value)
    return m !== null && [m[1], m[2], m[3]].every(n => Number(n) % 51 === 0 && Number(n) >= 0 && Number(n) <= 255)
  }
  for (const [columns, rows] of [[24, 12], [10, 5], [7, 3], [1, 1], [61, 20]] as const) {
    const grid = buildImageTextGrid(image, columns, rows)
    check(`grid ${columns}×${rows}: exact dimensions and quantized 6×6×6 palette`,
      grid.length === rows &&
        grid.every((runs, row) => rowWidth(grid, row) === columns && runs.every(r => paletteValid(r.color) && paletteValid(r.backgroundColor))),
      grid.map((_runs, row) => rowText(grid, row)).join('\n'))
  }
  const first = buildImageTextGrid(image, 24, 12)
  check('grid: memoized per source buffer and box',
    buildImageTextGrid(image, 24, 12) === first && buildImageTextGrid(image, 23, 12) !== first)
}
{
  const previous = process.env.DSH_TUI_IMAGE_TEXT_FALLBACK
  const level = chalk.level
  try {
    applyImageTextFallback(true)
    chalk.level = 3
    for (const off of ['0', 'false', 'OFF', ' no ']) {
      process.env.DSH_TUI_IMAGE_TEXT_FALLBACK = off
      check(`mode: DSH_TUI_IMAGE_TEXT_FALLBACK=${JSON.stringify(off)} turns the fallback off`, imageTextMode() === 'off')
    }
    delete process.env.DSH_TUI_IMAGE_TEXT_FALLBACK
    chalk.level = 0
    check('mode: chalk.level === 0 disables fallback (no ASCII downgrade)', imageTextMode() === 'off')
    chalk.level = 2
    check('mode: colour support uses half-blocks', imageTextMode() === 'color')
    applyImageTextFallback(false)
    check('mode: /settings false turns fallback off', imageTextMode() === 'off')
    applyImageTextFallback(true)
    check('mode: /settings true restores half-blocks', imageTextMode() === 'color')
  } finally {
    applyImageTextFallback(true)
    chalk.level = level
    if (previous === undefined) delete process.env.DSH_TUI_IMAGE_TEXT_FALLBACK
    else process.env.DSH_TUI_IMAGE_TEXT_FALLBACK = previous
  }
}

// --- StylePool compaction and overflow protection ---------------------------
{
  const pool = new StylePool()
  pool.setShadeTarget({ r: 0, g: 0, b: 0 })
  const screen = createScreen(4, 1, pool, new CharPool(), new HyperlinkPool())
  const kept = pool.intern([
    { type: 'ansi', code: '\x1b[38;2;255;0;0m', endCode: '\x1b[39m' },
    { type: 'ansi', code: '\x1b[48;2;0;0;255m', endCode: '\x1b[49m' },
  ])
  const baseForShade = pool.intern([
    { type: 'ansi', code: '\x1b[38;2;200;100;50m', endCode: '\x1b[39m' },
  ])
  const shaded = pool.withDim(baseForShade)
  const dimNoneBefore = pool.withDim(pool.none)
  setCellAt(screen, 0, 0, { char: '▀', styleId: kept, width: CellWidth.Narrow, hyperlink: undefined })
  setCellAt(screen, 1, 0, { char: 'A', styleId: shaded, width: CellWidth.Narrow, hyperlink: undefined })

  let overflowId = -1
  for (let i = 0; i < MAX_STYLE_POOL_SIZE + 64; i++) {
    const r = i & 255
    const g = (i >> 8) & 255
    const id = pool.intern([{ type: 'ansi', code: `\x1b[38;2;${r};${g};1m`, endCode: '\x1b[39m' }])
    if (i === MAX_STYLE_POOL_SIZE + 10) overflowId = id
  }
  check('StylePool: size never exceeds MAX_STYLE_POOL_SIZE and overflow does not wrap',
    pool.size === MAX_STYLE_POOL_SIZE && overflowId === pool.none,
    JSON.stringify({ size: pool.size, overflowId }))
  const overflowDim = pool.withDim(kept)
  const dimNoneAfter = pool.withDim(pool.none)
  check('StylePool: withDim overflow does not poison the cached default dim style',
    overflowDim === pool.none && dimNoneAfter === dimNoneBefore && dimNoneBefore !== pool.none,
    JSON.stringify({ dimNoneBefore, overflowDim, dimNoneAfter }))

  const beforeGen = pool.generation
  pool.compact([screen])
  const cell0 = cellAt(screen, 0, 0)!
  const cell1 = cellAt(screen, 1, 0)!
  const codes0 = pool.get(cell0.styleId).map(c => c.code)
  const codes1 = pool.get(cell1.styleId).map(c => c.code)
  check('StylePool: compact reclaims unreferenced styles and bumps generation',
    pool.generation === beforeGen + 1 && pool.size <= 5,
    JSON.stringify({ gen: pool.generation, size: pool.size }))
  check('StylePool: compact preserves live cell styles verbatim',
    codes0.includes('\x1b[38;2;255;0;0m') && codes0.includes('\x1b[48;2;0;0;255m'),
    JSON.stringify(codes0))
  check('StylePool: compact preserves shaded cell provenance (no double shading)',
    codes1.length > 0 && pool.withDim(cell1.styleId) === cell1.styleId,
    JSON.stringify({ codes1, id: cell1.styleId, redim: pool.withDim(cell1.styleId) }))
}

// --- renderer status and rendered surfaces ---------------------------------
const COLS = 80
const ROWS = 30

class FakeStdout extends Writable {
  columns = COLS
  rows = ROWS
  isTTY = true
  output = ''
  constructor(
    private readonly terminal: InstanceType<typeof XTerm>,
    private readonly failWrite?: (chunk: string) => boolean,
  ) { super() }
  override write(chunk: unknown, ...rest: unknown[]): boolean {
    const text = String(chunk)
    if (this.failWrite?.(text) === true) {
      throw new Error('simulated terminal query write error')
    }
    return super.write(chunk as never, ...(rest as [never]))
  }
  _write(chunk: unknown, _encoding: BufferEncoding, callback: () => void): void {
    this.output += String(chunk)
    this.terminal.write(String(chunk), callback)
  }
}
class FakeStderr extends Writable {
  isTTY = true
  _write(_chunk: unknown, _encoding: BufferEncoding, callback: () => void): void { callback() }
}
class FakeStdin extends PassThrough {
  isTTY = true
  setRawMode(): this { return this }
  override ref(): this { return this }
  override unref(): this { return this }
}

const GRAPHICS_ENV = ['TMUX', 'STY', 'DSH_TUI_ACCESSIBILITY', 'DSH_TUI_DISABLE_TERMINAL_IMAGES', 'DSH_TUI_IMAGE_PROTOCOL', 'DSH_TUI_IMAGE_TEXT_FALLBACK']

async function withTerminal(
  tree: React.ReactElement,
  options: {
    readonly env?: Readonly<Record<string, string>>
    readonly altScreen?: boolean
    readonly columns?: number
    readonly rows?: number
    readonly terminalImages?: boolean
    /** Terminal reply to the capability probe; omitted = never answered. */
    readonly reply?: string
    /** Throw on matching stdout.write chunks (simulates probe write failure). */
    readonly failWrite?: (chunk: string) => boolean
  },
  body: (
    screen: () => string,
    rawOutput: () => string,
    helpers: {
      readonly rerender: (node: React.ReactElement) => void
      readonly stdout: FakeStdout
      readonly terminal: InstanceType<typeof XTerm>
    },
  ) => Promise<void>,
): Promise<void> {
  const previous = GRAPHICS_ENV.map(name => process.env[name])
  for (const name of GRAPHICS_ENV) delete process.env[name]
  Object.assign(process.env, options.env ?? {})
  const columns = options.columns ?? COLS
  const rows = options.rows ?? ROWS
  const terminal = new XTerm({ cols: columns, rows, scrollback: 0, allowProposedApi: true })
  const stdout = new FakeStdout(terminal, options.failWrite)
  stdout.columns = columns
  stdout.rows = rows
  const stdin = new FakeStdin()
  const wrap = (node: React.ReactElement) => options.altScreen === true ? <AlternateScreen>{node}</AlternateScreen> : node
  const app = await render(wrap(tree), {
    stdin: stdin as NodeJS.ReadStream,
    stdout: stdout as unknown as NodeJS.WriteStream,
    stderr: new FakeStderr() as NodeJS.WriteStream,
    exitOnCtrlC: false,
    patchConsole: false,
    terminalImages: options.terminalImages ?? true,
  })
  try {
    if (options.reply !== undefined) {
      assert.ok(await settled(() => stdout.output.includes(kittyGraphics(31).request)), 'the capability probe starts')
      stdin.write(options.reply)
    }
    await body(() => viewportLines(terminal, rows).join('\n'), () => stdout.output, {
      rerender: node => app.rerender(wrap(node)),
      stdout,
      terminal,
    })
  } finally {
    await app.unmount()
    terminal.dispose()
    GRAPHICS_ENV.forEach((name, index) => {
      if (previous[index] === undefined) delete process.env[name]
      else process.env[name] = previous[index]
    })
  }
}

// Kitty OK + cell/window pixels + DA1 sentinels, as the transcript regression answers.
const KITTY_REPLY = '\x1b_Gi=31;OK\x1b\\\x1b[6;20;10t\x1b[4;720;720t\x1b[?61;4c\x1b[?61;4c\x1b[?61;4c'
// No Kitty answer and a DA1 without Sixel (4): the probe settles on none.
const NO_GRAPHICS_REPLY = '\x1b[?62;22c\x1b[?62;22c\x1b[?62;22c'

function StatusProbe({ log }: { readonly log: TerminalImageStatus[] }): React.ReactNode {
  useTerminalImages(true)
  const status = useTerminalImageStatus()
  React.useLayoutEffect(() => { log.push(status) }, [status])
  return <Text>status:{status}</Text>
}

async function statusRun(options: Parameters<typeof withTerminal>[1]): Promise<TerminalImageStatus[]> {
  const log: TerminalImageStatus[] = []
  await withTerminal(<StatusProbe log={log} />, options, async () => {
    await settled(() => log.length > 0 && log.at(-1) !== 'pending')
  })
  return log
}

{
  const log = await statusRun({ altScreen: true, reply: KITTY_REPLY })
  check('status: a Kitty terminal goes pending → ready and never reports unsupported',
    log.at(-1) === 'ready' && !log.includes('unsupported') && log[0] === 'pending', JSON.stringify(log))
}
{
  const log = await statusRun({ altScreen: true, reply: NO_GRAPHICS_REPLY })
  check('status: a probe that finds no protocol settles on unsupported',
    log.at(-1) === 'unsupported' && !log.includes('ready'), JSON.stringify(log))
}
{
  // Probe rejection: only the Kitty graphics query write throws while other
  // writes succeed. The status must settle to unsupported rather than stay pending.
  const kittyReq = kittyGraphics(31).request
  const log = await statusRun({
    altScreen: true,
    failWrite: chunk => chunk === kittyReq,
  })
  check('status: a rejected capability probe settles on unsupported',
    log[0] === 'pending' && log.at(-1) === 'unsupported', JSON.stringify(log))
}
{
  const log = await statusRun({ altScreen: true, env: { TMUX: '/tmp/tmux-1/default,1,0' } })
  check('status: tmux is unsupported from the first render', log[0] === 'unsupported' && log.length === 1, JSON.stringify(log))
}
{
  // Explicit tmux Sixel override (#2169) probes instead of reporting unsupported immediately.
  const log: TerminalImageStatus[] = []
  await withTerminal(
    <StatusProbe log={log} />,
    { altScreen: true, env: { TMUX: '/tmp/tmux-1/default,1,0', DSH_TUI_IMAGE_PROTOCOL: 'sixel' } },
    async () => {
      check('status: tmux with explicit DSH_TUI_IMAGE_PROTOCOL=sixel starts pending (not unsupported)',
        await settled(() => log.length > 0) && log[0] === 'pending', JSON.stringify(log))
    },
  )
}
{
  // Explicit tmux Sixel probe whose stdout.write throws settles cleanly to unsupported.
  const log = await statusRun({
    altScreen: true,
    env: { TMUX: '/tmp/tmux-1/default,1,0', DSH_TUI_IMAGE_PROTOCOL: 'sixel' },
    failWrite: chunk => chunk.includes('\x1b[16t'),
  })
  check('status: a failing tmux Sixel probe write settles on unsupported',
    log.at(-1) === 'unsupported', JSON.stringify(log))
}
{
  const log = await statusRun({ altScreen: true, env: { DSH_TUI_IMAGE_PROTOCOL: 'none' } })
  check('status: DSH_TUI_IMAGE_PROTOCOL=none is unsupported', log.at(-1) === 'unsupported', JSON.stringify(log))
}
{
  const log = await statusRun({})
  check('status: the inline main screen settles on unsupported after its first frame',
    log[0] === 'pending' && log.at(-1) === 'unsupported', JSON.stringify(log))
}
for (const [name, options] of [
  ['terminalImages: false', { altScreen: true, terminalImages: false }],
  ['DSH_TUI_DISABLE_TERMINAL_IMAGES', { altScreen: true, env: { DSH_TUI_DISABLE_TERMINAL_IMAGES: '1' } }],
  ['DSH_TUI_ACCESSIBILITY', { altScreen: true, env: { DSH_TUI_ACCESSIBILITY: '1' } }],
] as const) {
  const log = await statusRun(options)
  check(`status: ${name} reports disabled`, log.at(-1) === 'disabled', JSON.stringify(log))
}

const sharp = await loadSharp()
if (sharp === undefined) {
  console.log(`SKIP rendered fallback cases: optional sharp decoder is unavailable (${passed} pure checks passed)`)
  process.exit(0)
}

// Square 24×24 alternating red/blue rows so every cell in a 24×12 box renders as a two-colour half-block `▀`.
const png = new Uint8Array(await sharp(Buffer.from(source(24, 24, (_x, y) => y % 2 === 0 ? RED : BLUE).data), {
  raw: { width: 24, height: 24, channels: 4 },
}).png().toBuffer())

function image(id: string, name: string, path?: string): TranscriptImage & { reads: number } {
  const fixture = {
    id,
    width: 16,
    height: 16,
    name,
    ...(path === undefined ? {} : { path }),
    mediaType: 'image/png',
    reads: 0,
    async read(): Promise<Uint8Array> {
      fixture.reads++
      return png
    },
  }
  return fixture
}

const TMUX = { TMUX: '/tmp/tmux-1/default,1,0' }
const level = chalk.level
try {
  chalk.level = 3
  applyImageTextFallback(true)
  {
    clearTranscriptImageCacheForTests()
    const fixture = image('tmux-color', 'viewport.png')
    await withTerminal(
      <Box flexDirection="column"><TranscriptImages images={[fixture]} indent={0} /><Text>after-gallery</Text></Box>,
      { altScreen: true, env: TMUX },
      async (screen, rawOutput) => {
        check('thumbnail: tmux paints a 24×12 half-block grid',
          await settled(() => screen().split('\n').slice(0, 12).every(line => line.startsWith('▀'.repeat(24)))), screen())
        check('thumbnail: half-blocks carry quantized 6×6×6 fg/bg colours',
          rawOutput().includes('38;2;204;51;51') && rawOutput().includes('48;2;51;51;204'))
        check('thumbnail: the label sits on the row under the cells', screen().split('\n')[12]!.includes('[Image · viewport.png]'), screen())
        check('thumbnail: the row after the gallery follows the label row', screen().split('\n')[13]!.startsWith('after-gallery'), screen())
        check('thumbnail: the fallback decodes once and never emits graphics', fixture.reads === 1 && !rawOutput().includes('\x1b_G'))
      },
    )
  }
  {
    // Probe rejection in a real renderer settles to unsupported and paints half-blocks.
    clearTranscriptImageCacheForTests()
    const fixture = image('probe-reject', 'rejected.png')
    const kittyReq = kittyGraphics(31).request
    await withTerminal(
      <TranscriptImages images={[fixture]} indent={0} />,
      { altScreen: true, failWrite: chunk => chunk === kittyReq },
      async screen => {
        check('thumbnail: probe write rejection falls back to colored half-blocks',
          await settled(() => screen().split('\n')[0]!.startsWith('▀'.repeat(24)) && screen().includes('[Image · rejected.png]')),
          screen())
        check('thumbnail: probe rejection decoded once', fixture.reads === 1, String(fixture.reads))
      },
    )
  }
  {
    // Live /settings toggle switches between half-block cells and bare label immediately.
    clearTranscriptImageCacheForTests()
    const fixture = image('settings-toggle', 'toggle.png')
    await withTerminal(
      <TranscriptImages images={[fixture]} indent={0} />,
      { altScreen: true, env: TMUX },
      async screen => {
        check('settings: initially paints half-block cells',
          await settled(() => screen().split('\n')[0]!.startsWith('▀'.repeat(24))), screen())
        applyImageTextFallback(false)
        check('settings: disabling imageTextFallback switches to label-only live',
          await settled(() => !screen().includes('▀') && screen().includes('[Image · toggle.png]')), screen())
        applyImageTextFallback(true)
        check('settings: re-enabling imageTextFallback restores half-block cells live',
          await settled(() => screen().split('\n')[0]!.startsWith('▀'.repeat(24))), screen())
      },
    )
  }
  {
    clearTranscriptImageCacheForTests()
    const fixture = image('kitty', 'kitty.png')
    await withTerminal(
      <TranscriptImages images={[fixture]} indent={0} />,
      { altScreen: true, reply: KITTY_REPLY },
      async (screen, rawOutput) => {
        check('thumbnail: a Kitty terminal places graphics', await settled(() => rawOutput().includes('\x1b_Ga=')), rawOutput().slice(-400))
        check('thumbnail: a Kitty terminal never paints half-block cells', !screen().includes('▀') && !rawOutput().includes('▀'))
      },
    )
  }
  for (const [name, env] of [
    ['DSH_TUI_IMAGE_TEXT_FALLBACK=0', { ...TMUX, DSH_TUI_IMAGE_TEXT_FALLBACK: '0' }],
    ['DSH_TUI_ACCESSIBILITY', { ...TMUX, DSH_TUI_ACCESSIBILITY: '1' }],
    ['DSH_TUI_DISABLE_TERMINAL_IMAGES', { ...TMUX, DSH_TUI_DISABLE_TERMINAL_IMAGES: '1' }],
  ] as const) {
    clearTranscriptImageCacheForTests()
    const fixture = image(`off-${name}`, 'label.png')
    await withTerminal(<TranscriptImages images={[fixture]} indent={0} />, { altScreen: true, env }, async screen => {
      check(`thumbnail: ${name} keeps the label-only box`, await settled(() => screen().includes('[Image · label.png]')), screen())
      check(`thumbnail: ${name} never reads pixels or paints cells`, fixture.reads === 0 && !screen().includes('▀'))
    })
  }
  chalk.level = 0
  {
    clearTranscriptImageCacheForTests()
    const fixture = image('tmux-no-color', 'nocolor.png')
    await withTerminal(<TranscriptImages images={[fixture]} indent={0} />, { altScreen: true, env: TMUX }, async screen => {
      check('thumbnail: without colour (chalk.level === 0) falls back to clean label only',
        await settled(() => screen().includes('[Image · nocolor.png]')), screen())
      check('thumbnail: without colour never decodes pixels or paints ASCII art',
        fixture.reads === 0 && !screen().includes('@') && !screen().includes('▀'), screen())
    })
  }
  chalk.level = 3
  {
    // Preview overlay in unsupported terminals: compact card (no half-block cells,
    // no disabled zoom toolbar, zero preview pixel reads), shows local path and [o]
    // hint, and openOriginalRef invokes the original-image open flow.
    clearTranscriptImageCacheForTests()
    const fixture = image('preview-card', 'card.png', '/tmp/shots/card.png')
    const openRef: React.MutableRefObject<(() => void) | null> = { current: null }
    await withTerminal(
      <Box width={COLS} height={ROWS}>
        <ImagePreviewOverlay image={fixture} openOriginalRef={openRef} onClose={() => {}} />
      </Box>,
      { altScreen: true, env: TMUX },
      async screen => {
        check('preview: unsupported terminal shows compact notice with o shortcut and path',
          await settled(() =>
            screen().includes('Graphics preview unavailable here') &&
            screen().includes('Open original: /tmp/shots/card.png [o]')),
          screen())
        const lines = screen().split('\n')
        const top = lines.findIndex(line => line.includes('╭'))
        const bottom = lines.findIndex(line => line.includes('╰'))
        check('preview: unsupported card is compact without half-block mosaic or zoom toolbar',
          top !== -1 && bottom !== -1 && (bottom - top + 1) <= 8 &&
            !screen().includes('▀') && !screen().includes('100%'),
          screen())
        check('preview: unsupported card never decodes pixels just to open', fixture.reads === 0, String(fixture.reads))
        check('preview: openOriginalRef is registered for modal o shortcut', typeof openRef.current === 'function')
      },
    )
  }
  {
    // Narrow + unsupported: the card is metadata-only (three body rows plus the
    // path row), so the long compact notice would truncate away the only copy of
    // the file name. The body must stay on `{label}` and never read pixels.
    clearTranscriptImageCacheForTests()
    const fixture = image('preview-card-narrow', 'card.png', '/tmp/shots/card.png')
    const openRef: React.MutableRefObject<(() => void) | null> = { current: null }
    await withTerminal(
      <Box width={30} height={10}>
        <ImagePreviewOverlay image={fixture} openOriginalRef={openRef} onClose={() => {}} />
      </Box>,
      { altScreen: true, env: TMUX, columns: 30, rows: 10 },
      async screen => {
        check('preview: narrow unsupported card keeps the file label instead of the truncated notice',
          await settled(() => screen().includes('card.png') && !screen().includes('Graphics preview')),
          screen())
        check('preview: narrow unsupported card never decodes pixels', fixture.reads === 0, String(fixture.reads))
      },
    )
  }
  {
    // End-to-end StylePool compaction under real renderer churn: paint >18,000
    // distinct fg/bg pairs across sequential ImageTextCells renders while keeping
    // an ordinary colored UI sentinel line intact with zero style aliasing.
    const levels = [0, 51, 102, 153, 204, 255] as const
    const palette: Array<`rgb(${number},${number},${number})`> = []
    for (const r of levels) {
      for (const g of levels) {
        for (const b of levels) palette.push(`rgb(${r},${g},${b})`)
      }
    }
    const makeGrid = (offset: number): Grid => {
      // 24×12 = 288 unique fg/bg pairs per frame → 65 frames = 18,720 > 16,384.
      const rows: Array<Array<{ text: string; color: `rgb(${number},${number},${number})`; backgroundColor: `rgb(${number},${number},${number})` }>> = []
      for (let r = 0; r < 12; r++) {
        const runs = []
        for (let c = 0; c < 24; c++) {
          const idx = offset * 288 + r * 24 + c
          const fg = palette[idx % palette.length]!
          const bg = palette[(Math.floor(idx / palette.length) + 1 + (idx % 17)) % palette.length]!
          runs.push({ text: '▀', color: fg, backgroundColor: bg })
        }
        rows.push(runs)
      }
      return rows
    }
    const sentinel = (frame: number) => (
      <Box flexDirection="column">
        <ImageTextCells grid={makeGrid(frame)} />
        <Text color="rgb(10,220,30)">UI-SENTINEL-{frame}</Text>
      </Box>
    )
    await withTerminal(
      sentinel(0),
      { altScreen: true, env: TMUX },
      async (screen, _rawOutput, { rerender, stdout, terminal }) => {
        const host = instances.get(stdout) as unknown as { stylePool: StylePool }
        const totalFrames = 65
        for (let frame = 1; frame <= totalFrames; frame++) {
          rerender(sentinel(frame))
          assert.ok(await settled(() => screen().includes(`UI-SENTINEL-${frame}`)), `frame ${frame} painted`)
        }
        check('StylePool stress: pool compacted and stayed strictly below 16,384 after >18,000 styles',
          host.stylePool.generation >= 2 && host.stylePool.size < MAX_STYLE_POOL_SIZE,
          JSON.stringify({ generation: host.stylePool.generation, size: host.stylePool.size }))
        const active = terminal.buffer.active
        const sentinelRow = viewportLines(terminal, ROWS).findIndex(line => line.includes(`UI-SENTINEL-${totalFrames}`))
        const sentinelCell = sentinelRow >= 0 ? active.getLine(sentinelRow)?.getCell(0) : undefined
        const expectedRgb = (10 << 16) | (220 << 8) | 30
        check('StylePool stress: ordinary UI text keeps its exact RGB colour after compaction',
          sentinelCell !== undefined && sentinelCell.isFgRGB() && sentinelCell.getFgColor() === expectedRgb,
          JSON.stringify({ sentinelRow, isFgRGB: sentinelCell?.isFgRGB(), fg: sentinelCell?.getFgColor(), expectedRgb }))
        const lastGrid = makeGrid(totalFrames)
        const firstRun = lastGrid[0]![0]!
        const mFg = /^rgb\((\d+),(\d+),(\d+)\)$/u.exec(firstRun.color!)!
        const mBg = /^rgb\((\d+),(\d+),(\d+)\)$/u.exec(firstRun.backgroundColor!)!
        const expectedCellFg = (Number(mFg[1]) << 16) | (Number(mFg[2]) << 8) | Number(mFg[3])
        const expectedCellBg = (Number(mBg[1]) << 16) | (Number(mBg[2]) << 8) | Number(mBg[3])
        const imgCell = active.getLine(0)?.getCell(0)
        check('StylePool stress: final image half-block keeps exact fg/bg RGB colours',
          imgCell !== undefined &&
            imgCell.isFgRGB() && imgCell.getFgColor() === expectedCellFg &&
            imgCell.isBgRGB() && imgCell.getBgColor() === expectedCellBg,
          JSON.stringify({
            fg: imgCell?.getFgColor(),
            expectedCellFg,
            bg: imgCell?.getBgColor(),
            expectedCellBg,
          }))
      },
    )
  }
} finally {
  applyImageTextFallback(true)
  chalk.level = level
}

console.log(`Image text fallback regression passed (${passed} checks)`)
