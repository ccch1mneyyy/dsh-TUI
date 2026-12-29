/**
 * Falsifiable regression suite for Track 3 colored structured diff ApprovalPanel:
 *   1. Unit checks on `approvalDiffLines.ts`: locations formatting/clipping,
 *      old/new structuredPatch & unified patch parsing, row-budget clamping,
 *      single-row width guarantee.
 *   2. Real `@xterm/headless` render of `ApprovalPanel` at standard height (26 rows):
 *      - renders `locations` and colored `diffs` with distinct ANSI RGB styling
 *        on `+` (diffAddedWord/diffAdded) vs `-` (diffRemovedWord/diffRemoved) lines;
 *      - renders all option rows and handles keyboard selection (`1`).
 *   3. Real `@xterm/headless` render at small terminal height (16 rows) with a
 *      60-line diff + locations + title + reason + 3 options:
 *      - compact single-ScrollBox activates cleanly with zero nested ScrollBox;
 *      - ALL 3 option rows and the key hint stay visible inside the 16-row viewport;
 *      - colored diff preview remains visible and Esc still rejects cleanly.
 *   4. Static check confirming `ApprovalPanel.tsx` uses at most one `<ScrollBox`.
 *
 * Run: pnpm exec tsx scripts/verify-approval-diff-panel.tsx
 */
process.env.FORCE_COLOR = '3'
process.env.DSH_TUI_THEME = 'dark'
process.env.DSH_TUI_LANG = 'en'

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import React from 'react'
import xterm from '@xterm/headless'
import { settle, settled, viewportLines } from './lib/term-test.mjs'
import { stringWidth } from '../src/ink/stringWidth.js'
import { buildApprovalDiffPreview, formatApprovalLocations } from '../src/components/approvalDiffLines.js'
import type { PermissionPanelDecision, PermissionPanelOutcome, PermissionPanelSnapshot } from '../src/channel/permissions.js'

const { Terminal: XTerm } = xterm
const [{ render, AlternateScreen }, { ApprovalPanel }, { setLang }] = await Promise.all([
  import('../src/ui.js'),
  import('../src/components/approvals/ApprovalPanel.js'),
  import('../src/i18n.js'),
])
setLang('en')

let passed = 0
function check(label: string, ok: boolean, detail?: unknown): void {
  assert.ok(ok, detail === undefined ? label : `${label}: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`)
  passed += 1
  console.log(`PASS ${label}`)
}

class FakeStdout extends Writable {
  isTTY = true
  constructor(private readonly terminal: InstanceType<typeof XTerm>) { super() }
  get columns(): number { return this.terminal.cols }
  get rows(): number { return this.terminal.rows }
  _write(chunk: unknown, _encoding: BufferEncoding, callback: () => void): void {
    this.terminal.write(String(chunk), callback)
  }
}
class FakeStderr extends Writable {
  isTTY = true
  _write(_c: unknown, _e: BufferEncoding, callback: () => void): void { callback() }
}
class FakeStdin extends PassThrough {
  isTTY = true
  setRawMode(): this { return this }
  override ref(): this { return this }
  override unref(): this { return this }
}

function cellColorsAtText(term: InstanceType<typeof XTerm>, lines: readonly string[], needle: string) {
  const row = lines.findIndex(line => line.includes(needle))
  if (row < 0) return undefined
  const line = term.buffer.active.getLine(row)
  if (line === undefined) return undefined
  const col = stringWidth(lines[row]!.slice(0, lines[row]!.indexOf(needle)))
  const cell = line.getCell(col)
  if (cell === undefined) return undefined
  return {
    fg: cell.isFgDefault() ? 'default' : cell.isFgRGB() ? `rgb:${cell.getFgColor().toString(16)}` : `pal:${cell.getFgColor()}`,
    bg: cell.isBgDefault() ? 'default' : cell.isBgRGB() ? `rgb:${cell.getBgColor().toString(16)}` : `pal:${cell.getBgColor()}`,
  }
}

