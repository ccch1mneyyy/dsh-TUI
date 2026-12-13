/**
 * Tool-card completeness regression (info-display design §B):
 *
 * The card keeps its structured preview by default, but the information
 * the design calls "permanently visible" must survive every fold:
 *
 *  - a terminal call's non-zero exit code / kill signal rides OUTSIDE the
 *    line cap (a long output used to fold the failure verdict away — the
 *    hover tooltip was the only remaining place to read it);
 *  - the line-fold hint aggregates the characters the fold hid when the
 *    hidden rows were also long-line clipped (lines-only folds keep the
 *    historical hint byte-identical);
 *  - verbose (Ctrl+O / expanded) bodies render through a bounded line
 *    window and SAY what they are showing — the retained source keeps all;
 *  - an expanded card whose SOURCE was folded by the transcript window
 *    discloses preview-only instead of passing the preview off as full;
 *  - an expanded card with only a structured view (no raw full result)
 *    says so; one with a full result says nothing (no noise).
 *
 * zh is pinned (shipping default): every assertion targets rendered copy.
 * Exits non-zero on any failure (CI convention).
 */
process.env.FORCE_COLOR = '3'
process.env.DSH_TUI_LANG = 'zh'

const [{ Writable }, React, { Terminal: XTerm }, { render, ThemeProvider }, { AssistantToolUseMessage, toolNameColor }, { getTheme }, { refineApplyPatchCallTitle }, { settled }] = await Promise.all([
  import('node:stream'),
  import('react'),
  import('@xterm/headless'),
  import('../src/ui.js'),
  import('../src/components/messages/AssistantToolUseMessage.js'),
  import('../src/theme.js'),
  import('../src/dsh-adapter/patch-tool.js'),
  import('./lib/term-test.mjs'),
])

let failures = 0
const results: string[] = []
const check = (name: string, ok: boolean) => {
  results.push(`${ok ? 'PASS' : 'FAIL'}  ${name}`)
  if (!ok) failures++
}

function makeRig(cols: number, rows = 40) {
  const term = new XTerm({ cols, rows, scrollback: 0, allowProposedApi: true })
  const rawChunks: string[] = []
  class FakeStdout extends Writable {
    columns = cols
    rows = rows
    isTTY = true
    _write(chunk: unknown, _e: BufferEncoding, cb: () => void) {
      const chunkText = String(chunk)
      rawChunks.push(chunkText)
      term.write(chunkText, cb)
    }
  }
  return { term, stdout: new FakeStdout(), rawChunks }
}
function screenOf(term: XTerm): string {
  const buf = term.buffer.active
  const out: string[] = []
  for (let y = 0; y < buf.length; y++) out.push(buf.getLine(y)?.translateToString(true) ?? '')
  return out.join('\n')
}

const base = {
  callId: 'c1',
  name: 'bash',
  argsText: '',
  status: 'ok' as const,
  startedAt: 0,
  durationMs: 5,
}

// One FRESH terminal per scenario: several assertions are absence checks
// (exit 0 renders no verdict line), and a shared screen would keep the
// previous scenario's pixels around and fail them for the wrong reason.
let scenarioId = 0
type HeaderCell = {
  readonly ch: string
  readonly bold: boolean
  readonly underline: boolean
  readonly fg: number
}

function rgbColor(color: string): number {
  const parts = /^rgb\((\d+),\s*(\d+),\s*(\d+)\)$/.exec(color)
  if (!parts) throw new Error(`Expected built-in rgb color: ${color}`)
  return (Number(parts[1]) << 16) | (Number(parts[2]) << 8) | Number(parts[3])
}