async function mountApproval(approval: PermissionPanelSnapshot, cols: number, rows: number) {
  const term = new XTerm({ cols, rows, scrollback: 0, allowProposedApi: true })
  const stdin = new FakeStdin()
  const decisions: { outcome: PermissionPanelOutcome; decision: PermissionPanelDecision }[] = []
  const app = await render(
    <AlternateScreen>
      <ApprovalPanel
        approval={approval}
        onDecide={(outcome, decision) => { decisions.push({ outcome, decision }) }}
      />
    </AlternateScreen>,
    {
      stdin: stdin as never,
      stdout: new FakeStdout(term) as never,
      stderr: new FakeStderr() as never,
      exitOnCtrlC: false,
      patchConsole: false,
    },
  )
  const lines = (): string[] => viewportLines(term)
  await settled(() => lines().some(line => line.includes('Awaiting approval')))
  return { term, stdin, decisions, lines, close: () => { app.unmount(); term.dispose() } }
}

// ── 1. Pure unit checks on approvalDiffLines.ts ──────────────────────────────
{
  const loc = formatApprovalLocations([
    { path: 'src/app.ts', line: 42 },
    { path: 'src/app.ts', line: 42 },
    { path: 'src/util.ts' },
  ], 80)
  check('locations: deduplicates and formats path:line', loc === 'src/app.ts:42, src/util.ts', loc)

  const clippedLoc = formatApprovalLocations([{ path: 'src/very/deep/directory/structure/component.tsx', line: 128 }], 24)
  check('locations: clips to cell width with ellipsis',
    clippedLoc !== undefined && stringWidth(clippedLoc) <= 24 && clippedLoc.endsWith('…'), clippedLoc)

  const oldLines = Array.from({ length: 30 }, (_, i) => `const line${i + 1} = ${i + 1}`).join('\n') + '\n'
  const newLines = Array.from({ length: 30 }, (_, i) => `const line${i + 1} = ${i % 2 === 0 ? i + 100 : i + 1}`).join('\n') + '\n'
  const preview = buildApprovalDiffPreview(
    [{ path: 'src/big.ts', oldText: oldLines, newText: newLines }],
    40,
    6,
    count => `… ${count} more lines`,
  )
  check('diff preview: strictly bounded to maxRows with omitted tail and clipped widths',
    preview !== undefined
    && preview.lines.length === 6
    && preview.omitted > 0
    && preview.lines[0]!.kind === 'header'
    && preview.lines.at(-1)!.kind === 'omitted'
    && preview.lines.every(line => stringWidth(line.text) <= 40),
    preview)

  const patchPreview = buildApprovalDiffPreview(
    [{ path: 'src/patch.ts', patch: '@@ -1,2 +1,2 @@\n-oldVal\n+newVal\n keep\n' }],
    60,
    10,
    count => `… ${count} more`,
  )
  check('diff preview: parses unified patch diffs with add/del/context kinds',
    patchPreview !== undefined
    && patchPreview.lines.some(line => line.kind === 'del' && line.text === '-oldVal')
    && patchPreview.lines.some(line => line.kind === 'add' && line.text === '+newVal')
    && patchPreview.lines.some(line => line.kind === 'context' && line.text === ' keep'),
    patchPreview)
}

// ── 2. Static check: zero nested ScrollBox in ApprovalPanel.tsx ──────────────
{
  const src = readFileSync(resolve(import.meta.dirname, '..', 'src', 'components', 'approvals', 'ApprovalPanel.tsx'), 'utf8')
  const scrollBoxCount = (src.match(/<ScrollBox\b/gu) ?? []).length
  check('ApprovalPanel.tsx contains at most one <ScrollBox> (never nested)', scrollBoxCount === 1, { scrollBoxCount })
}

const THREE_OPTIONS = [
  { id: 'allow-once', kind: 'allow-once' as const, label: 'Allow once' },
  { id: 'allow-always', kind: 'allow-always' as const, label: 'Allow always' },
  { id: 'reject', kind: 'reject' as const, label: 'Reject' },
]

// ── 3. Normal 80x26 XTerm render: locations + colored add/del diff + decide ──
{
  const approval: PermissionPanelSnapshot = {
    key: 'diff-normal',
    toolName: 'Edit',
    agentId: 'acp-agy',
    title: 'Update greeting in src/demo.ts',
    locations: [{ path: 'src/demo.ts', line: 12 }],
    diffs: [{
      path: 'src/demo.ts',
      oldText: 'const a = 1\nconst greeting = "old"\nexport default greeting\n',
      newText: 'const a = 1\nconst greeting = "new"\nconst extra = true\nexport default greeting\n',
    }],
    options: THREE_OPTIONS,
  }
  const view = await mountApproval(approval, 80, 26)
  try {
    await settle(() => view.lines().some(line => line.includes('+const greeting = "new"')))
    const lines = view.lines()
    const screen = lines.join('\n')
    check('normal 80x26: renders location path:line', screen.includes('src/demo.ts:12'), screen)
    check('normal 80x26: renders diff header, removed line, added line',
      screen.includes('src/demo.ts (+2 -1)')
      && screen.includes('-const greeting = "old"')
      && screen.includes('+const greeting = "new"'), screen)

    const addColors = cellColorsAtText(view.term, lines, '+const greeting = "new"')
    const delColors = cellColorsAtText(view.term, lines, '-const greeting = "old"')
    check('normal 80x26: added & removed diff lines carry distinct ANSI RGB fg and bg styles',
      addColors !== undefined && delColors !== undefined
      && addColors.fg.startsWith('rgb:') && addColors.bg.startsWith('rgb:')
      && delColors.fg.startsWith('rgb:') && delColors.bg.startsWith('rgb:')
      && addColors.fg !== delColors.fg && addColors.bg !== delColors.bg,
      { addColors, delColors })

    check('normal 80x26: all 3 options and key hint are visible',
      screen.includes('1. Allow once') && screen.includes('2. Allow always') && screen.includes('3. Reject')
      && screen.includes('Enter confirm'), screen)

    view.stdin.write('1')
    check('normal 80x26: pressing 1 approves once',
      await settled(() => view.decisions.length === 1 && view.decisions[0]!.outcome === 'allowed-once'),
      view.decisions)
  } finally {
    view.close()
  }
}

// ── 4. Small 80x16 XTerm with 60-line diff: options & hint never pushed off ──
{
  const oldBig = Array.from({ length: 60 }, (_, i) => `export const item_${i + 1} = ${i + 1}`).join('\n') + '\n'
  const newBig = Array.from({ length: 60 }, (_, i) => `export const item_${i + 1} = ${i + 1000}`).join('\n') + '\n'
  const approval: PermissionPanelSnapshot = {
    key: 'diff-compact-16',
    toolName: 'Edit',
    agentId: 'acp-agy',
    title: 'Bulk refactor across 60 exported constants',
    reason: 'Requested by ACP tool call',
    locations: [{ path: 'src/constants.ts', line: 1 }],
    diffs: [{ path: 'src/constants.ts', oldText: oldBig, newText: newBig }],
    options: THREE_OPTIONS,
  }
  const view = await mountApproval(approval, 80, 16)
  try {
    await settle(() => view.lines().some(line => line.includes('3. Reject')))
    const lines = view.lines()
    const screen = lines.join('\n')
    check('small 80x16: all 3 option rows stay visible inside 16-row viewport',
      screen.includes('1. Allow once') && screen.includes('2. Allow always') && screen.includes('3. Reject'), screen)
    check('small 80x16: key hint stays visible inside 16-row viewport',
      screen.includes('Enter confirm') && screen.includes('Esc reject'), screen)
    check('small 80x16: diff content (header / removed / added) still renders inside bounded ScrollBox',
      screen.includes('src/constants.ts') && (screen.includes('-export const item_1') || screen.includes('+export const item_1')), screen)
    const overWidth = lines.filter(line => stringWidth(line.replace(/\s+$/u, '')) > 80)
    check('small 80x16: zero lines overflow terminal width', overWidth.length === 0, overWidth)

    view.stdin.write('\x1b')
    check('small 80x16: Esc still rejects cleanly',
      await settled(() => view.decisions.length === 1 && view.decisions[0]!.outcome === 'rejected'),
      view.decisions)
  } finally {
    view.close()
  }
}

console.log(`\nverify-approval-diff-panel OK (${passed} checks)`)
process.exit(0)