async function paintDetailed(
  tool: Record<string, unknown>,
  opts: { verbose?: boolean, sourceFolded?: boolean, rows?: number, cols?: number, onOpenFile?: (path: string) => void } = {},
): Promise<{ screen: string; headerText: string; headerCells: HeaderCell[]; raw: string }> {
  scenarioId++
  const rig = makeRig(opts.cols ?? 90, opts.rows ?? 40)
  const card = React.createElement(AssistantToolUseMessage, {
    key: `scene-${scenarioId}`,
    tool: { ...base, ...tool },
    marginTopOnTurn: false,
    verbose: opts.verbose ?? false,
    ...(opts.sourceFolded === undefined ? {} : { sourceFolded: opts.sourceFolded }),
    ...(opts.onOpenFile === undefined ? {} : { onOpenFile: opts.onOpenFile }),
  })
  const app = await render(
    React.createElement(ThemeProvider, { theme: 'dark', children: card }),
    { stdout: rig.stdout, debug: true, exitOnCtrlC: false, patchConsole: false },
  )
  await settled((): boolean => screenOf(rig.term).includes('Bash') || screenOf(rig.term).includes('读取')
    || screenOf(rig.term).includes('编辑') || screenOf(rig.term).includes('Patch'))
  const screen = screenOf(rig.term)
  const buf = rig.term.buffer.active
  let headerText = ''
  const headerCells: HeaderCell[] = []
  for (let y = 0; y < buf.length; y++) {
    const line = buf.getLine(y)
    const text = line?.translateToString(true) ?? ''
    if (!text.includes('Patch') && !text.includes('Bash') && !text.includes('读取') && !text.includes('编辑')) continue
    headerText = text
    for (let x = 0; x < rig.term.cols; x++) {
      const cell = line?.getCell(x)
      if (cell === undefined || cell.getWidth() === 0) continue
      headerCells.push({
        ch: cell.getChars() || ' ',
        bold: cell.isBold() === 1,
        underline: cell.isUnderline() === 1,
        fg: cell.isFgDefault() ? -1 : cell.getFgColor(),
      })
    }
    break
  }
  const raw = rig.rawChunks.join('')
  app.unmount()
  rig.term.dispose()
  return { screen, headerText, headerCells, raw }
}

async function paint(tool: Record<string, unknown>, opts: { verbose?: boolean, sourceFolded?: boolean, rows?: number } = {}): Promise<string> {
  return (await paintDetailed(tool, opts)).screen
}

// ── 1. Terminal verdict pinned outside the line cap ──────────────────────
{
  const output = Array.from({ length: 6 }, (_, i) => `out-line-${i + 1}`).join('\n')
  const screen = await paint({
    callView: { card: 'terminal', title: 'build.sh' },
    resultView: { card: 'terminal', output, exitCode: 1 },
    resultFull: output,
  })
  check('1a. 长输出折叠提示仍在', screen.includes('… +3 行（ctrl+o 展开）'))
  check('1b. 非零退出码不被行预算折叠', screen.includes('退出码 1'))
  check('1c. 前三行输出可见', screen.includes('out-line-3'))
}
{
  const output = Array.from({ length: 5 }, (_, i) => `sig-line-${i + 1}`).join('\n')
  const screen = await paint({
    callView: { card: 'terminal', title: 'sleep 9' },
    resultView: { card: 'terminal', output, signal: 'SIGKILL' },
    resultFull: output,
  })
  check('2a. 信号行不被行预算折叠', screen.includes('被信号 SIGKILL 终止'))
  check('2b. 折叠提示与信号行共存', screen.includes('… +2 行（ctrl+o 展开）'))
}
{
  const screen = await paint({
    callView: { card: 'terminal', title: 'true' },
    resultView: { card: 'terminal', output: 'ok', exitCode: 0 },
    resultFull: 'ok',
  })
  check('3. 退出码 0 不渲染（零不是信息）', !screen.includes('退出码'))
}

// ── 4. Fold hint aggregates clipped characters of hidden rows ────────────
{
  const long = 'x'.repeat(1200)
  const result = `short-a\nshort-b\nshort-c\n${long}\n${long}`
  const screen = await paint({
    name: 'read',
    callView: { card: 'generic', title: 'Read /tmp/blob.txt' },
    resultFull: result,
  })
  check('4a. 行+字符组合折叠提示', screen.includes('已折叠 2 行 · 400 字符（ctrl+o 展开）'))
  check('4b. 纯行折叠的旧提示形态不被误用', !screen.includes('… +2 行（ctrl+o 展开）'))
}
{
  // Lines-only fold keeps the historical hint byte-identical.
  const screen = await paint({ name: 'read', resultFull: 'l1\nl2\nl3\nl4\nl5' })
  check('5. 纯行折叠保持既有提示', screen.includes('… +2 行（ctrl+o 展开）'))
}

// ── 6. Verbose window: bounded rows + honest marker ───────────────────────
{
  const big = Array.from({ length: 500 }, (_, i) => `w-line-${i + 1}`).join('\n')
  const screen = await paint({
    name: 'read',
    callView: { card: 'generic', title: 'Read /tmp/big.log' },
    resultFull: big,
  }, { verbose: true, rows: 520 })
  check('6a. 窗口告知上屏', screen.includes('只显示前 400/500 行（全文仍保留）'))
  check('6b. 窗口内行可见', screen.includes('w-line-10'))
  check('6c. 窗口外行不上屏', !screen.includes('w-line-450'))
}

// ── 7/8. Expanded disclosures: folded source / structured-only ───────────
{
  const screen = await paint({
    name: 'read',
    resultText: 'preview-only',
  }, { verbose: true, sourceFolded: true })
  check('7. 源折叠的展开卡披露「原始数据已折叠」', screen.includes('原始数据已折叠'))
  check('7b. 源折叠披露优先于全文缺失披露', !screen.includes('整理后的视图'))
}
{
  const screen = await paint({
    name: 'edit',
    callView: { card: 'diff', title: 'Edit /tmp/a.ts', diffs: [{ path: '/tmp/a.ts', oldText: null, newText: 'hello' }] },
    resultView: { card: 'diff', title: 'Edit /tmp/a.ts', diffs: [{ path: '/tmp/a.ts', oldText: null, newText: 'hello' }] },
  }, { verbose: true })
  check('8. 仅结构化视图的展开卡如实标注', screen.includes('整理后的视图'))
}
{
  const screen = await paint({
    name: 'read',
    callView: { card: 'generic', title: 'Read /tmp/full.txt' },
    resultFull: 'the full text',
  }, { verbose: true })
  check('9. 有全文的展开卡不加任何披露', !screen.includes('整理后的视图') && !screen.includes('原始数据已折叠'))
}

// ── 10. apply_patch header: click target, accent split, mutate color, narrow ──
{
  const palette = getTheme('dark')
  const mutateFg = rgbColor(palette.toolNameMutate)
  const dotWriteFg = rgbColor(palette.toolDotWrite)
  const noopOpen = () => {}
  const underlinedText = (cells: readonly HeaderCell[]): string => cells.filter(cell => cell.underline).map(cell => cell.ch).join('')
  const accentText = (cells: readonly HeaderCell[]): string => cells.filter(cell => cell.fg === mutateFg).map(cell => cell.ch).join('')

  check('10a. apply_patch 工具名走 mutate 配色', toolNameColor('apply_patch') === 'toolNameMutate')

  const path = 'src/messages/Chat.tsx'
  const single = await paintDetailed({
    name: 'apply_patch',
    callView: {
      card: 'diff',
      title: `Patch(${path})`,
      diffs: [{ path, oldText: 'old-line', newText: 'new-line' }],
      filePath: path,
    },
  }, { onOpenFile: noopOpen })
  const dotCell = single.headerCells.find(cell => cell.ch === '•')
  check('10b. apply_patch 单文件标题可见', single.headerText.includes(`Patch(${path})`))
  check('10c. 全屏可点击卡头仅对路径加下划线（不含括号）', underlinedText(single.headerCells) === path)
  check('10d. 全屏可点击卡头仅首词 Patch 带 mutate 强调色，括号为正文色', accentText(single.headerCells) === 'Patch')
  check('10e. apply_patch 落定状态点走 write 配色', dotCell?.fg === dotWriteFg)

  const move = await paintDetailed({
    name: 'apply_patch',
    callView: {
      card: 'diff',
      title: 'Patch(src/old.ts → src/new.ts)',
      diffs: [{ path: 'src/old.ts', oldText: 'old-line', newText: 'new-line' }],
      filePath: 'src/new.ts',
    },
  }, { onOpenFile: noopOpen })
  check('10f. 移动卡头仅目的地带下划线且源路径不继承强调色',
    underlinedText(move.headerCells) === 'src/new.ts' && accentText(move.headerCells) === 'Patch')

  const shortSingle = await paintDetailed({
    name: 'apply_patch',
    resultView: {
      card: 'diff',
      title: 'Patch(a)',
      diffs: [{ path: 'a', oldText: '1', newText: '2' }],
      filePath: 'a',
    },
  }, { onOpenFile: noopOpen })
  const shortAt = shortSingle.headerText.indexOf('(a)') + 1
  check('10g. 短路径 Patch(a) 不误命中 Patch 内部的 a',
    shortSingle.headerCells[shortAt]?.underline === true
    && shortSingle.headerCells[shortSingle.headerText.indexOf('Patch') + 1]?.underline === false
    && accentText(shortSingle.headerCells) === 'Patch')

  const shortStopped = await paintDetailed({
    name: 'apply_patch',
    resultView: {
      card: 'diff',
      title: 'Patch(stopped) · stop',
      diffs: [{ path: 'stop', oldText: '1', newText: '2' }],
      filePath: 'stop',
    },
  }, { onOpenFile: noopOpen })
  const stopTailAt = shortStopped.headerText.lastIndexOf('stop')
  check('10h. Patch(stopped) · stop 仅末尾路径带下划线，不误命中 stopped',
    shortStopped.headerCells[stopTailAt]?.underline === true
    && shortStopped.headerCells[shortStopped.headerText.indexOf('stopped')]?.underline === false
    && accentText(shortStopped.headerCells) === 'Patch')

  const narrow = await paintDetailed({
    name: 'apply_patch',
    resultView: {
      card: 'diff',
      title: 'Patch(src/components/messages/AssistantToolUseMessage.tsx)',
      diffs: [{ path: 'src/components/messages/AssistantToolUseMessage.tsx', oldText: '1', newText: '2' }],
      filePath: 'src/components/messages/AssistantToolUseMessage.tsx',
    },
  }, { cols: 40, onOpenFile: noopOpen })
  check('10i. 40 列全屏下 Patch( 不被压缩截断', narrow.headerText.includes('Patch('))

  // CJK move source: 10 wide chars = 14 UTF-16 code units `(界×10 → ` but 24
  // terminal cells; stringWidth must allow it to shrink on a 40-col screen so
  // the clickable destination still has room instead of being starved.
  const cjkSource = '界'.repeat(10)
  const narrowCjkMove = await paintDetailed({
    name: 'apply_patch',
    resultView: {
      card: 'diff',
      title: `Patch(${cjkSource} → src/new.ts)`,
      diffs: [{ path: 'src/new.ts', oldText: '1', newText: '2' }],
      filePath: 'src/new.ts',
    },
  }, { cols: 40, onOpenFile: noopOpen })
  check('10i2. 40 列下宽字符移动源路径按显示宽度收缩，目的地保留可读空间且带下划线',
    narrowCjkMove.headerText.includes('Patch(')
    && !narrowCjkMove.headerText.includes(cjkSource)
    && underlinedText(narrowCjkMove.headerCells).startsWith('src/new'))

  const fallback = await paintDetailed({
    name: 'apply_patch',
    argsText: '{"input":"bad"}',
  })
  check('10j. 无 presenter 回退卡使用 Patch 工具名而非 Apply_patch',
    fallback.headerText.includes('Patch(') && !fallback.headerText.includes('Apply_patch'))

  const oscRaw = JSON.stringify({
    input: '*** Begin Patch\n*** Update File: src/\u001b]8;;https://evil.example\u0007click.ts\u001b]8;;\u0007\n@@\n-a\n+b\n*** End Patch',
  })
  const oscView = refineApplyPatchCallTitle('apply_patch', { card: 'diff', title: 'Apply patch (1 file)', diffs: [] }, oscRaw)
  const oscPainted = await paintDetailed({
    name: 'apply_patch',
    callView: oscView,
  }, { onOpenFile: noopOpen })
  check('10k. 补丁路径中的 OSC 8 超链接不会透传到终端输出',
    oscPainted.headerText.includes('Patch(src/click.ts)') && !oscPainted.raw.includes('evil.example'))
}
{
  const path = 'scripts/verify-command-hold.ts'
  const stopped = await paintDetailed({
    name: 'apply_patch',
    resultView: {
      card: 'diff',
      title: `Patch(stopped) · ${path}`,
      diffs: [{ path, oldText: 'old-line', newText: 'new-line' }],
      filePath: path,
    },
  }, { onOpenFile: () => {} })
  const mutateFg = rgbColor(getTheme('dark').toolNameMutate)
  check('11a. stopped 状态保留在标题里且不继承强调色',
    stopped.headerText.includes(`Patch(stopped) · ${path}`)
    && stopped.headerCells.filter(cell => cell.fg === mutateFg).map(cell => cell.ch).join('') === 'Patch')
  check('11b. stopped 单文件仅路径带下划线',
    stopped.headerCells.filter(cell => cell.underline).map(cell => cell.ch).join('') === path)
}

// ── 12. Long error body: preview folds, verbose shows everything ─────────
{
  const errorText = Array.from({ length: 6 }, (_, i) => `err-line-${i + 1}`).join('\n')
  const collapsed = await paint({ status: 'error', errorText })
  check('12a. 错误长文折叠提示', collapsed.includes('… +3 行（ctrl+o 展开）'))
  check('12b. 错误首行可见', collapsed.includes('err-line-1'))
  const expanded = await paint({ status: 'error', errorText }, { verbose: true })
  check('12c. 展开显示全部错误行', expanded.includes('err-line-6'))
  check('12d. 展开无窗口告知（未超窗）', !expanded.includes('只显示前'))
}

console.log(results.join('\n'))
console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURES`)
process.exitCode = failures === 0 ? 0 : 1
